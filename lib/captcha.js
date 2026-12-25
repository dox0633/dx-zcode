/**
 * 阿里云无感验证求解器。
 *
 * 背景（实测）：`billing/claim` 需要 `X-Aliyun-Captcha-Verify-Param`。
 * 无头模式会被判 `F001`，必须用**带界面**的 Chromium 加
 * `--disable-blink-features=AutomationControlled` 运行阿里云官方 SDK，
 * 才能拿到 200+ 字节的 verifyParam。
 *
 * 本实现与官方 ZCode 4.2.1 策略对齐：
 *   - 支持服务端动态下发的 `{ region, prefix, sceneId }`（失败时回退默认值）
 *   - 单页内复用已加载的浏览器与 `AliyunCaptcha.js`（每次求解重建组件实例），
 *     既避免每个账号冷启动 Edge（~0.6s/次），又规避复用单次实例导致的 `F008`（重复提交）
 *   - 申请系统空闲临时端口（`net.createServer().listen(0)`），消除随机端口撞车
 *   - CDP 请求全部带超时与断连回收，杜绝任务永久卡死在 running
 *   - 精确区分超时、脚本加载失败、F008 重复提交、F001/F015 交互验证等失败原因
 *
 * 这里用 CDP 直连而不是 puppeteer：宿主不保证装了 puppeteer，
 * 而 Edge / Chrome 一定在。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { randomUUID } from 'node:crypto'

/** 上游验证码默认配置（/api/v1/client/configs 不可达时的兜底值）。 */
export const CAPTCHA_CONFIG = {
  region: 'cn',
  prefix: 'no8xfe',
  sceneId: '11xygtvd',
}

/** 结果缓存 TTL：45 秒。 */
const CACHE_TTL_MS = 45000

/** @type {{ param: string, region: string, configKey: string, at: number } | null} */
let cache = null
/** @type {Promise<{ param: string, region: string }> | null} */
let inflight = null

/**
 * 归一化验证码配置对象，缺字段时回退到默认配置。
 * @param {Partial<{ region: string, prefix: string, sceneId: string }> | null | undefined} raw
 * @returns {{ region: string, prefix: string, sceneId: string }}
 */
export function normalizeCaptchaConfig(raw) {
  const region = typeof raw?.region === 'string' && raw.region.trim() ? raw.region.trim() : CAPTCHA_CONFIG.region
  const prefix = typeof raw?.prefix === 'string' && raw.prefix.trim() ? raw.prefix.trim() : CAPTCHA_CONFIG.prefix
  const sceneId = typeof raw?.sceneId === 'string' && raw.sceneId.trim() ? raw.sceneId.trim() : CAPTCHA_CONFIG.sceneId
  return { region, prefix, sceneId }
}

/** @param {{ region: string, prefix: string, sceneId: string }} cfg */
function configKeyOf(cfg) {
  return `${cfg.region}|${cfg.prefix}|${cfg.sceneId}`
}

/**
 * 向操作系统申请一个当前空闲的本地 TCP 端口（规避固定范围端口碰撞）。
 * @returns {Promise<number>}
 */
export function pickFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = addr && typeof addr === 'object' ? addr.port : 0
      server.close(() => {
        if (port > 0) resolve(port)
        else reject(new Error('无法申请空闲调试端口'))
      })
    })
  })
}

/**
 * 构造浏览器启动参数（带防后台节流，避免离屏窗口被 Chromium 降频挂死）。
 * @param {number} port
 * @param {string} profile
 * @returns {string[]}
 */
function buildBrowserArgs(port, profile) {
  return [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-blink-features=AutomationControlled',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--disable-ipc-flooding-protection',
    '--window-position=-10000,-10000',
    '--window-size=480,320',
    'about:blank',
  ]
}

/**
 * 找一个可用的 Chromium。
 * @returns {string}
 */
export function findBrowser() {
  const candidates = [
    process.env.ZCODE_WELFARE_BROWSER,
    process.env.CHROME_PATH,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : undefined,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter((v) => typeof v === 'string' && v !== '')
  for (const file of candidates) {
    try {
      if (fs.statSync(file).isFile()) return file
    } catch {
      continue
    }
  }
  return ''
}

/**
 * 将页面脚本返回的结构化结果转换为 verifyParam 或具象错误。
 * @param {any} rawResult
 * @returns {string}
 */
export function parseCaptchaResult(rawResult) {
  if (typeof rawResult === 'string' && rawResult.length >= 100 && !/^(SCRIPT_LOAD_FAILED|SDK_MISSING|TIMEOUT|FAIL|ERROR|INIT_FAILED|GET_INSTANCE_FAILED):?/.test(rawResult)) {
    return rawResult
  }
  const obj = (rawResult && typeof rawResult === 'object') ? rawResult : null
  if (obj && obj.ok === true && typeof obj.param === 'string' && obj.param.length >= 100) {
    return obj.param
  }
  const code = String(obj?.code ?? (typeof rawResult === 'string' ? rawResult.split(':')[0] : 'UNKNOWN'))
  const detail = String(obj?.detail ?? (typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult))).slice(0, 240)
  const makeErr = (errCode, message) => {
    const e = /** @type {Error & { code: string }} */ (new Error(message))
    e.code = errCode
    return e
  }
  if (code === 'SCRIPT_LOAD_FAILED') {
    throw makeErr('CAPTCHA_SCRIPT_LOAD', `阿里云验证 SDK 加载失败（${detail}），请检查网络或代理`)
  }
  if (code === 'SDK_MISSING') {
    throw makeErr('CAPTCHA_SDK_MISSING', `阿里云验证 SDK 未正确初始化（${detail}）`)
  }
  if (code === 'TIMEOUT') {
    throw makeErr('CAPTCHA_TIMEOUT', '阿里云无感验证超时，可能是网络波动或窗口被阻塞')
  }
  if (code === 'DUPLICATE' || detail.includes('F008')) {
    throw makeErr('CAPTCHA_DUPLICATE', `验证数据重复提交（F008），将自动重建实例重试`)
  }
  if (code === 'INTERACTIVE' || detail.includes('F001') || detail.includes('F015')) {
    throw makeErr('CAPTCHA_INTERACTIVE', `无感验证触发风险或交互挑战（${detail}），请稍后重试`)
  }
  throw makeErr('CAPTCHA_REJECTED', `验证码求解失败（${code}：${detail}）`)
}

/**
 * 取得一个 verifyParam（带缓存与并发去重）。
 * @param {{ logger?: any, force?: boolean, consume?: boolean, captchaConfig?: Partial<{ region: string, prefix: string, sceneId: string }> }} [options]
 * @returns {Promise<{ param: string, region: string }>}
 */
export async function solveCaptcha(options = {}) {
  const logger = options.logger ?? console
  const cfg = normalizeCaptchaConfig(options.captchaConfig)
  const cfgKey = configKeyOf(cfg)
  if (!options.force && cache !== null && cache.configKey === cfgKey && Date.now() - cache.at < CACHE_TTL_MS) {
    const res = { param: cache.param, region: cache.region }
    if (options.consume) cache = null
    return res
  }
  if (inflight !== null) return inflight
  inflight = runSolver(logger, cfg).then((r) => {
    cache = { ...r, configKey: cfgKey, at: Date.now() }
    const out = { param: r.param, region: r.region }
    if (options.consume) cache = null
    return out
  }).finally(() => {
    inflight = null
  })
  return inflight
}

/** @returns {{ param: string, region: string } | null} */
export function cachedCaptcha() {
  if (cache === null) return null
  if (Date.now() - cache.at >= CACHE_TTL_MS) return null
  return { param: cache.param, region: cache.region }
}

/**
 * 创建一个可复用的浏览器验证码会话，用于批量领取场景（避免每个账号/活动冷启动 Edge）。
 *
 * 会话仅在首次调用 `solveNext()` 时真正启动浏览器，若本次无需领取则零启动开销。
 * 调用方必须在 `finally` 中调用 `session.close()` 回收浏览器进程。
 *
 * @param {any} [logger]
 * @param {Partial<{ region: string, prefix: string, sceneId: string }>} [initialConfig]
 * @returns {{ solveNext: (overrideConfig?: Partial<{ region: string, prefix: string, sceneId: string }>) => Promise<{ param: string, region: string }>, close: () => Promise<void> }}
 */
export function createCaptchaSession(logger = console, initialConfig = undefined) {
  /** @type {any} */
  let child = null
  /** @type {any} */
  let page = null
  let profile = ''
  let defaultCfg = normalizeCaptchaConfig(initialConfig)

  const teardown = async () => {
    try {
      page?.close()
    } catch {}
    page = null
    if (child) {
      killBrowserTree(child)
      child = null
    }
    if (profile) {
      const dirToDelete = profile
      profile = ''
      setTimeout(() => {
        try {
          fs.rmSync(dirToDelete, { recursive: true, force: true })
        } catch {}
      }, 2500).unref?.()
    }
  }

  const ensureReady = async () => {
    if (page !== null) return
    const browser = findBrowser()
    if (browser === '') {
      const e = /** @type {Error & { code: string }} */ (new Error('没找到可用的 Chromium（Edge / Chrome）。请安装其一，或设置 ZCODE_WELFARE_BROWSER 指向可执行文件。'))
      e.code = 'BROWSER_NOT_FOUND'
      throw e
    }
    const port = await pickFreePort()
    profile = path.join(os.tmpdir(), `dx-zcode-captcha-sess-${randomUUID().slice(0, 8)}`)
    logger.info?.('[dx-zcode] 启动可复用浏览器会话求解验证码…')
    child = spawn(browser, buildBrowserArgs(port, profile), { stdio: 'ignore', windowsHide: false, detached: false })
    child.on?.('exit', () => {
      page = null
    })
    const target = await waitForDebugger(port, 20000)
    page = await cdp(target)
    await page.send('Page.enable', {}, 15000)
    await page.send('Runtime.enable', {}, 15000)
    await page.send('Page.navigate', { url: 'https://zcode.z.ai/' }, 20000)
    await waitForOriginReady(page, 'https://zcode.z.ai', 15000)
  }

  return {
    async solveNext(overrideConfig = undefined) {
      const cfg = overrideConfig ? normalizeCaptchaConfig(overrideConfig) : defaultCfg
      const cfgKey = configKeyOf(cfg)
      let lastError = null
      let interactiveRetried = false
      let duplicateRetriedInPage = false
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await ensureReady()
          const raw = await page.evaluate(buildSdkScript(cfg), 35000)
          const param = parseCaptchaResult(raw)
          cache = { param, region: cfg.region, configKey: cfgKey, at: Date.now() }
          logger.info?.(`[dx-zcode] 会话内验证码已获取（${param.length} 字节）`)
          return { param, region: cfg.region }
        } catch (error) {
          lastError = error
          const code = /** @type {any} */ (error)?.code
          if (code === 'BROWSER_NOT_FOUND') throw error
          // F008：页内实例已重置，先直接页内再试一次（免冷启动 Edge）
          if (code === 'CAPTCHA_DUPLICATE' && !duplicateRetriedInPage && page !== null) {
            duplicateRetriedInPage = true
            logger.warn?.('[dx-zcode] 检测到 F008，页内重建验证实例重试…')
            await sleep(400)
            continue
          }
          // 交互/风控挑战仅重建会话重试一次，避免反复触发风控
          if (code === 'CAPTCHA_INTERACTIVE') {
            if (interactiveRetried) throw error
            interactiveRetried = true
          }
          logger.warn?.(`[dx-zcode] 复用会话第 ${attempt + 1}/3 次求解异常，重建会话：${error instanceof Error ? error.message : String(error)}`)
          await teardown()
          if (attempt < 2) await sleep(600 * (attempt + 1))
        }
      }
      throw lastError
    },
    async close() {
      await teardown()
    },
  }
}

/**
 * 启动浏览器，跑官方 SDK，取回 verifyParam。
 * @param {any} logger
 * @param {{ region: string, prefix: string, sceneId: string }} cfg
 * @returns {Promise<{ param: string, region: string }>}
 */
async function runSolver(logger, cfg) {
  const browser = findBrowser()
  if (browser === '') {
    const e = /** @type {Error & { code: string }} */ (new Error('没找到可用的 Chromium（Edge / Chrome）。请安装其一，或设置 ZCODE_WELFARE_BROWSER 指向可执行文件。'))
    e.code = 'BROWSER_NOT_FOUND'
    throw e
  }
  let lastError = null
  let interactiveRetried = false
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await solveOnce(browser, logger, cfg)
    } catch (error) {
      lastError = error
      const code = /** @type {any} */ (error)?.code
      if (code === 'CAPTCHA_INTERACTIVE') {
        if (interactiveRetried) throw error
        interactiveRetried = true
      }
      logger.warn?.(`[dx-zcode] 验证码求解第 ${attempt + 1}/3 次失败：${error instanceof Error ? error.message : String(error)}`)
      if (attempt < 2) await sleep(600 * (attempt + 1))
    }
  }
  throw lastError
}

/** 跑一次完整求解流程（空闲临时端口 + 独立临时 profile）。 */
async function solveOnce(browser, logger, cfg) {
  const port = await pickFreePort()
  const profile = path.join(os.tmpdir(), `dx-zcode-captcha-${randomUUID().slice(0, 8)}`)
  logger.info?.('[dx-zcode] 启动浏览器求解验证码…')
  const child = spawn(browser, buildBrowserArgs(port, profile), { stdio: 'ignore', windowsHide: false, detached: false })
  /** @type {any} */
  let page = null
  try {
    const target = await waitForDebugger(port, 20000)
    page = await cdp(target)
    await page.send('Page.enable', {}, 15000)
    await page.send('Runtime.enable', {}, 15000)
    await page.send('Page.navigate', { url: 'https://zcode.z.ai/' }, 20000)
    await waitForOriginReady(page, 'https://zcode.z.ai', 15000)

    const raw = await page.evaluate(buildSdkScript(cfg), 35000)
    const param = parseCaptchaResult(raw)
    logger.info?.(`[dx-zcode] 验证码已获取（${param.length} 字节）`)
    return { param, region: cfg.region }
  } finally {
    try { page?.close() } catch {}
    killBrowserTree(child)
    setTimeout(() => {
      try {
        fs.rmSync(profile, { recursive: true, force: true })
      } catch {
        /* 目录可能仍被占用。 */
      }
    }, 3000).unref?.()
  }
}

/**
 * 等待页面跳转到目标 origin 且 DOM 可交互，替代盲目 sleep 防止竞态异常。
 * @param {{ evaluate: (expr: string, timeoutMs?: number) => Promise<any> }} page
 * @param {string} originPrefix
 * @param {number} timeoutMs
 */
async function waitForOriginReady(page, originPrefix, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const ok = await page.evaluate(
        `Boolean(location.href.startsWith(${JSON.stringify(originPrefix)}) && (document.readyState === 'interactive' || document.readyState === 'complete') && document.body)`,
        5000,
      )
      if (ok) {
        await sleep(300)
        return
      }
    } catch {
      /* 导航切换瞬间 execution context 会重置，短暂等待继续轮询。 */
    }
    await sleep(250)
  }
  const e = /** @type {Error & { code: string }} */ (new Error(`等待 ${originPrefix} 页面就绪超时`))
  e.code = 'CAPTCHA_PAGE_TIMEOUT'
  throw e
}

/** C11：Edge/Chrome 偶发 kill 不掉——Windows 用 taskkill /T /F 兜底整树清理。 */
function killBrowserTree(child) {
  try { child.kill() } catch {}
  if (process.platform === 'win32' && child.pid) {
    try {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      killer.unref?.()
    } catch {
      /* taskkill 不可用时保留原 kill 结果。 */
    }
  }
}

/**
 * 等 CDP 端点就绪，返回一个 page target 的 webSocketDebuggerUrl。
 * @param {number} port
 * @param {number} timeoutMs
 * @returns {Promise<string>}
 */
function waitForDebugger(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (err, value) => {
      if (done) return
      done = true
      if (err) reject(err)
      else resolve(value)
    }
    const tick = () => {
      if (done) return
      let retried = false
      const retry = () => {
        if (done || retried) return
        retried = true
        if (Date.now() > deadline) {
          finish(Object.assign(new Error('浏览器调试端口没有就绪'), { code: 'BROWSER_TIMEOUT' }))
          return
        }
        setTimeout(tick, 250)
      }
      const req = http.get({ host: '127.0.0.1', port, path: '/json/list', timeout: 1500 }, (res) => {
        /** @type {Buffer[]} */
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('error', retry)
        res.on('end', () => {
          try {
            const list = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            const page = Array.isArray(list) ? list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) : null
            if (page?.webSocketDebuggerUrl) {
              finish(null, page.webSocketDebuggerUrl)
              return
            }
          } catch {
            /* 还没起来。 */
          }
          retry()
        })
      })
      req.on('timeout', () => {
        req.destroy()
        retry()
      })
      req.on('error', retry)
    }
    tick()
  })
}

/**
 * 极简 CDP 客户端（带打开超时、单指令超时与断连回收，杜绝永久挂起）。
 * @param {string} wsUrl
 * @returns {Promise<{ send: (method: string, params?: any, timeoutMs?: number) => Promise<any>, evaluate: (expr: string, timeoutMs?: number) => Promise<any>, close: () => void }>}
 */
async function cdp(wsUrl) {
  const { WebSocket } = await import('ws').catch(() => ({ WebSocket: globalThis.WebSocket }))
  const ws = new WebSocket(wsUrl)
  let nextId = 1
  let closed = false
  /** @type {Map<number, { resolve: (v:any)=>void, reject: (e:any)=>void, timer: any }>} */
  const pending = new Map()

  const rejectAll = (reason) => {
    for (const [id, entry] of pending) {
      pending.delete(id)
      clearTimeout(entry.timer)
      entry.reject(reason)
    }
  }

  await new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { ws.close() } catch {}
      reject(Object.assign(new Error('CDP 连接超时'), { code: 'CDP_CONNECT' }))
    }, 10000)
    ws.addEventListener('open', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(undefined)
    }, { once: true })
    ws.addEventListener('error', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(Object.assign(new Error('CDP 连接失败'), { code: 'CDP_CONNECT' }))
    }, { once: true })
  })

  ws.addEventListener('message', (event) => {
    let msg
    try {
      msg = JSON.parse(String(event.data))
    } catch {
      return
    }
    if (msg.id === undefined) return
    const entry = pending.get(msg.id)
    if (entry === undefined) return
    pending.delete(msg.id)
    clearTimeout(entry.timer)
    if (msg.error !== undefined) entry.reject(new Error(msg.error.message ?? 'CDP error'))
    else entry.resolve(msg.result)
  })
  ws.addEventListener('close', () => {
    closed = true
    rejectAll(Object.assign(new Error('CDP 连接已关闭'), { code: 'CDP_CLOSED' }))
  })
  ws.addEventListener('error', () => {
    closed = true
    rejectAll(Object.assign(new Error('CDP 通信异常'), { code: 'CDP_ERROR' }))
  })

  /** @param {string} method @param {any} [params] @param {number} [timeoutMs] */
  const send = (method, params = {}, timeoutMs = 25000) =>
    new Promise((resolve, reject) => {
      if (closed) {
        reject(Object.assign(new Error('CDP 连接已断开'), { code: 'CDP_CLOSED' }))
        return
      }
      const id = nextId++
      const timer = setTimeout(() => {
        const entry = pending.get(id)
        if (!entry) return
        pending.delete(id)
        entry.reject(Object.assign(new Error(`CDP 指令超时（${method}）`), { code: 'CDP_TIMEOUT' }))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try {
        ws.send(JSON.stringify({ id, method, params }))
      } catch (e) {
        pending.delete(id)
        clearTimeout(timer)
        reject(e)
      }
    })

  return {
    send,
    async evaluate(expr, timeoutMs = 35000) {
      const result = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, timeoutMs)
      if (result?.exceptionDetails) {
        throw Object.assign(new Error(`页面脚本异常：${result.exceptionDetails.text ?? ''}`), { code: 'PAGE_SCRIPT' })
      }
      return result?.result?.value
    },
    close() {
      closed = true
      rejectAll(Object.assign(new Error('CDP 会话已关闭'), { code: 'CDP_CLOSED' }))
      try {
        ws.close()
      } catch {
        /* 已关闭。 */
      }
    },
  }
}

/**
 * 在页面上跑阿里云无感 SDK（复用已加载页面与 SDK 脚本，每次求解重建组件实例，
 * 避免 popup 单次实例重复调用触发 F008）。返回结构化结果对象。
 * 与官方 ZCode 4.2.1 一致：支持 `fail` 回调终态通过（T006/param）、
 * 识别 `F008` 重复提交与 `F001/F015` 交互挑战。
 * @param {{ region: string, prefix: string, sceneId: string }} cfg
 * @returns {string}
 */
function buildSdkScript(cfg) {
  return `(async () => {
    const SDK_URL = 'https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js';
    const CFG = ${JSON.stringify(cfg)};

    const getInit = () => window.initAliyunCaptcha || window.AliyunCaptcha?.initAliyunCaptcha;
    const destroyPrev = () => {
      try { window.__dxzCaptchaPrevInstance?.destroy?.(); } catch {}
      window.__dxzCaptchaPrevInstance = null;
      const prev = document.getElementById('zcode-aliyun-captcha-container');
      if (prev) prev.remove();
    };
    const extractParam = (v) => {
      if (typeof v === 'string') return v.trim();
      if (v && typeof v === 'object') {
        const p = v.captchaVerifyParam || v.CaptchaVerifyParam;
        if (typeof p === 'string') return p.trim();
      }
      return '';
    };
    const verifyCodeOf = (v) => {
      if (!v || typeof v !== 'object') return '';
      const c = v.verifyCode || v.VerifyCode;
      return typeof c === 'string' ? c.trim() : '';
    };

    const loadScript = () => new Promise((resolve, reject) => {
      if (typeof getInit() === 'function') return resolve(false);
      const stale = document.querySelector('script[src="' + SDK_URL + '"]');
      if (stale) stale.remove();
      const el = document.createElement('script');
      el.src = SDK_URL;
      el.async = true;
      const t = setTimeout(() => {
        el.remove();
        reject(new Error('script load timeout'));
      }, 12000);
      el.onload = () => {
        clearTimeout(t);
        if (typeof getInit() === 'function') resolve(true);
        else { el.remove(); reject(new Error('script loaded without initAliyunCaptcha')); }
      };
      el.onerror = () => {
        clearTimeout(t);
        el.remove();
        reject(new Error('load ' + SDK_URL));
      };
      document.head.appendChild(el);
    });

    try {
      const freshlyLoaded = await loadScript();
      if (freshlyLoaded) {
        await new Promise((r) => setTimeout(r, 1200));
      }
    } catch (e) {
      return { ok: false, code: 'SCRIPT_LOAD_FAILED', detail: e && e.message ? e.message : String(e) };
    }

    const init = getInit();
    if (typeof init !== 'function') {
      return { ok: false, code: 'SDK_MISSING', detail: Object.keys(window).filter((k) => /captcha/i.test(k)).join(',') };
    }

    destroyPrev();
    const d = document.createElement('div');
    d.id = 'zcode-aliyun-captcha-container';
    d.innerHTML = '<div id="zcode-aliyun-captcha-element"></div><button id="zcode-aliyun-captcha-button" type="button">ok</button>';
    document.body.appendChild(d);
    window.AliyunCaptchaConfig = { region: CFG.region, prefix: CFG.prefix };

    return await new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => done({ ok: false, code: 'TIMEOUT', detail: 'verification timeout' }), 20000);
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        destroyPrev();
        resolve(val);
      };
      try {
        init({
          SceneId: CFG.sceneId,
          region: CFG.region,
          prefix: CFG.prefix,
          mode: 'popup',
          showErrorTip: false,
          element: '#zcode-aliyun-captcha-element',
          button: '#zcode-aliyun-captcha-button',
          getInstance: (inst) => {
            if (settled) return;
            window.__dxzCaptchaPrevInstance = inst;
            try {
              if (inst && typeof inst.startTracelessVerification === 'function') {
                inst.startTracelessVerification();
              } else if (inst && typeof inst.show === 'function') {
                inst.show();
              } else {
                const btn = document.getElementById('zcode-aliyun-captcha-button');
                if (btn) btn.click();
                else done({ ok: false, code: 'GET_INSTANCE_FAILED', detail: 'no trigger method' });
              }
            } catch (e) {
              done({ ok: false, code: 'GET_INSTANCE_FAILED', detail: e && e.message ? e.message : String(e) });
            }
          },
          success: (raw) => {
            const p = extractParam(raw);
            if (p && p.length >= 100) done({ ok: true, param: p });
            else done({ ok: false, code: 'INVALID_PARAM', detail: 'length=' + p.length });
          },
          fail: (err) => {
            const vCode = verifyCodeOf(err);
            const p = extractParam(err);
            const terminalPass = err && typeof err === 'object' && ((err.success === true && err.verifyResult === true) || vCode === 'T006');
            if (terminalPass && p && p.length >= 100) {
              done({ ok: true, param: p });
              return;
            }
            const detail = JSON.stringify(err || {});
            const isDup = vCode === 'F008';
            const isInteractive = vCode === 'F001' || vCode === 'F015' || (err && err.success === true && err.verifyResult === false);
            done({
              ok: false,
              code: isDup ? 'DUPLICATE' : (isInteractive ? 'INTERACTIVE' : 'FAIL'),
              detail,
            });
          },
          onError: (err) => {
            done({ ok: false, code: 'ERROR', detail: JSON.stringify(err || {}) });
          },
        });
      } catch (e) {
        done({ ok: false, code: 'INIT_FAILED', detail: e && e.message ? e.message : String(e) });
      }
    });
  })()`
}

/** @param {number} ms @returns {Promise<void>} */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
