#!/usr/bin/env node
/**
 * 纯函数层回归测试（壳外可跑，不依赖 DSH 宿主）。
 * 覆盖：state-store 缓存一致性、isPluginOwnedDir 删除守卫、bindSession 真 LRU、
 * 通道黑名单标记/过期、gateway prompt 转换、welfare 归一化、calllog tokensOf、
 * 验证码 per-plan 求解流（mock getVerification）。
 *
 * 运行：node bin/regression.mjs
 */
import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const results = []
const test = async (name, fn) => {
  try {
    await fn()
    results.push(`PASS ${name}`)
  } catch (error) {
    results.push(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}

// 沙盒数据根：把 DSH_WELFARE_BASE 指到临时目录，避免污染真实 ~/.dsh/dx-zcode
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'dxz-regression-'))
process.env.DSH_WELFARE_BASE = sandbox

// ── state-store ───────────────────────────────────────────────────────────────
const { DATA_ROOT, readPersistedState, writePersistedState } = await import('../lib/state-store.js')
test('state-store: DATA_ROOT 指向沙盒', () => {
  assert.strictEqual(DATA_ROOT, sandbox)
})
test('state-store: 写后读一致（内存缓存）', () => {
  writePersistedState({ a: { enabled: false } })
  assert.strictEqual(readPersistedState().a.enabled, false)
  // 落盘验证
  const raw = JSON.parse(fs.readFileSync(path.join(sandbox, 'account-state.json'), 'utf8'))
  assert.strictEqual(raw.a.enabled, false)
})

// ── pool.js：删除守卫 / LRU / 通道黑名单 ──────────────────────────────────────
const { isPluginOwnedDir, AccountPool } = await import('../lib/pool.js')
test('A1: 插件自建目录判定为 owned', () => {
  assert.strictEqual(isPluginOwnedDir(path.join(DATA_ROOT, 'accounts', 'zc-123')), true)
  assert.strictEqual(isPluginOwnedDir(path.join(DATA_ROOT, 'shadow', 'abc')), true)
  assert.strictEqual(isPluginOwnedDir(DATA_ROOT), false)
})
test('A1: 外部目录判定为非 owned（删除守卫核心）', () => {
  assert.strictEqual(isPluginOwnedDir('D:\\zcode-backup'), false)
  assert.strictEqual(isPluginOwnedDir('D:\\my accounts\\data'), false, '路径含 accounts 子串但不在 DATA_ROOT 下，必须非 owned')
  assert.strictEqual(isPluginOwnedDir(os.homedir()), false)
  assert.strictEqual(isPluginOwnedDir(''), false)
})
function makePool() {
  return new AccountPool({ options: () => ({}), logger: { info() {}, warn() {} } })
}
test('B5: bindSession 超限按 LRU 只删最旧', () => {
  const pool = makePool()
  for (let i = 0; i < 1100; i++) {
    pool.bindSession(`s${i}`, 'acc')
    pool.sessionBindings.get(`s${i}`).lastUsedAt = i // 人为设定时间序
  }
  assert.strictEqual(pool.sessionBindings.size <= 1000, true)
  // 最旧的 s0.. 被删，最新的 s1099 仍在
  assert.strictEqual(pool.sessionBindings.has('s1099'), true)
  assert.strictEqual(pool.sessionBindings.has('s0'), false)
})
test('B13: 通道黑名单标记与过期', () => {
  const pool = makePool()
  pool.markChannelUnavailable('acc1', 'account:zai-individual-coding-plan', 50)
  assert.strictEqual(pool.isChannelBlacklisted('acc1', 'account:zai-individual-coding-plan'), true)
  assert.strictEqual(pool.isChannelBlacklisted('acc1', 'account:zai-start-plan'), false)
  // 过期：手动把时间戳拨回过去
  pool.channelBlacklist.get('acc1').set('account:zai-individual-coding-plan', Date.now() - 1)
  assert.strictEqual(pool.isChannelBlacklisted('acc1', 'account:zai-individual-coding-plan'), false)
})
test('B13: 黑名单持久化落盘', () => {
  const raw = JSON.parse(fs.readFileSync(path.join(sandbox, 'account-state.json'), 'utf8'))
  assert.ok(raw.__channelBlacklist && raw.__channelBlacklist.acc1, '黑名单应写入 account-state.json')
})
function await0() {}


// ── gateway.js：prompt 转换 ───────────────────────────────────────────────────
const { openAIToPrompt, anthropicToPrompt } = await import('../lib/gateway.js')
test('gateway: openAI 多角色扁平化', () => {
  const p = openAIToPrompt({ messages: [
    { role: 'system', content: 'S' },
    { role: 'user', content: 'U1' },
    { role: 'assistant', content: 'A1' },
    { role: 'user', content: 'U2' },
  ] })
  assert.strictEqual(p, 'S\n\nU1\n\n[assistant]\nA1\n\nU2')
})
test('gateway: anthropic system + content blocks（image 落占位符）', () => {
  const p = anthropicToPrompt({ system: 'S', messages: [{ role: 'user', content: [{ type: 'text', text: 'U' }, { type: 'image', source: {} }] }] })
  assert.strictEqual(p, 'S\n\nU\n[图片]')
})

// ── welfare.js：归一化 + per-plan 验证码流 ────────────────────────────────────
const {
  normalizeDelivery,
  MIN_API_APP_VERSION,
  DEFAULT_CAPTCHA_CONFIG,
  resetWelfareRuntime,
  fetchClientCaptchaConfig,
  compareSemver,
  readVersionFromAsar,
  detectInstalledDesktopVersion,
  resolveApiAppVersion,
  apiHeaders,
  survey,
  claim: welfareClaim,
  claimAll: welfareClaimAll,
} = await import('../lib/welfare.js')
const { normalizeCaptchaConfig, parseCaptchaResult, pickFreePort } = await import('../lib/captcha.js')
await test('welfare: resolveApiAppVersion 抬升旧版本、支持自动跟随本机桌面端更高版本', () => {
  assert.strictEqual(resolveApiAppVersion('', { detectedVersion: '' }), MIN_API_APP_VERSION)
  assert.strictEqual(resolveApiAppVersion('unknown', { detectedVersion: '' }), MIN_API_APP_VERSION)
  assert.strictEqual(resolveApiAppVersion('3.18.2-47', { detectedVersion: '' }), MIN_API_APP_VERSION)
  assert.strictEqual(resolveApiAppVersion('4.0.0', { detectedVersion: '' }), MIN_API_APP_VERSION)
  assert.strictEqual(resolveApiAppVersion('4.2.1', { detectedVersion: '' }), '4.2.1')
  assert.strictEqual(resolveApiAppVersion('4.5.0', { detectedVersion: '' }), '4.5.0')
  // 本机桌面端升级到更高版本时自动跟随，且显式更高版本保留
  assert.strictEqual(resolveApiAppVersion('3.18.2-47', { detectedVersion: '4.8.0' }), '4.8.0')
  assert.strictEqual(resolveApiAppVersion('4.2.1', { detectedVersion: '4.8.0' }), '4.8.0')
  assert.strictEqual(resolveApiAppVersion('5.0.0', { detectedVersion: '4.8.0' }), '5.0.0')

  // 构造最小合法 ASAR 验证 readVersionFromAsar 纯 Node 解析
  const fakeAsar = path.join(sandbox, 'fake-app.asar')
  const pkgBytes = Buffer.from(JSON.stringify({ name: '@zcode/desktop', version: '4.9.3' }), 'utf8')
  const headerJson = Buffer.from(JSON.stringify({ files: { 'package.json': { size: pkgBytes.length, offset: '0' } } }), 'utf8')
  const alignedJsonLen = Math.ceil(headerJson.length / 4) * 4
  const headerPickle = Buffer.alloc(16 + alignedJsonLen)
  headerPickle.writeUInt32LE(4, 0)
  headerPickle.writeUInt32LE(8 + alignedJsonLen, 4)
  headerPickle.writeUInt32LE(4 + alignedJsonLen, 8)
  headerPickle.writeUInt32LE(headerJson.length, 12)
  headerJson.copy(headerPickle, 16)
  fs.writeFileSync(fakeAsar, Buffer.concat([headerPickle, pkgBytes]))
  assert.strictEqual(readVersionFromAsar(fakeAsar), '4.9.3')
  assert.strictEqual(detectInstalledDesktopVersion({ candidates: [fakeAsar] }), '4.9.3')

  const hdrs = apiHeaders({ planToken: 'a.b.c', deviceMid: 'mid' }, '3.18.2-47')
  assert.ok(compareSemver(hdrs['X-ZCode-App-Version'], MIN_API_APP_VERSION) >= 0)
})
test('welfare: normalizeDelivery 提取 plan 卡片', () => {
  const cards = normalizeDelivery({ zcode_plan: { plan_id: 'p1', name: 'N', ends_at: 0, starts_at: 0, entitlements: [{ grant_units: 100, capabilities: ['x'] }] } })
  assert.strictEqual(cards.length, 1)
  assert.strictEqual(cards[0].grantUnits, 100)
})
await test('welfare: survey 429 自动重试并正确识别 3 亿待领包与 GLM-5.4 余额', async () => {
  resetWelfareRuntime({ gapMs: 0 })
  const realFetch = globalThis.fetch
  let mktTries = 0
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/marketing/touch')) {
      mktTries++
      if (mktTries === 1) return new Response('', { status: 429, headers: { 'retry-after': '0' } })
      return new Response(JSON.stringify({
        code: 0,
        data: {
          server_time: 1795778540,
          deliveries: [{
            banner: {
              background: {
                args: {
                  zcode_plan: {
                    plan_id: 'zcode-v3-start-plan-1127',
                    name: 'ZCODE WEEKEND BUILD',
                    starts_at: 1795777200,
                    ends_at: 1796000400,
                    entitlements: [{ show_name: 'GLM-5.3-Flash', grant_units: 300000000, effective_at: 1795791600, capabilities: ['model:glm-5.3-flash'] }],
                  },
                },
              },
            },
          }],
        },
      }), { status: 200 })
    }
    if (u.includes('/billing/balance')) {
      return new Response(JSON.stringify({
        code: 0,
        data: {
          server_time: 1795778540,
          plans: [{
            plan_id: 'zcode-v3-start-plan-0817',
            name: 'ZCode Start Plan',
            status: 'active',
            starts_at: 1795778513,
            ends_at: 1796140799,
            entitlements: [
              { show_name: 'GLM-5.4', grant_units: 3000000, effective_at: 0, capabilities: ['model:glm-5.4'] },
              { show_name: 'GLM-5.3-Flash', grant_units: 5000000, effective_at: 0, capabilities: ['model:glm-5.3-flash'] },
            ],
          }],
          balances: [
            { show_name: 'GLM-5.4', total_units: 3000000, available_units: 3000000 },
            { show_name: 'GLM-5.3-Flash', total_units: 5000000, available_units: 5000000 },
          ],
        },
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, data: { plans: [] } }), { status: 200 })
  }
  try {
    const snap = await survey({ planToken: 'a.b.c', deviceMid: 'mid' }, '3.18.2-47')
    assert.strictEqual(mktTries, 2, '429 应自动重试')
    assert.strictEqual(snap.notes.length, 0)
    assert.strictEqual(snap.availableUnits, 8000000)
    const p1127 = snap.plans.find((p) => p.planId === 'zcode-v3-start-plan-1127')
    assert.ok(p1127 && p1127.claimable === true && p1127.grantUnits === 300000000)
    assert.deepStrictEqual(p1127.models, ['GLM-5.3-Flash'])
    const p0817 = snap.plans.find((p) => p.planId === 'zcode-v3-start-plan-0817')
    assert.ok(p0817 && p0817.models.includes('GLM-5.4') && p0817.models.includes('GLM-5.3-Flash'))
  } finally {
    globalThis.fetch = realFetch
  }
})
await test('pool: 1004 无资格记忆持久化 + 单个 captchaSession 复用 + clearIneligible', async () => {
  resetWelfareRuntime({ gapMs: 0 })
  const pool = makePool()
  pool.entries.set('zc-1004', {
    id: 'zc-1004',
    label: '测试号1004',
    source: 'external',
    sourceLabel: '测试',
    dataBaseDir: sandbox,
    sourceRoot: sandbox,
    shadowed: false,
    enabled: true,
    exhausted: false,
    error: '',
    updatedAt: Date.now(),
    account: { id: 'zc-1004', userId: 'u1004', provider: 'bigmodel', cliVersion: '4.0.0', planToken: 'a.b.c', deviceMid: 'mid1' },
    client: null,
    snapshot: null,
  })
  pool.entries.set('zc-ok', {
    id: 'zc-ok',
    label: '测试号OK',
    source: 'external',
    sourceLabel: '测试',
    dataBaseDir: sandbox,
    sourceRoot: sandbox,
    shadowed: false,
    enabled: true,
    exhausted: false,
    error: '',
    updatedAt: Date.now(),
    account: { id: 'zc-ok', userId: 'uok', provider: 'bigmodel', cliVersion: '4.0.0', planToken: 'a.b.c', deviceMid: 'mid2' },
    client: null,
    snapshot: null,
  })

  let sessionCreations = 0
  let solveCalls = 0
  let sessionClosed = 0
  pool.captchaSessionFactory = () => {
    sessionCreations++
    return {
      solveNext: async () => {
        solveCalls++
        return { param: `sess-param-${solveCalls}`, region: 'cn' }
      },
      close: async () => {
        sessionClosed++
      },
    }
  }

  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('/marketing/touch')) {
      return new Response(JSON.stringify({
        code: 0,
        data: {
          server_time: 1795778540,
          deliveries: [{
            banner: {
              zcode_plan: {
                plan_id: 'plan-300m',
                name: 'WEEKEND 300M',
                starts_at: 1795777200,
                ends_at: 1796000400,
                entitlements: [{ show_name: 'GLM-5.3-Flash', grant_units: 300000000, effective_at: 1795791600 }],
              },
            },
          }],
        },
      }), { status: 200 })
    }
    if (u.includes('/billing/balance')) {
      return new Response(JSON.stringify({ code: 0, data: { server_time: 1795778540, plans: [], balances: [] } }), { status: 200 })
    }
    if (u.includes('/billing/claim')) {
      const hdrs = init?.headers || {}
      if (hdrs['X-Device-Mid'] === 'mid1') {
        return new Response(JSON.stringify({ code: 1004, msg: 'no permission' }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 0, message: 'ok' }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, data: { plans: [] } }), { status: 200 })
  }

  try {
    const progressEvents = []
    const res = await pool.claimAll({ onProgress: (e) => progressEvents.push(e) })
    assert.strictEqual(sessionCreations, 1, '多个号只启动 1 个浏览器会话')
    assert.strictEqual(solveCalls, 2, '每个待领号现解一枚验证码')
    assert.strictEqual(sessionClosed, 1, '结束必须关闭复用浏览器会话')
    assert.ok(progressEvents.some((e) => e.phase === 'survey') && progressEvents.some((e) => e.phase === 'claiming'))

    const r1004 = res.find((x) => x.id === 'zc-1004')
    assert.ok(r1004 && r1004.failed.length === 0 && r1004.skipped.some((s) => s.includes('1004')), '1004 归类为已记忆跳过')
    const rOk = res.find((x) => x.id === 'zc-ok')
    assert.ok(rOk && rOk.claimed.length === 1)

    const v1004 = pool.view().find((v) => v.id === 'zc-1004')
    assert.deepStrictEqual(v1004.ineligiblePlans, ['plan-300m'])
    assert.strictEqual(v1004.welfare.plans[0].ineligible, true)
    assert.strictEqual(v1004.welfare.plans[0].claimable, false)

    await pool.clearIneligible('zc-1004')
    const vAfterClear = pool.view().find((v) => v.id === 'zc-1004')
    assert.deepStrictEqual(vAfterClear.ineligiblePlans, [])
    assert.strictEqual(vAfterClear.welfare.plans[0].claimable, true)
  } finally {
    globalThis.fetch = realFetch
  }
})
await test('A4: per-plan getVerification 每活动现取一枚验证码 + 3007 重试', async () => {
  resetWelfareRuntime({ gapMs: 0 })
  let solved = 0
  const plans = [
    { planId: 'p1', name: 'P1', claimable: true },
    { planId: 'p2', name: 'P2', claimable: true },
  ]
  // mock survey：直接传 precomputed
  const calls = []
  const fakeVerification = {
    getVerification: async () => {
      solved++
      return { captchaVerifyParam: `param-${solved}`, captchaRegion: 'cn' }
    },
  }
  // 替换 fetch：mock claim 端点 —— p1 第一次 3007（param 被消耗），随后成功
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body)
    calls.push({ plan: body.plan_id, param: init.headers['X-Aliyun-Captcha-Verify-Param'] })
    const n = calls.filter((c) => c.plan === body.plan_id).length
    if (body.plan_id === 'p1' && n === 1) {
      return new Response(JSON.stringify({ code: 3007 }), { status: 400 })
    }
    return new Response(JSON.stringify({ code: 0, message: 'ok' }), { status: 200 })
  }
  try {
    const r = await welfareClaimAll({ planToken: 'a.b.c', deviceMid: 'd' }, '3.19.0', fakeVerification, { plans, balances: [], serverTime: 1 })
    assert.deepStrictEqual(r.claimed, ['P1（ok）', 'P2（ok）'])
    // p1 被调用 2 次（3007 重试一次），每次 param 都不同
    const p1calls = calls.filter((c) => c.plan === 'p1')
    assert.strictEqual(p1calls.length, 2)
    assert.notStrictEqual(p1calls[0].param, p1calls[1].param, '重试必须使用新验证码')
    // p2 用的是第三枚（不复用 p1 的）
    const p2param = calls.find((c) => c.plan === 'p2').param
    assert.strictEqual(solved, 3)
    assert.strictEqual(p2param, 'param-3')
  } finally {
    globalThis.fetch = realFetch
  }
})
await test('welfare: claim() 429 空体退避重试 + 3007 重试保留 1004 noPermission + data.message 提取', async () => {
  resetWelfareRuntime({ gapMs: 0 })
  const realFetch = globalThis.fetch
  let claimTries = 0
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/billing/claim')) {
      claimTries++
      if (claimTries === 1) return new Response('', { status: 429, headers: { 'retry-after': '0' } })
      return new Response(JSON.stringify({ code: 0, message: 'claimed-after-429' }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
  }
  try {
    const r = await welfareClaim({ planToken: 'a.b.c', deviceMid: 'd' }, '4.2.1', 'plan-429', { captchaVerifyParam: 'vp-1', captchaRegion: 'cn' })
    assert.strictEqual(claimTries, 2, '429 空体应自动重试一次')
    assert.strictEqual(r.ok, true)
  } finally {
    globalThis.fetch = realFetch
  }

  let seq = 0
  const usedParams = []
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.includes('/billing/claim')) {
      usedParams.push(init.headers['X-Aliyun-Captcha-Verify-Param'])
      if (usedParams.length <= 2) return new Response(JSON.stringify({ code: 3007 }), { status: 400 })
      return new Response(JSON.stringify({ code: 1004, data: { message: 'plan quota exhausted' } }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
  }
  try {
    const r = await welfareClaimAll(
      { planToken: 'a.b.c', deviceMid: 'd' },
      '4.2.1',
      { getVerification: async () => ({ captchaVerifyParam: `p-${++seq}`, captchaRegion: 'cn' }) },
      { plans: [{ planId: 'plan-x', name: 'Plan X', claimable: true }], balances: [], serverTime: 1 },
    )
    assert.strictEqual(usedParams.length, 3, '3007 应支持最多 2 次换码重试')
    assert.strictEqual(new Set(usedParams).size, 3, '每次重试必须使用全新验证码')
    assert.strictEqual(r.failed.length, 1)
    assert.strictEqual(r.failed[0].noPermission, true, '重试分支必须保留 noPermission 标记')
    assert.ok(r.failed[0].error.includes('plan quota exhausted'), '应提取 data.message 真实原因')
  } finally {
    globalThis.fetch = realFetch
  }
})
await test('welfare & pool: 动态 captchaConfig 拉取 + 探测失败不被吞成「暂无待领取福利」 + 领取中跳过被动刷新', async () => {
  resetWelfareRuntime({ gapMs: 0 })
  const realFetch = globalThis.fetch
  let receivedCfg = null
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/client/configs')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { configs: { captcha: { enabled: true, region: 'sgp', prefix: 'dynpfx', sceneId: 'dynscene' } } },
      }), { status: 200 })
    }
    if (u.includes('/marketing/touch')) {
      return new Response('', { status: 429, headers: { 'retry-after': '0' } })
    }
    if (u.includes('/billing/balance')) {
      return new Response(JSON.stringify({ code: 0, data: { server_time: 1795778540, plans: [], balances: [] } }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0, data: { plans: [] } }), { status: 200 })
  }
  try {
    const cfg = await fetchClientCaptchaConfig({ planToken: 'a.b.c', deviceMid: 'mid' }, '4.2.1', { force: true })
    assert.deepStrictEqual(cfg, { region: 'sgp', prefix: 'dynpfx', sceneId: 'dynscene' })

    const snap = await survey({ planToken: 'a.b.c', deviceMid: 'mid' }, '4.2.1', { includePreview: false })
    assert.strictEqual(snap.surveyFailed, true)
    assert.strictEqual(snap.rateLimited, true)

    const pool = makePool()
    pool.entries.set('zc-err', {
      id: 'zc-err', label: '限流号', source: 'external', sourceLabel: '测试',
      dataBaseDir: sandbox, sourceRoot: sandbox, shadowed: false,
      enabled: true, exhausted: false, error: '', updatedAt: Date.now(),
      account: { id: 'zc-err', userId: 'uerr', provider: 'zai', cliVersion: '4.2.1', planToken: 'a.b.c', deviceMid: 'merr' },
      client: null, snapshot: null,
    })
    pool._claiming = true
    const skippedRefresh = await pool.refreshAll(false)
    assert.strictEqual(skippedRefresh.length, 1)
    assert.strictEqual(pool.entries.get('zc-err').snapshot, null, '领取中不应触发被动刷新')
    pool._claiming = false

    const res = await pool.claimAll({
      captchaSessionFactory: (c) => { receivedCfg = c; return { solveNext: async () => ({ param: 'x', region: 'cn' }), close: async () => {} } },
    })
    assert.strictEqual(res[0].skipped.length, 0, '探测失败不得伪装成暂无待领取')
    assert.strictEqual(res[0].failed.length, 1)
    assert.ok(res[0].failed[0].error.includes('429'), '应透传真实 429 原因')
    assert.strictEqual(receivedCfg, null, '无待领号时不启动浏览器会话')
  } finally {
    globalThis.fetch = realFetch
    resetWelfareRuntime({ gapMs: 0 })
  }
})
await test('captcha: 动态配置归一化 + 错误分类 + 空闲端口分配', async () => {
  assert.deepStrictEqual(normalizeCaptchaConfig(undefined), DEFAULT_CAPTCHA_CONFIG)
  assert.deepStrictEqual(normalizeCaptchaConfig({ prefix: 'p2', sceneId: 's2' }), { region: 'cn', prefix: 'p2', sceneId: 's2' })
  const fakeParam = 'eyJ' + 'a'.repeat(120)
  assert.strictEqual(parseCaptchaResult({ ok: true, param: fakeParam }), fakeParam)
  assert.throws(() => parseCaptchaResult({ ok: false, code: 'TIMEOUT', detail: 'x' }), (e) => e.code === 'CAPTCHA_TIMEOUT')
  assert.throws(() => parseCaptchaResult({ ok: false, code: 'DUPLICATE', detail: 'F008' }), (e) => e.code === 'CAPTCHA_DUPLICATE')
  assert.throws(() => parseCaptchaResult({ ok: false, code: 'INTERACTIVE', detail: 'F001' }), (e) => e.code === 'CAPTCHA_INTERACTIVE')
  assert.throws(() => parseCaptchaResult({ ok: false, code: 'SCRIPT_LOAD_FAILED', detail: 'net' }), (e) => e.code === 'CAPTCHA_SCRIPT_LOAD')
  const port = await pickFreePort()
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535)
})

// ── calllog.js：tokensOf ──────────────────────────────────────────────────────
const { tokensOf } = await import('../lib/calllog.js')
await test('calllog: uncached input 扣减缓存命中', () => {
  const t = tokensOf({ inputTokens: 1000, outputTokens: 100, cacheReadTokens: 800, totalTokens: 1900 })
  assert.strictEqual(t.input, 1000, '显式 inputTokens 视为 uncached，不再扣减')
  assert.strictEqual(t.cached, 800)
  assert.strictEqual(t.cacheRate, 44)
})
await test('calllog: input_tokens 含缓存时扣减', () => {
  const t = tokensOf({ input_tokens: 1800, output_tokens: 100, cache_read_tokens: 800 })
  assert.strictEqual(t.input, 1000)
})

// ── direct-channel.js：版本门禁抬升 + 非 SSE JSON 显式归因 + CRLF SSE + 多模态图片 ──
const { buildDirectHeaders, mapMessages, streamDirectCall } = await import('../lib/direct-channel.js')
const { extractGatewayImages } = await import('../lib/gateway.js')
await test('direct-channel: mapMessages 多模态图片映射（DSH attachment + tool_result + offloaded）', () => {
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')
  const reqImages = new Map([
    ['sha256:aaa111', { data: new Uint8Array(pngBytes), mediaType: 'image/png', width: 1, height: 1, bytes: pngBytes.length }],
  ])
  const mapped = mapMessages([
    {
      role: 'user',
      content: [
        { type: 'text', text: '这是什么颜色？' },
        { type: 'image', attachment: { attachmentId: 'sha256:aaa111', name: 'red.png', width: 1, height: 1, mediaType: 'image/png' } },
        { type: 'image', offloaded: true, attachment: { attachmentId: 'sha256:bbb222', name: 'old.png' } },
      ],
    },
    {
      role: 'tool',
      toolCallId: 'call_1',
      content: [
        { type: 'text', text: '截图如下' },
        { type: 'image', attachment: { attachmentId: 'sha256:aaa111', name: 'shot.png', width: 1, height: 1, mediaType: 'image/png' } },
      ],
    },
  ], {
    requestImages: reqImages,
    handleText: (ref) => `[Image ${ref.name}]`,
    offloadedText: (ref) => `[omitted ${ref.name}]`,
  })
  assert.strictEqual(mapped.length, 1, '连续 user 与 tool_result 合并为单条 user 轮次')
  const blocks = mapped[0].content
  assert.ok(blocks.some((b) => b.type === 'text' && b.text === '这是什么颜色？'))
  assert.ok(blocks.some((b) => b.type === 'text' && b.text === '[Image red.png]'))
  assert.ok(blocks.some((b) => b.type === 'image' && b.source?.type === 'base64' && b.source?.media_type === 'image/png' && b.source?.data === pngBytes.toString('base64')))
  assert.ok(blocks.some((b) => b.type === 'text' && b.text === '[omitted old.png]'))
  const toolRes = blocks.find((b) => b.type === 'tool_result')
  assert.ok(toolRes && Array.isArray(toolRes.content) && toolRes.content.some((c) => c.type === 'image' && c.source?.media_type === 'image/png'))
})
await test('gateway: extractGatewayImages 解析 OpenAI data URI 与 Anthropic base64 图片', () => {
  const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='
  const oai = extractGatewayImages({
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } }] }],
  })
  assert.strictEqual(oai.length, 1)
  assert.strictEqual(oai[0].kind, 'image')
  assert.strictEqual(oai[0].mimeType, 'image/png')
  assert.strictEqual(oai[0].dataBase64, b64)
  const ant = extractGatewayImages({
    messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } }] }],
  })
  assert.strictEqual(ant.length, 1)
  assert.strictEqual(ant[0].mimeType, 'image/jpeg')
})
await test('direct-channel: 默认及旧版本请求头抬升至 >= MIN_API_APP_VERSION，高版本保留', () => {
  const hDefault = buildDirectHeaders({ planToken: 'p', deviceMid: 'm' })
  assert.ok(compareSemver(hDefault['X-ZCode-App-Version'], MIN_API_APP_VERSION) >= 0)
  assert.ok(hDefault['user-agent'].startsWith(`ZCode/${hDefault['X-ZCode-App-Version']} `))
  const hOld = buildDirectHeaders({ planToken: 'p', deviceMid: 'm' }, '3.18.2-47')
  assert.ok(compareSemver(hOld['X-ZCode-App-Version'], MIN_API_APP_VERSION) >= 0)
  const hNew = buildDirectHeaders({ planToken: 'p', deviceMid: 'm' }, '9.9.9')
  assert.strictEqual(hNew['X-ZCode-App-Version'], '9.9.9')
})
await test('direct-channel: 非 SSE JSON 显式抛错 + CRLF SSE 正常解析', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('{"code":0,"msg":"","logid":"abc"}', {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  })
  try {
    let caught = null
    try {
      for await (const _ of streamDirectCall({ planToken: 'p', deviceMid: 'm', modelId: 'GLM-5.3-Flash', messages: [{ role: 'user', content: 'hi' }] })) {}
    } catch (e) {
      caught = e
    }
    assert.ok(caught && caught.message.includes('非 SSE 响应') && caught.message.includes('abc'))

    const sseBody = [
      'event: message_start\r\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\r\n\r\n',
      'event: content_block_start\r\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\r\n\r\n',
      'event: content_block_delta\r\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"OK"}}\r\n\r\n',
      'event: message_delta\r\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\r\n\r\n',
      'event: message_stop\r\ndata: {"type":"message_stop"}\r\n\r\n',
    ].join('')
    globalThis.fetch = async () => new Response(sseBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    })
    const chunks = []
    for await (const c of streamDirectCall({ planToken: 'p', deviceMid: 'm', modelId: 'GLM-5.3-Flash', messages: [{ role: 'user', content: 'hi' }] })) {
      chunks.push(c)
    }
    assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'OK'))
    assert.ok(chunks.some((c) => c.type === 'finish' && c.reason?.kind === 'stop'))
  } finally {
    globalThis.fetch = realFetch
  }
})
await test('direct-channel: HTTP 429 / 3009 模型繁忙首包前退避重试并成功恢复', async () => {
  const realFetch = globalThis.fetch
  let tries = 0
  globalThis.fetch = async () => {
    tries++
    if (tries === 1) {
      return new Response('{"code":3009,"msg":"Model is busy. Please try again later or switch models."}', {
        status: 429,
        headers: { 'content-type': 'application/json' },
      })
    }
    const sseBody = [
      'event: message_start\n',
      'data: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n',
      'event: content_block_delta\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"RECOVERED"}}\n\n',
      'event: message_delta\n',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      'event: message_stop\n',
      'data: {"type":"message_stop"}\n\n',
    ].join('')
    return new Response(sseBody, {
      status: 200,
      headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    })
  }
  try {
    const chunks = []
    for await (const c of streamDirectCall({ planToken: 'p', deviceMid: 'm', modelId: 'GLM-5.4', messages: [{ role: 'user', content: 'hi' }] })) {
      chunks.push(c)
    }
    assert.strictEqual(tries, 2, '3009 应自动短暂退避重试')
    assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'RECOVERED'))
  } finally {
    globalThis.fetch = realFetch
  }
})
await test('direct-channel: 区分 3012 账号禁用 (ACCOUNT_DISABLED) 与客户端拒绝 (GATE_3012) 并透传原文', async () => {
  const realFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response(
      JSON.stringify({ code: 3012, msg: 'Your Start Plan has been disabled for misuse, such as proxying it to non-ZCode clients.' }),
      { status: 405, headers: { 'content-type': 'application/json' } },
    )
    let err1 = null
    try {
      for await (const _ of streamDirectCall({ planToken: 'p', deviceMid: 'm', modelId: 'GLM-5.4', messages: [{ role: 'user', content: 'hi' }] })) {}
    } catch (e) { err1 = e }
    assert.ok(err1 && err1.code === 'ACCOUNT_DISABLED', `应分类为 ACCOUNT_DISABLED，实际=${err1?.code}`)
    assert.ok(err1.message.includes('disabled for misuse'), '应透传上游禁用原文')

    globalThis.fetch = async () => new Response(
      JSON.stringify({ code: 3012, msg: 'Unsupported client. Please use the official ZCode client.' }),
      { status: 405, headers: { 'content-type': 'application/json' } },
    )
    let err2 = null
    try {
      for await (const _ of streamDirectCall({ planToken: 'p', deviceMid: 'm', modelId: 'GLM-5.4', messages: [{ role: 'user', content: 'hi' }] })) {}
    } catch (e) { err2 = e }
    assert.ok(err2 && err2.code === 'GATE_3012', `应分类为 GATE_3012，实际=${err2?.code}`)
    assert.ok(err2.message.includes('Unsupported client'), '应透传上游客户端拒绝原文')
  } finally {
    globalThis.fetch = realFetch
  }
})

console.log(results.join('\n'))
console.log(process.exitCode ? '\n== 存在失败 ==' : '\n== 全部通过 ==')
