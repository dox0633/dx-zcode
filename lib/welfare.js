/**
 * ZCode 福利（活动套餐）探测与领取。
 *
 * 事实依据（本机实测 2026-11-18，ZCode 3.18.2）：
 *
 *   1. `GET  /api/v1/marketing/touch`  ← 活动卡片的**唯一**来源
 *      返回 `data.deliveries[]`，每项描述一个可领/已领活动。
 *      `billing/preview` 对活动卡片恒返回空 data，不能当唯一依据。
 *
 *   2. `GET  /api/v1/zcode-plan/billing/balance?app_version=<v>`
 *      返回 `data.plans[]`（已领取的套餐，含 entitlements 与 effective_at）
 *      与 `data.balances[]`（已生效的额度桶）。
 *
 *   3. `POST /api/v1/zcode-plan/billing/claim?app_version=<v>`
 *      必须带 `X-Aliyun-Captcha-Verify-Param`，否则 400 / 3007
 *      `captcha verify failed`。
 *
 * 关于「已领取」的判定：`effective_at` 之前的权益已经在 plans 里存在，
 * 只是 balances 为空。因此「待生效额度」= plans[].entitlements[] 中
 * effective_at > now 的部分，这与是否还需要领取无关。
 */

import fs from 'node:fs'
import path from 'node:path'
import { jwtPayload } from './credentials.js'

const HOST = 'https://zcode.z.ai'
/** 服务端对近期新活动（如 2026-12-18 1 亿 GLM-5.4 礼包）强制校验客户端版本 >= 4.2.0。 */
export const MIN_API_APP_VERSION = '4.2.1'

/** 服务端验证码配置默认值（/api/v1/client/configs 拉取失败时的兜底）。 */
export const DEFAULT_CAPTCHA_CONFIG = Object.freeze({
  region: 'cn',
  prefix: 'no8xfe',
  sceneId: '11xygtvd',
})

const CLIENT_CONFIG_TTL_MS = 30 * 60 * 1000
/** @type {{ config: { region: string, prefix: string, sceneId: string }, fetchedAt: number } | null} */
let captchaConfigCache = null

/** 请求节流与全局 429 冷却状态（避免多账号轮询触发 IP 级限流）。 */
let throttleGapMs = 250
let lastUpstreamRequestAt = 0
let globalCooldownUntil = 0
/** @type {Promise<void>} */
let throttleChain = Promise.resolve()

/**
 * 重置限流与动态配置缓存（供单元测试隔离使用）。
 * @param {{ gapMs?: number }} [options]
 */
export function resetWelfareRuntime(options = {}) {
  throttleGapMs = typeof options.gapMs === 'number' && options.gapMs >= 0 ? options.gapMs : 250
  lastUpstreamRequestAt = 0
  globalCooldownUntil = 0
  captchaConfigCache = null
  throttleChain = Promise.resolve()
}

/** @param {string} a @returns {number} */
function parseRetryAfterMs(headerValue) {
  if (!headerValue) return 0
  const raw = String(headerValue).trim()
  if (!raw) return 0
  const asNum = Number(raw)
  if (Number.isFinite(asNum) && asNum > 0) {
    return Math.min(Math.ceil(asNum * 1000), 8000)
  }
  const asDate = Date.parse(raw)
  if (Number.isFinite(asDate)) {
    return Math.min(Math.max(0, asDate - Date.now()), 8000)
  }
  return 0
}

/**
 * 串行化并对上游 API 请求做轻量节流与 429 冷却退避。
 * @returns {Promise<void>}
 */
function waitRequestSlot() {
  const run = async () => {
    const now = Date.now()
    const target = Math.max(globalCooldownUntil, lastUpstreamRequestAt + throttleGapMs)
    if (target > now) {
      await sleep(target - now)
    }
    lastUpstreamRequestAt = Date.now()
  }
  const next = throttleChain.then(run, run)
  throttleChain = next.catch(() => {})
  return next
}

/** 记录一次 429 限流并推高全局冷却窗口。@param {number} waitMs */
function extendRateLimitCooldown(waitMs) {
  const ms = Math.min(Math.max(1000, waitMs || 1500), 8000)
  globalCooldownUntil = Math.max(globalCooldownUntil, Date.now() + ms)
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/
const DESKTOP_VERSION_TTL_MS = 5 * 60 * 1000
/** @type {{ version: string, checkedAt: number } | null} */
let desktopVersionCache = null

/**
 * 比较两个三段版本号（major.minor.patch），a > b 返回正数，相等返回 0，a < b 返回负数。
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareSemver(a, b) {
  const parse = (v) => String(v ?? '').trim().split(/[.-]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0)
  const pa = parse(a)
  const pb = parse(b)
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * 从 Electron app.asar 头部直接读取 package.json 中的 version 字段（纯 fs，无子进程、不加载外部 DLL）。
 * @param {string} asarPath
 * @returns {string}
 */
export function readVersionFromAsar(asarPath) {
  let fd = -1
  try {
    if (!asarPath || !fs.existsSync(asarPath)) return ''
    fd = fs.openSync(asarPath, 'r')
    const hdr = Buffer.alloc(16)
    if (fs.readSync(fd, hdr, 0, 16, 0) < 16) return ''
    const picklePayloadSize = hdr.readUInt32LE(4)
    const jsonSize = hdr.readUInt32LE(12)
    if (jsonSize === 0 || jsonSize > 32 * 1024 * 1024) return ''
    const jsonBuf = Buffer.alloc(jsonSize)
    if (fs.readSync(fd, jsonBuf, 0, jsonSize, 16) < jsonSize) return ''
    const headerObj = JSON.parse(jsonBuf.toString('utf8'))
    const pkgMeta = headerObj?.files?.['package.json']
    const pkgSize = Number(pkgMeta?.size ?? 0)
    const pkgOffset = Number(pkgMeta?.offset ?? -1)
    if (!Number.isSafeInteger(pkgSize) || pkgSize <= 0 || pkgSize > 512 * 1024) return ''
    if (!Number.isSafeInteger(pkgOffset) || pkgOffset < 0) return ''
    const baseOffset = 8 + picklePayloadSize
    const pkgBuf = Buffer.alloc(pkgSize)
    if (fs.readSync(fd, pkgBuf, 0, pkgSize, baseOffset + pkgOffset) < pkgSize) return ''
    const pkg = JSON.parse(pkgBuf.toString('utf8'))
    const ver = String(pkg?.version ?? '').trim()
    return SEMVER_RE.test(ver) ? ver : ''
  } catch {
    return ''
  } finally {
    if (fd >= 0) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

/**
 * 探测本机已安装 ZCode 桌面端的真实版本号（带 5 分钟 TTL 缓存，自动跟随客户端更新）。
 * @param {{ candidates?: string[], force?: boolean }} [options]
 * @returns {string}
 */
export function detectInstalledDesktopVersion(options = {}) {
  const hasCustom = Array.isArray(options.candidates)
  if (!hasCustom && !options.force && desktopVersionCache !== null && Date.now() - desktopVersionCache.checkedAt < DESKTOP_VERSION_TTL_MS) {
    return desktopVersionCache.version
  }

  const primaryCandidates = hasCustom
    ? options.candidates
    : [
        process.env.ZCODE_DESKTOP_ASAR,
        process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'ZCode', 'resources', 'app.asar') : '',
        process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'ZCode', 'resources', 'app.asar') : '',
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'ZCode', 'resources', 'app.asar') : '',
        'C:\\Program Files\\ZCode\\resources\\app.asar',
        'C:\\Program Files (x86)\\ZCode\\resources\\app.asar',
        '/Applications/ZCode.app/Contents/Resources/app.asar',
        '/opt/ZCode/resources/app.asar',
      ].filter((v) => typeof v === 'string' && v.trim() !== '')

  let best = ''
  const scan = (list) => {
    for (const file of new Set(list)) {
      const ver = readVersionFromAsar(file)
      if (ver && (!best || compareSemver(ver, best) > 0)) best = ver
    }
  }
  scan(primaryCandidates)

  // 标准安装位未命中时，Windows 下兜底扫描 D:-Z: 盘根目录的 ZCode
  if (!hasCustom && !best && process.platform === 'win32') {
    const driveCandidates = []
    for (let c = 0x44; c <= 0x5a; c++) {
      driveCandidates.push(`${String.fromCharCode(c)}:\\ZCode\\resources\\app.asar`)
    }
    scan(driveCandidates)
  }

  if (!hasCustom) {
    desktopVersionCache = { version: best, checkedAt: Date.now() }
  }
  return best
}

/**
 * 规范化接口请求使用的客户端版本号：
 * 取 max(传入版本, MIN_API_APP_VERSION, 本机桌面端实际版本)，避免旧版 CLI 触发官方版本门槛。
 * @param {string} [appVersion]
 * @param {{ detectedVersion?: string }} [options]
 * @returns {string}
 */
export function resolveApiAppVersion(appVersion, options = {}) {
  const desktopVer = options.detectedVersion !== undefined
    ? String(options.detectedVersion ?? '').trim()
    : detectInstalledDesktopVersion()
  let floor = MIN_API_APP_VERSION
  if (desktopVer && SEMVER_RE.test(desktopVer) && compareSemver(desktopVer, floor) > 0) {
    floor = desktopVer
  }
  const raw = String(appVersion ?? '').trim()
  if (!raw || raw === 'unknown' || raw === '0.0.0' || !SEMVER_RE.test(raw)) return floor
  return compareSemver(raw, floor) > 0 ? raw : floor
}

/** @param {string} code @param {string} message @param {any} [detail] @param {number} [status] */
function zerr(code, message, detail, status) {
  const e = /** @type {Error & { code: string, detail?: any, status?: number }} */ (new Error(message))
  e.code = code
  if (detail !== undefined) e.detail = detail
  if (status !== undefined) e.status = status
  return e
}

/**
 * 构造上游请求头。
 *
 * 这里刻意**不**伪造 CLI 的 system envelope —— 只做 ZCode 自身的 API 调用
 * （billing / marketing），这类端点只校验 plan JWT 与 device-mid，
 * 不经过模型通道的 3012 客户端闸门。
 * @param {import('./credentials.js').ZcodeAccount} account
 * @param {string} appVersion
 * @returns {Record<string, string>}
 */
export function apiHeaders(account, appVersion) {
  const version = resolveApiAppVersion(appVersion)
  return {
    accept: '*/*',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    authorization: `Bearer ${account.planToken}`,
    'content-type': 'application/json',
    'user-agent': `ZCode/${version} ai-sdk/provider-utils/4.0.27 runtime/node.js/24`,
    'HTTP-Referer': 'https://zcode.z.ai',
    'X-ZCode-App-Version': version,
    'X-Release-Channel': 'stable',
    'X-Device-Mid': account.deviceMid,
    'X-Client-Language': 'zh-CN',
    'X-Client-Timezone': 'Asia/Shanghai',
    'X-Platform': 'win32-x64',
    'X-Os-Category': 'windows',
    'X-Title': 'Z Code',
  }
}

/** @param {number} ms @returns {Promise<void>} */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 判断 HTTP 状态码是否属于可重试的瞬时故障（限流或网关抖动）。
 * @param {number} status
 * @returns {boolean}
 */
function isRetryableStatus(status) {
  return status === 429 || status === 502 || status === 503 || status === 504
}

/**
 * @param {string} label
 * @param {string} url
 * @param {RequestInit} init
 * @param {{ maxRetries?: number, timeoutMs?: number }} [opts]
 * @returns {Promise<any>}
 */
async function requestJson(label, url, init, opts = {}) {
  const maxRetries = typeof opts.maxRetries === 'number' ? opts.maxRetries : 2
  const timeoutMs = typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 20000
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await waitRequestSlot()
    let response
    try {
      response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
    } catch (cause) {
      if (attempt < maxRetries) {
        await sleep(700 * (attempt + 1) + Math.floor(Math.random() * 250))
        continue
      }
      throw zerr('NETWORK', `${label} 请求失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
    if (isRetryableStatus(response.status)) {
      const retryMs = parseRetryAfterMs(response.headers?.get?.('retry-after'))
      const waitMs = retryMs > 0 ? retryMs : Math.min(1200 * (attempt + 1) + Math.floor(Math.random() * 400), 6000)
      if (response.status === 429) extendRateLimitCooldown(waitMs)
      try { await response.text() } catch {}
      if (attempt < maxRetries) {
        await sleep(waitMs)
        continue
      }
      throw zerr(
        response.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM',
        response.status === 429
          ? `${label} 触发上游限流（HTTP 429），请稍后重试`
          : `${label} 服务暂不可用（HTTP ${response.status}）`,
        undefined,
        response.status,
      )
    }
    const text = await response.text()
    let payload
    try {
      payload = text === '' ? {} : JSON.parse(text)
    } catch {
      throw zerr('UPSTREAM_FORMAT', `${label} 返回了非 JSON 内容（HTTP ${response.status}）：${text.slice(0, 200)}`, undefined, response.status)
    }
    if (!response.ok || (payload.code !== undefined && payload.code !== 0)) {
      const msg = payload.msg ?? payload.message ?? payload.data?.message ?? ''
      throw zerr('UPSTREAM', `${label} 失败：HTTP ${response.status} code=${payload.code ?? '-'} ${msg}`.trim(), payload, response.status)
    }
    return payload
  }
}

/**
 * 动态拉取服务端下发的阿里云验证码配置（prefix / region / sceneId）。
 * 带 30 分钟缓存；拉取失败时平滑回退到默认配置，避免阻塞领取流程。
 * @param {import('./credentials.js').ZcodeAccount} account
 * @param {string} appVersion
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<{ region: string, prefix: string, sceneId: string }>}
 */
export async function fetchClientCaptchaConfig(account, appVersion, options = {}) {
  if (!options.force && captchaConfigCache !== null && Date.now() - captchaConfigCache.fetchedAt < CLIENT_CONFIG_TTL_MS) {
    return captchaConfigCache.config
  }
  const version = resolveApiAppVersion(appVersion)
  const url = `${HOST}/api/v1/client/configs?app_version=${encodeURIComponent(version)}&platform=win32`
  try {
    const payload = await requestJson('客户端配置', url, {
      method: 'GET',
      headers: apiHeaders(account, version),
    }, { maxRetries: 1, timeoutMs: 12000 })
    const raw = payload?.data?.configs?.captcha
    const region = typeof raw?.region === 'string' ? raw.region.trim() : ''
    const prefix = typeof raw?.prefix === 'string' ? raw.prefix.trim() : ''
    const sceneId = typeof raw?.sceneId === 'string' ? raw.sceneId.trim() : ''
    if (region && prefix && sceneId) {
      const cfg = { region, prefix, sceneId }
      captchaConfigCache = { config: cfg, fetchedAt: Date.now() }
      return cfg
    }
  } catch {
    /* 拉取失败不影响领取主流程，回退到缓存或默认配置。 */
  }
  return captchaConfigCache?.config ?? { ...DEFAULT_CAPTCHA_CONFIG }
}

// ── 探测 ──────────────────────────────────────────────────────────────────────

/**
 * 读取活动卡片（marketing/touch）。
 * @param {import('./credentials.js').ZcodeAccount} account
 * @param {string} appVersion
 * @returns {Promise<{ deliveries: any[], serverTime: number, language: string }>}
 */
export async function fetchMarketing(account, appVersion) {
  const version = resolveApiAppVersion(appVersion)
  const url = `${HOST}/api/v1/marketing/touch?seq=1`
  const payload = await requestJson('活动探测', url, { method: 'GET', headers: apiHeaders(account, version) })
  const data = payload.data ?? {}
  return {
    deliveries: Array.isArray(data.deliveries) ? data.deliveries : [],
    serverTime: Number(data.server_time ?? 0) || Math.floor(Date.now() / 1000),
    language: String(data.language ?? ''),
  }
}

/**
 * 读取可手动领取的套餐预览（billing/preview）。
 * 限制重试次数避免空 preview 端点放大 IP 级 429。
 * @param {import('./credentials.js').ZcodeAccount} account
 * @param {string} appVersion
 * @returns {Promise<{ plans: any[], serverTime: number, warning?: string, rateLimited?: boolean }>}
 */
export async function fetchPreview(account, appVersion) {
  const version = resolveApiAppVersion(appVersion)
  const url = `${HOST}/api/v1/zcode-plan/billing/preview?app_version=${encodeURIComponent(version)}&platform=win32`
  try {
    const payload = await requestJson('套餐预览', url, { method: 'GET', headers: apiHeaders(account, version) }, { maxRetries: 0, timeoutMs: 15000 })
    const data = payload.data ?? {}
    return {
      plans: Array.isArray(data.plans) ? data.plans : [],
      serverTime: Number(data.server_time ?? 0) || Math.floor(Date.now() / 1000),
    }
  } catch (error) {
    const e = /** @type {any} */ (error)
    return {
      plans: [],
      serverTime: 0,
      warning: error instanceof Error ? error.message : String(error),
      rateLimited: e?.code === 'RATE_LIMITED' || e?.status === 429,
    }
  }
}

/**
 * 读取套餐与余额。
 * @param {import('./credentials.js').ZcodeAccount} account
 * @param {string} appVersion
 * @returns {Promise<{ plans: any[], balances: any[], serverTime: number }>}
 */
export async function fetchBalance(account, appVersion) {
  const version = resolveApiAppVersion(appVersion)
  const url = `${HOST}/api/v1/zcode-plan/billing/balance?app_version=${encodeURIComponent(version)}`
  const payload = await requestJson('额度查询', url, { method: 'GET', headers: apiHeaders(account, version) })
  const data = payload.data ?? {}
  return {
    plans: Array.isArray(data.plans) ? data.plans : [],
    balances: Array.isArray(data.balances) ? data.balances : [],
    serverTime: Number(data.server_time ?? 0) || Math.floor(Date.now() / 1000),
  }
}

/**
 * 从权益列表与权能列表中提取人类可读的专属模型名称列表。
 * @param {any[]} entitlements
 * @param {string[]} capabilities
 * @returns {string[]}
 */
export function extractPlanModels(entitlements = [], capabilities = []) {
  /** @type {string[]} */
  const models = []
  const seen = new Set()
  const add = (raw) => {
    const clean = String(raw ?? '').trim()
    if (!clean) return
    const key = clean.toLowerCase()
    if (seen.has(key)) return
    seen.add(key)
    models.push(clean)
  }

  for (const e of Array.isArray(entitlements) ? entitlements : []) {
    add(e?.show_name ?? e?.model_name ?? e?.model)
  }

  if (models.length === 0) {
    for (const c of Array.isArray(capabilities) ? capabilities : []) {
      const s = String(c ?? '').trim()
      if (!s.toLowerCase().startsWith('model:')) continue
      const formatted = s
        .slice(6)
        .replace(/^glm-/i, 'GLM-')
        .replace(/-flash$/i, '-Flash')
        .replace(/-turbo$/i, '-Turbo')
        .replace(/-air$/i, '-Air')
        .replace(/-pro$/i, '-Pro')
      add(formatted)
    }
  }
  return models
}

/**
 * 一次完整探测：活动 + 套餐 + 余额。
 *
 * @typedef {object} WelfarePlan
 * @property {string} planId
 * @property {string} name
 * @property {string} status
 * @property {number} startsAt
 * @property {number} endsAt
 * @property {boolean} claimable 现在是否在可领窗口内
 * @property {boolean} claimed 是否已在 plans 中出现
 * @property {number} grantUnits 总授予额度
 * @property {string[]} capabilities
 * @property {string[]} models 专属模型列表（如 ['GLM-5.3-Flash']）
 * @property {number} effectiveAt 权益生效时间（0 = 未给出）
 *
 * @typedef {object} WelfareSnapshot
 * @property {number} observedAt
 * @property {number} serverTime
 * @property {WelfarePlan[]} plans
 * @property {any[]} balances
 * @property {number} pendingUnits 待生效额度总计
 * @property {number} availableUnits 已生效可用额度总计
 * @property {string[]} notes
 *
 * @param {import('./credentials.js').ZcodeAccount} account
 * @param {string} appVersion
 * @param {{ includePreview?: boolean }} [options]
 * @returns {Promise<WelfareSnapshot & { surveyFailed?: boolean, rateLimited?: boolean, previewWarning?: string }>}
 */
export async function survey(account, appVersion, options = {}) {
  /** @type {string[]} */
  const notes = []
  let rateLimited = false
  let previewWarning = ''
  /** @type {{ plans: any[], balances: any[], serverTime: number }} */
  let balance = { plans: [], balances: [], serverTime: 0 }
  try {
    balance = await fetchBalance(account, appVersion)
  } catch (error) {
    const e = /** @type {any} */ (error)
    if (e?.code === 'RATE_LIMITED' || e?.status === 429) rateLimited = true
    notes.push(`额度查询失败：${error instanceof Error ? error.message : String(error)}`)
  }

  /** @type {any[]} */
  let deliveries = []
  try {
    const m = await fetchMarketing(account, appVersion)
    deliveries = m.deliveries
    if (balance.serverTime === 0) balance.serverTime = m.serverTime
  } catch (error) {
    const e = /** @type {any} */ (error)
    if (e?.code === 'RATE_LIMITED' || e?.status === 429) rateLimited = true
    notes.push(`活动探测失败：${error instanceof Error ? error.message : String(error)}`)
  }

  // 同时也探测 billing/preview（主动探测/领取前触发），防止部分套餐仅在 preview 端点下发；
  // 被动轮询可跳过以降低 IP 级 HTTP 429 概率。
  if (options.includePreview !== false) {
    const prev = await fetchPreview(account, appVersion)
    if (Array.isArray(prev.plans) && prev.plans.length > 0) {
      for (const p of prev.plans) {
        deliveries.push({ zcode_plan: p })
      }
    }
    if (prev.warning) {
      previewWarning = prev.warning
      if (prev.rateLimited) rateLimited = true
    }
  }

  const now = balance.serverTime || Math.floor(Date.now() / 1000)
  const byPlanId = new Map(balance.plans.map((p) => [String(p.plan_id ?? ''), p]))

  /** @type {WelfarePlan[]} */
  const plans = []
  const seen = new Set()

  // ① 来自活动卡片：可领的东西
  for (const d of deliveries) {
    for (const card of normalizeDelivery(d, now)) {
      const key = `${card.planId}`
      if (card.planId === '' || seen.has(key)) continue
      seen.add(key)
      const existing = byPlanId.get(card.planId)
      const exEnts = Array.isArray(existing?.entitlements) ? existing.entitlements : []
      const exCaps = exEnts.flatMap((e) => (Array.isArray(e.capabilities) ? e.capabilities : []))
      const exEff = exEnts.reduce((min, e) => {
        const v = Number(e.effective_at ?? 0)
        return v > 0 && (min === 0 || v < min) ? v : min
      }, 0)
      const exEnds = Number(existing?.ends_at ?? existing?.endsAt ?? 0)
      const exModels = extractPlanModels(exEnts, exCaps)
      plans.push({
        planId: card.planId,
        name: card.name,
        status: existing ? String(existing.status ?? 'active') : 'claimable',
        startsAt: card.startsAt || Number(existing?.starts_at ?? existing?.startsAt ?? 0),
        endsAt: card.endsAt || exEnds,
        claimable: card.claimable && !existing,
        claimed: existing !== undefined,
        grantUnits: card.grantUnits || exEnts.reduce((sum, e) => sum + (Number(e.grant_units) || 0), 0),
        capabilities: card.capabilities.length > 0 ? card.capabilities : exCaps,
        models: card.models.length > 0 ? card.models : exModels,
        effectiveAt: card.effectiveAt || exEff,
      })
    }
  }

  // ② 来自 balance：已领取 / 已生效的套餐（活动卡片消失后仍要看得到）
  for (const p of balance.plans) {
    const planId = String(p.plan_id ?? '')
    if (planId === '' || seen.has(planId)) continue
    seen.add(planId)
    const entitlements = Array.isArray(p.entitlements) ? p.entitlements : []
    const capabilities = entitlements.flatMap((e) => (Array.isArray(e.capabilities) ? e.capabilities : []))
    plans.push({
      planId,
      name: String(p.name ?? planId),
      status: String(p.status ?? ''),
      startsAt: Number(p.starts_at ?? 0),
      endsAt: Number(p.ends_at ?? 0),
      claimable: false,
      claimed: true,
      grantUnits: entitlements.reduce((sum, e) => sum + (Number(e.grant_units) || 0), 0),
      capabilities,
      models: extractPlanModels(entitlements, capabilities),
      effectiveAt: entitlements.reduce((min, e) => {
        const v = Number(e.effective_at ?? 0)
        return v > 0 && (min === 0 || v < min) ? v : min
      }, 0),
    })
  }

  // ③ 待生效与已生效额度：
  // 官方已领取的 start-plan 会在 plans 中给出 effective_at 与 ends_at。
  // 在 effective_at <= now < ends_at 期间，即使 upstream balances 数组存在同步延迟，
  // 领取的福利也是处于已生效可用状态，平滑过渡。
  let pendingUnits = 0
  let planAvailableUnits = 0
  for (const p of balance.plans) {
    const exp = Number(p.ends_at ?? p.endsAt ?? 0)
    for (const e of Array.isArray(p.entitlements) ? p.entitlements : []) {
      const grant = Number(e.grant_units) || 0
      const eff = Number(e.effective_at ?? 0)
      if (eff > now) {
        pendingUnits += grant
      } else if (eff <= now && (exp === 0 || exp > now)) {
        planAvailableUnits += grant
      }
    }
  }

  let balanceUnits = 0
  for (const b of balance.balances) {
    const n = Number(b.available_units ?? b.remaining_units ?? 0)
    if (Number.isFinite(n) && n > 0) balanceUnits += n
  }

  // B2：balances 数组存在（哪怕全 0）就以余额为准——grant_units 是授予总量
  // 不是剩余量，回退只会虚高额度和掩盖耗尽。仅 balances 整个缺失时才回退。
  const availableUnits = balance.balances.length > 0 ? balanceUnits : planAvailableUnits

  return {
    observedAt: Date.now(),
    serverTime: now,
    plans: plans.sort((a, b) => Number(b.claimable) - Number(a.claimable) || a.startsAt - b.startsAt),
    balances: balance.balances,
    pendingUnits,
    availableUnits,
    notes,
    surveyFailed: notes.length > 0,
    rateLimited,
    ...(previewWarning ? { previewWarning } : {}),
  }
}

/**
 * 把一条 delivery 归一成零或多个活动卡片。
 *
 * 上游形状不对外承诺，所以这里做防御式解析：优先提取含有完整
 * 授予额度与模型权能的 zcode_plan 对象，避免被按钮参数里的空 stub 覆盖。
 * @param {any} delivery
 * @param {number} [nowSec] 上游 server_time（秒）；缺省回退本机时钟
 * @returns {Array<{ planId: string, name: string, startsAt: number, endsAt: number, claimable: boolean, grantUnits: number, capabilities: string[], models: string[], effectiveAt: number }>}
 */
export function normalizeDelivery(delivery, nowSec) {
  /** @type {Map<string, any>} */
  const seen = new Map()
  const now = Number.isFinite(nowSec) && /** @type {number} */ (nowSec) > 0
    ? /** @type {number} */ (nowSec)
    : Math.floor(Date.now() / 1000)

  /** @param {any} node */
  const visit = (node) => {
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }

    const zp = node.zcode_plan ?? (node.plan_id || node.planId ? node : null)
    if (zp && (zp.plan_id || zp.planId)) {
      const planId = String(zp.plan_id ?? zp.planId ?? '')
      const startsAt = Number(zp.starts_at ?? zp.startsAt ?? 0)
      const endsAt = Number(zp.ends_at ?? zp.endsAt ?? 0)
      const entitlements = Array.isArray(zp.entitlements) ? zp.entitlements : []
      const grantUnits = entitlements.reduce((s, e) => s + (Number(e.grant_units) || 0), Number(zp.grant_units) || 0)
      const name = String(zp.name ?? zp.title ?? planId)
      const capabilities = entitlements.flatMap((e) => (Array.isArray(e.capabilities) ? e.capabilities : []))
      const models = extractPlanModels(entitlements, capabilities)
      const effectiveAt = Number(zp.effective_at ?? entitlements[0]?.effective_at ?? 0)

      const card = {
        planId,
        name,
        startsAt,
        endsAt,
        claimable:
          zp.claimed !== true &&
          zp.claimed_at === undefined &&
          (endsAt === 0 || endsAt > now) &&
          (startsAt === 0 || startsAt <= now),
        grantUnits,
        capabilities,
        models,
        effectiveAt,
      }

      const existing = seen.get(planId)
      if (!existing || card.grantUnits > existing.grantUnits || (!existing.capabilities.length && card.capabilities.length) || (!existing.models.length && card.models.length)) {
        seen.set(planId, card)
      }
    }

    for (const value of Object.values(node)) {
      if (value !== null && typeof value === 'object') visit(value)
    }
  }

  visit(delivery)
  return [...seen.values()]
}

// ── 领取 ──────────────────────────────────────────────────────────────────────

/**
 * 领取一个套餐。
 *
 * 需要 `X-Aliyun-Captcha-Verify-Param`。参数由调用方（验证码求解器）提供；
 * 没有参数时上游返回 3007，这里翻译成可操作错误而不是静默失败。
 *
 * @param {import('./credentials.js').ZcodeAccount} account
 * @param {string} appVersion
 * @param {string} planId
 * @param {{ captchaVerifyParam?: string, captchaRegion?: string }} [verification]
 * @returns {Promise<{ ok: boolean, message: string, already?: boolean, code?: number, noPermission?: boolean }>}
 */
export async function claim(account, appVersion, planId, verification = {}) {
  const version = resolveApiAppVersion(appVersion)
  const url = `${HOST}/api/v1/zcode-plan/billing/claim?app_version=${encodeURIComponent(version)}`
  /** @type {Record<string, string>} */
  const headers = { ...apiHeaders(account, version) }
  if (verification.captchaVerifyParam) {
    headers['X-Aliyun-Captcha-Verify-Param'] = verification.captchaVerifyParam
    headers['X-Aliyun-Captcha-Verify-Region'] = verification.captchaRegion || 'cn'
  }
  const maxRetries = 2
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    await waitRequestSlot()
    let response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ plan_id: planId }),
        redirect: 'error',
        signal: AbortSignal.timeout(30000),
      })
    } catch (cause) {
      if (attempt < maxRetries) {
        await sleep(800 * (attempt + 1) + Math.floor(Math.random() * 300))
        continue
      }
      throw zerr('NETWORK', `领取请求失败：${cause instanceof Error ? cause.message : String(cause)}`)
    }
    // 限流或网关抖动（常返回空体）：验证码尚未被消费，可安全退避重试
    if (isRetryableStatus(response.status)) {
      const retryMs = parseRetryAfterMs(response.headers?.get?.('retry-after'))
      const waitMs = retryMs > 0 ? retryMs : Math.min(1500 * (attempt + 1) + Math.floor(Math.random() * 400), 6000)
      if (response.status === 429) extendRateLimitCooldown(waitMs)
      try { await response.text() } catch {}
      if (attempt < maxRetries) {
        await sleep(waitMs)
        continue
      }
      throw zerr(
        response.status === 429 ? 'RATE_LIMITED' : 'UPSTREAM',
        response.status === 429
          ? '领取触发上游限流（HTTP 429），请稍后重试'
          : `领取服务暂不可用（HTTP ${response.status}）`,
        undefined,
        response.status,
      )
    }
    const text = await response.text()
    let payload
    try {
      payload = text === '' ? {} : JSON.parse(text)
    } catch {
      throw zerr('UPSTREAM_FORMAT', `领取接口返回非 JSON（HTTP ${response.status}）。`, { text: text.slice(0, 200) }, response.status)
    }
    const rawMsg = String(payload.msg ?? payload.message ?? payload.data?.message ?? '').trim()
    if (payload.code === 3007) {
      throw zerr('CAPTCHA_REQUIRED', '领取需要人机验证（3007）。请稍候自动重试或确认网络可访问阿里云验证。', payload, response.status)
    }
    if (payload.code === 1003) {
      // target already exists —— 验证码已通过，只是这个活动已经领过。
      return { ok: true, message: '该活动已领取过（1003 target already exists）', already: true }
    }
    if (payload.code === 1004 || /no permission/i.test(rawMsg)) {
      const reason = rawMsg ? `（${rawMsg}）` : ''
      return { ok: false, code: 1004, message: `该账号暂无此活动资格（1004${reason}）`, noPermission: true }
    }
    if (!response.ok || (payload.code !== undefined && payload.code !== 0)) {
      throw zerr('UPSTREAM', `领取失败：HTTP ${response.status} code=${payload.code ?? '-'} ${rawMsg}`.trim(), payload, response.status)
    }
    return { ok: true, message: String(rawMsg || 'Plan claimed successfully.') }
  }
}

/**
 * 一次性领取所有当前可领的套餐。
 * @param {import('./credentials.js').ZcodeAccount} account
 * @param {string} appVersion
 * @param {{ captchaVerifyParam?: string, captchaRegion?: string, getVerification?: () => Promise<{ captchaVerifyParam?: string, captchaRegion?: string }> }} [verification]
 * @param {any} [precomputed] 调用方已完成的 survey 快照（C12，避免重复探测）
 * @returns {Promise<{ claimed: string[], failed: Array<{ planId: string, error: string, noPermission?: boolean }>, skipped: string[] }>}
 */
export async function claimAll(account, appVersion, verification = {}, precomputed = null) {
  // C12：调用方（pool.claimAll）已做过 survey 时直接复用
  const snapshot = (precomputed && Array.isArray(precomputed.plans)) ? precomputed : await survey(account, appVersion)
  /** @type {string[]} */
  const claimed = []
  /** @type {Array<{ planId: string, error: string, noPermission?: boolean }>} */
  const failed = []
  /** @type {string[]} */
  const skipped = []
  const claimablePlans = snapshot.plans.filter((p) => p.claimable)
  if (claimablePlans.length === 0 && Array.isArray(snapshot.notes) && snapshot.notes.length > 0) {
    failed.push({ planId: '*', error: snapshot.notes.join('；') })
    return { claimed, failed, skipped }
  }
  /** @returns {Promise<{ captchaVerifyParam?: string, captchaRegion?: string }>} */
  const solve = async () => {
    if (typeof verification.getVerification === 'function') {
      return await verification.getVerification()
    }
    return verification
  }
  const maxCaptchaRetries = typeof verification.getVerification === 'function' ? 2 : 0
  for (let idx = 0; idx < snapshot.plans.length; idx++) {
    const plan = snapshot.plans[idx]
    if (!plan.claimable) {
      skipped.push(plan.planId)
      continue
    }
    if (claimed.length > 0 || failed.length > 0) {
      await sleep(400)
    }
    let done = false
    let lastError = null
    for (let captchaAttempt = 0; captchaAttempt <= maxCaptchaRetries; captchaAttempt++) {
      if (captchaAttempt > 0) await sleep(500 * captchaAttempt)
      // A4：每次尝试现场取一枚全新验证码——param 一次性消耗，不复用（复用必撞 3007）
      let verificationNow
      try {
        verificationNow = await solve()
      } catch (error) {
        lastError = new Error(`验证码求解失败：${error instanceof Error ? error.message : String(error)}`)
        if (/** @type {any} */ (error)?.code === 'BROWSER_NOT_FOUND') break
        continue
      }
      try {
        const r = await claim(account, appVersion, plan.planId, verificationNow)
        if (r.ok) {
          claimed.push(`${plan.name}（${r.message}）`)
        } else if (r.noPermission) {
          failed.push({ planId: plan.planId, error: r.message, noPermission: true })
        } else {
          failed.push({ planId: plan.planId, error: r.message || '领取失败' })
        }
        done = true
        break
      } catch (error) {
        lastError = error
        // 仅 3007（验证码失效/被拒）才换新验证码重试；其他错误直接落地失败
        if (/** @type {any} */ (error)?.code !== 'CAPTCHA_REQUIRED') {
          break
        }
      }
    }
    if (!done) {
      failed.push({ planId: plan.planId, error: lastError instanceof Error ? lastError.message : String(lastError ?? '领取失败') })
    }
  }
  return { claimed, failed, skipped }
}

/** 供诊断：不包含任何 token。@param {import('./credentials.js').ZcodeAccount} account */
export function tokenFacts(account) {
  const p = jwtPayload(account.planToken)
  return { segments: account.planToken.split('.').length, claims: p === null ? null : Object.keys(p) }
}
