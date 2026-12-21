// 端到端验收测试 — Magpie 插件 maas-antdigital
// 运行：node --test
// 零外部依赖；全部网络由 fetch stub 替代；全部数据为合成占位值，不含任何真实凭据。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { AntdigitalAuthPlugin, _internal } from '../index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)

const hooks = await AntdigitalAuthPlugin({})

// ---- 合成凭据（非真实，唯一长 token 用于“不回显”断言）----
const KEY = 'SYN-KEY-9f2e7a1c'
const COOKIE = 'authorization=hmac%20TESTCOOKIE9f2e; ALIPAYJSESSIONID=TESTSESS77aa'
const F13 = { success: false, errorMsg: 'Forbidden', errorCode: 10002, errorDetail: '[AntCloudIamClientImpl] verifyUserSession failed, request=', data: null }
const NOW = Date.parse('2026-12-19T00:00:00Z')

// ---- fetch stub ----
const J = (status, body) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

async function withFetch(routes, fn) {
  const calls = []
  const stub = async (input, init = {}) => {
    let url, headers
    if (typeof input === 'string' || input instanceof URL) {
      url = input instanceof URL ? input.href : input
      headers = new Headers(init.headers || {})
    } else if (input && typeof input.url === 'string') {
      url = input.url
      headers = input.headers instanceof Headers ? input.headers : new Headers(input.headers || {})
    } else {
      url = String(input)
      headers = new Headers(init.headers || {})
    }
    const rec = { url, method: String(init.method || 'GET').toUpperCase(), headers }
    calls.push(rec)
    for (const [needle, handler] of routes) {
      if (url.includes(needle)) return handler(rec, calls)
    }
    throw new Error('stub fetch: no route for ' + url)
  }
  const orig = globalThis.fetch
  globalThis.fetch = stub
  try {
    return await fn(calls)
  } finally {
    globalThis.fetch = orig
  }
}

const okOverview = {
  success: true,
  data: {
    totalCredit: 1000, totalRemainingCredit: 875, totalConsumedCredit: 125, monthlyConsumedCredit: 10,
    nearestExpireDays: 12, nearestExpirePackageName: 'Token Plan for Agent',
    activePackages: [{ packageDisplayName: 'Token Plan for Agent', remainingCredit: 500, totalCredit: 1000, expireDays: 12 }],
  },
}

// ================= 形态与配置 =================

test('AC-01 provider id 与显示名', async () => {
  assert.strictEqual(_internal.ID, 'maas-antdigital')
  assert.match(_internal.ID, /^[a-z0-9-]+$/)
  assert.strictEqual(_internal.DISPLAY_NAME, 'Maas AntDigital')
  assert.strictEqual(hooks.provider.id, 'maas-antdigital')
  assert.strictEqual(hooks.auth.provider, 'maas-antdigital')
  const cfg = {}
  await hooks.config(cfg)
  assert.strictEqual(cfg.provider['maas-antdigital'].name, 'Maas AntDigital')
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.strictEqual(pkg.magpie.name, 'Maas AntDigital')
})

test('AC-02 导出面（index.mjs / opencode.mjs）', async () => {
  const ns = await import('../index.mjs')
  assert.deepStrictEqual(Object.keys(ns).sort(), ['AntdigitalAuthPlugin', '_internal'])
  assert.strictEqual(typeof ns.AntdigitalAuthPlugin, 'function')
  assert.ok(ns._internal && typeof ns._internal === 'object' && !Array.isArray(ns._internal))
  const nsOpen = await import('../opencode.mjs')
  assert.deepStrictEqual(Object.keys(nsOpen), ['AntdigitalAuthPlugin'])
  assert.strictEqual(typeof nsOpen.AntdigitalAuthPlugin, 'function')
})

test('AC-03/AC-32 钩子形态与无签到', () => {
  assert.strictEqual(typeof hooks.config, 'function')
  assert.strictEqual(typeof hooks.auth.loader, 'function')
  assert.strictEqual(typeof hooks.auth.usage, 'function')
  assert.strictEqual(typeof hooks.provider.models, 'function')
  assert.ok(Array.isArray(hooks.auth.methods))
  for (const k of ['checkin', 'action', 'refresh']) assert.ok(!(k in hooks.auth), 'auth 不应含 ' + k)
})

test('AC-04 config 声明且不覆盖既有配置', async () => {
  const fresh = {}
  await hooks.config(fresh)
  assert.deepStrictEqual(fresh.provider['maas-antdigital'], {
    name: 'Maas AntDigital', npm: '@ai-sdk/openai-compatible', api: 'https://maas-api.antdigital.com/v1', models: {},
  })
  const mine = { provider: { 'maas-antdigital': { name: 'UserCustom', models: { m1: {} } }, 'other-prov': { name: 'Other' } } }
  await hooks.config(mine)
  assert.deepStrictEqual(mine.provider['maas-antdigital'], { name: 'UserCustom', models: { m1: {} } })
  assert.deepStrictEqual(mine.provider['other-prov'], { name: 'Other' })
})

test('AC-05 登录方法与 prompts', () => {
  assert.strictEqual(hooks.auth.methods.length, 2)
  const browser = hooks.auth.methods[0]
  assert.strictEqual(browser.type, 'oauth')
  assert.strictEqual(typeof browser.authorize, 'function')
  assert.deepStrictEqual(browser.prompts.map((p) => p.key), ['apiKey'])
  for (const p of browser.prompts) {
    assert.strictEqual(p.type, 'password')
    assert.strictEqual(typeof p.validate, 'function')
    const bad = p.validate('')
    assert.ok(typeof bad === 'string' && bad.length > 0, '空输入应返回错误文案')
    assert.strictEqual(p.validate('x'), undefined)
  }
  const m = hooks.auth.methods[1]
  assert.strictEqual(m.type, 'api')
  assert.strictEqual(typeof m.authorize, 'function')
  assert.deepStrictEqual(m.prompts.map((p) => p.key), ['apiKey', 'cookie'])
  for (const p of m.prompts) {
    assert.strictEqual(p.type, 'password')
    assert.strictEqual(typeof p.validate, 'function')
    const bad = p.validate('')
    assert.ok(typeof bad === 'string' && bad.length > 0, '空输入应返回错误文案')
    assert.strictEqual(p.validate('x'), undefined)
  }
})

// ================= 登录 / 凭据 =================

test('AC-06 authorize 成功路径与请求断言', async () => {
  await withFetch([
    ['/v1/models', () => J(200, { data: [{ id: 'm1' }] })],
    ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: 't-1', nickName: 'Ada' } })],
  ], async (calls) => {
    const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: 'K', cookie: 'C=1' })
    assert.deepStrictEqual(r, {
      type: 'success',
      key: 'K',
      accountId: 'Ada',
      uid: 't-1',
      metadata: { cookie: 'C=1', tenantId: 't-1', user: 'Ada' },
    })
    assert.strictEqual(calls.length, 2)
    assert.strictEqual(calls[0].url, 'https://maas-api.antdigital.com/v1/models?limit=1')
    assert.strictEqual(calls[0].headers.get('authorization'), 'Bearer K')
    assert.strictEqual(calls[0].headers.get('cookie'), null)
    assert.strictEqual(calls[1].url, 'https://maas.antdigital.com/onexapi/common/spi/userInfo')
    assert.strictEqual(calls[1].headers.get('cookie'), 'C=1')
    assert.ok((calls[1].headers.get('referer') || '').startsWith('https://maas.antdigital.com'), 'referer 应指向控制台')
    assert.ok(/chrome/i.test(calls[1].headers.get('user-agent') || ''), '应携带浏览器 UA')
  })
})

test('AC-07 缺凭据直接失败且零请求', async () => {
  await withFetch([['/', () => J(200, {})]], async (calls) => {
    const a = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ cookie: 'C=1' })
    assert.strictEqual(a.type, 'failed')
    assert.match(a.error, /api key/i)
    const b = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: 'K' })
    assert.strictEqual(b.type, 'failed')
    assert.match(b.error, /cookie/i)
    assert.strictEqual(calls.length, 0)
  })
})

test('AC-08 API Key 被拒（401）→ failed 且不回显凭据', async () => {
  await withFetch([
    ['/v1/models', () => J(401, { type: 'error', error: { type: 'authentication_error', message: 'Invalid API key' } })],
    ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: 't-1' } })],
  ], async () => {
    const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
    assert.strictEqual(r.type, 'failed')
    assert.match(r.error, /api key/i)
    assert.ok(!r.error.includes(KEY), '错误不得回显 apiKey')
    assert.ok(!r.error.includes('TESTCOOKIE9f2e') && !r.error.includes('TESTSESS77aa'), '错误不得回显 cookie')
  })
})

test('AC-09 Cookie 失效（403 F13 包络）→ failed 含过期语义', async () => {
  await withFetch([
    ['/v1/models', () => J(200, { data: [{ id: 'm1' }] })],
    ['/onexapi/common/spi/userInfo', () => J(403, F13)],
  ], async () => {
    const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
    assert.strictEqual(r.type, 'failed')
    assert.match(r.error, /cookie/i)
    assert.match(r.error, /expired|失效|过期|sign/i)
    assert.ok(!r.error.includes(KEY))
    assert.ok(!r.error.includes('TESTCOOKIE9f2e') && !r.error.includes('TESTSESS77aa'))
  })
})

test('AC-10 models 非鉴权失败被容忍', async () => {
  await withFetch([
    ['/v1/models', () => J(500, { error: 'boom' })],
    ['/onexapi/common/spi/userInfo', () => { throw new Error('network down') }],
  ], async () => {
    const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
    assert.strictEqual(r.type, 'failed')
  })
  await withFetch([
    ['/v1/models', () => { throw new Error('network down') }],
    ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: 't-1', nickName: 'Ada' } })],
  ], async () => {
    const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
    assert.strictEqual(r.type, 'success')
    assert.strictEqual(r.metadata.tenantId, 't-1')
  })
})

test('AC-11 成功结果携带账号显示名与唯一 uid；非邮箱不回填 metadata.email', async () => {
  await withFetch([
    ['/v1/models', () => J(200, { data: [{ id: 'm1' }] })],
    ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: 't-1', nickName: 'Ada' } })],
  ], async () => {
    const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
    assert.strictEqual(r.accountId, 'Ada')
    assert.strictEqual(r.uid, 't-1')
    assert.ok(!('email' in r.metadata), '昵称不是邮箱，不应写入 metadata.email')
    assert.deepStrictEqual(Object.keys(r.metadata).sort(), ['cookie', 'tenantId', 'user'])
  })
  await withFetch([
    ['/v1/models', () => J(200, { data: [{ id: 'm1' }] })],
    ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: 't-2' } })],
  ], async () => {
    const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
    assert.strictEqual(r.accountId, 't-2')
    assert.strictEqual(r.uid, 't-2')
    assert.ok(!('email' in r.metadata), 'tenant 兜底不是邮箱，不应写入 metadata.email')
    assert.deepStrictEqual(Object.keys(r.metadata).sort(), ['cookie', 'tenantId'])
  })
})

test('AC-12 loader 只回 API Key 不带 cookie', async () => {
  const r = await hooks.auth.loader(async () => ({ type: 'api', key: 'K', metadata: { cookie: 'C=1' } }))
  assert.deepStrictEqual(r, { baseURL: 'https://maas-api.antdigital.com/v1', apiKey: 'K' })
  assert.ok(!('cookie' in r))
  assert.deepStrictEqual(await hooks.auth.loader(async () => null), {})
  assert.deepStrictEqual(await hooks.auth.loader(async () => { throw new Error('x') }), {})
})

test('AC-12b normalize', () => {
  assert.strictEqual(_internal.normalizeCookie(' Cookie: a=1\r\nb=2 '), 'a=1 b=2')
  assert.strictEqual(_internal.normalizeApiKey('  k  '), 'k')
})

// ================= 模型 =================

const CHAT_ROWS = [
  { id: 'deepseek-v4.1-flash-1214', display_name: 'DeepSeek-V4.1-Flash-1214', created_at: '2026-12-14T10:00:00Z', max_input_tokens: 1000000, max_tokens: 384000 },
  { id: 'glm-5.4', display_name: 'GLM-5.4', created_at: '2026-11-01T08:00:00Z' },
  { id: 'qwen3-vl-plus', display_name: 'Qwen3-VL-Plus' },
]
const NONCHAT_ROWS = [
  { id: 'text-embedding-v4', display_name: 'Text Embedding V4' },
  { id: 'qwen3-tts-flash', display_name: 'Qwen3 TTS' },
  { id: 'wan2.7-t2v', display_name: 'Wan T2V' },
  { id: 'agentar_video_pro', display_name: 'AgentAR Video' },
]

test('AC-13 provider.models 过滤与行映射', async () => {
  await withFetch([
    ['/v1/models', () => J(200, { data: [...CHAT_ROWS, ...NONCHAT_ROWS], first_id: '', last_id: '', has_more: false })],
  ], async (calls) => {
    const r = await hooks.provider.models({}, { auth: { key: KEY } })
    assert.deepStrictEqual(Object.keys(r).sort(), ['deepseek-v4.1-flash-1214', 'glm-5.4', 'qwen3-vl-plus'])
    assert.deepStrictEqual(r['deepseek-v4.1-flash-1214'], {
      id: 'deepseek-v4.1-flash-1214',
      name: 'DeepSeek-V4.1-Flash-1214',
      api: { id: 'deepseek-v4.1-flash-1214', url: 'https://maas-api.antdigital.com/v1', npm: '@ai-sdk/openai-compatible' },
      status: 'active',
      headers: {},
      options: {},
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context: 1000000, output: 384000 },
      capabilities: {
        temperature: true, reasoning: false, attachment: false, toolcall: true,
        input: { text: true, image: false, audio: false, video: false, pdf: false },
        output: { text: true, image: false, audio: false, video: false, pdf: false },
        interleaved: false,
      },
      release_date: '2026-12-14',
      variants: {},
    })
    const g = r['glm-5.4']
    assert.deepStrictEqual(g.limit, { context: 128000, output: 32000 })
    assert.strictEqual(g.release_date, '2026-11-01')
    assert.strictEqual(g.capabilities.toolcall, true)
    assert.strictEqual(g.capabilities.reasoning, false)
    const v = r['qwen3-vl-plus']
    assert.strictEqual(v.capabilities.attachment, true)
    assert.strictEqual(v.capabilities.input.image, true)
    assert.strictEqual(v.release_date, '')
    assert.strictEqual(calls[0].url, 'https://maas-api.antdigital.com/v1/models?limit=100')
    assert.strictEqual(calls[0].headers.get('authorization'), 'Bearer ' + KEY)
  })
})

test('AC-14 无 key 时不请求并保留原列表', async () => {
  const sentinel = { legacy: 'keep' }
  await withFetch([['/', () => J(200, { data: [] })]], async (calls) => {
    const a = await hooks.provider.models({ models: sentinel }, {})
    assert.strictEqual(a, sentinel)
    const b = await hooks.provider.models({ models: sentinel }, { auth: {} })
    assert.strictEqual(b, sentinel)
    assert.deepStrictEqual(await hooks.provider.models({}, {}), {})
    assert.strictEqual(calls.length, 0)
  })
})

test('AC-15 models 401/403 → reject 且 signIn expired', async () => {
  await withFetch([['/v1/models', () => J(401, { type: 'error', error: { message: 'Invalid API key' } })]], async () => {
    await assert.rejects(
      () => hooks.provider.models({}, { auth: { key: KEY } }),
      (e) => e && e.signIn === 'expired' && !String(e.message).includes(KEY),
    )
  })
  await withFetch([['/v1/models', () => J(403, F13)]], async () => {
    await assert.rejects(
      () => hooks.provider.models({}, { auth: { key: KEY } }),
      (e) => e && e.signIn === 'expired',
    )
  })
})

test('AC-16 models 非鉴权失败 → 原样返回', async () => {
  const sentinel = { legacy: 'keep' }
  const cases = [
    [['/v1/models', () => J(500, { error: 'x' })]],
    [['/v1/models', () => { throw new Error('net') }]],
    [['/v1/models', () => J(200, '<html>not json</html>')]],
    [['/v1/models', () => J(200, { data: { bad: true } })]],
  ]
  for (const routes of cases) {
    await withFetch(routes, async () => {
      const r = await hooks.provider.models({ models: sentinel }, { auth: { key: KEY } })
      assert.strictEqual(r, sentinel)
    })
  }
})

test('AC-17 分页 after_id / 去重 / 上限 10 页', async () => {
  let page = 0
  await withFetch([
    ['/v1/models', () => {
      page++
      return page === 1
        ? J(200, { data: [{ id: 'a', display_name: 'A' }], has_more: true, last_id: 'X' })
        : J(200, { data: [{ id: 'b' }, { id: 'a', display_name: 'A-dup' }], has_more: false })
    }],
  ], async (calls) => {
    const r = await hooks.provider.models({}, { auth: { key: KEY } })
    assert.deepStrictEqual(Object.keys(r).sort(), ['a', 'b'])
    assert.strictEqual(r.a.name, 'A')
    assert.ok(calls[0].url.endsWith('/v1/models?limit=100'))
    assert.ok(calls[1].url.includes('after_id=X'), '第二页应带 after_id=X: ' + calls[1].url)
    assert.ok(calls[1].url.includes('limit=100'))
  })
  let n = 0
  await withFetch([
    ['/v1/models', () => J(200, { data: [{ id: 'p' + (n++) }], has_more: true, last_id: 'L' })],
  ], async (calls) => {
    const r = await hooks.provider.models({}, { auth: { key: KEY } })
    assert.strictEqual(calls.length, 10, '最多 10 页')
    assert.strictEqual(Object.keys(r).length, 10)
    assert.ok(r['p9'])
  })
  await withFetch([
    ['/v1/models', () => J(200, { data: [{ id: 's1' }], has_more: true })],
  ], async (calls) => {
    const r = await hooks.provider.models({}, { auth: { key: KEY } })
    assert.strictEqual(calls.length, 1, 'has_more 无 last_id 应停止')
    assert.deepStrictEqual(Object.keys(r), ['s1'])
  })
})

test('AC-17b 非对话过滤表', () => {
  const yes = ['text-embedding-v4', 'qwen3-rerank', 'qwen3-tts-flash', 'qwen3-asr-flash', 'qwen-audio-3.1-tts-next', 'qwen-image-2.0', 'wan2.7-t2v', 'wan2.6-t2i', 'wan3.0-video', 'agentar_video_pro', 'happyhorse-1.1-r2v', 'lingdt-decision-1.1-4b']
  const no = ['deepseek-v4.1-flash-1214', 'glm-5.4', 'qwen3-vl-plus', 'kimi-k3', 'qwen3.5-27b', 'lingsante-medguard-4b']
  for (const id of yes) assert.strictEqual(_internal.isNonChatModel(id), true, id + ' 应排除')
  for (const id of no) assert.strictEqual(_internal.isNonChatModel(id), false, id + ' 应保留')
})

// ================= 用量（usage） =================

test('AC-18 usage 全量成功映射与请求断言', async () => {
  await withFetch([
    ['/credit/plan/overview', () => J(200, okOverview)],
    ['/credit/plan/packages', () => J(200, { success: true, data: [{ packageDisplayName: 'P1', remainingCredit: 500, totalCredit: 800, expireTime: '2026-12-31T00:00:00Z' }] })],
    ['/balance', () => J(200, { success: true, data: { balance: '12.50', currencyValue: '156' } })],
  ], async (calls) => {
    const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE, tenantId: 't-9', user: 'u***@example.com' } }))
    assert.strictEqual(r.signIn, 'kept')
    assert.strictEqual(r.error, undefined)
    assert.strictEqual(r.plan, 'Token Plan for Agent')
    assert.strictEqual(r.user, 'u***@example.com')
    assert.ok(Array.isArray(r.windows) && r.windows.length === 2)
    const c = r.windows[0]
    assert.strictEqual(c.name, 'Credits')
    assert.strictEqual(c.used, 12.5)
    assert.strictEqual(c.amount, 125)
    assert.strictEqual(c.limit, 1000)
    assert.strictEqual(c.unit, 'credits')
    assert.strictEqual(c.display, '875 / 1000 credits left')
    assert.strictEqual(c.runsOutAt, '2026-12-31T00:00:00.000Z')
    assert.strictEqual(c.runsOut, 500)
    for (const k of ['resetsAt', 'span', 'aside']) assert.ok(!(k in c), 'Credits 窗口不应含 ' + k)
    const b = r.windows[1]
    assert.strictEqual(b.name, 'Balance')
    assert.strictEqual(b.balance, 12.5)
    assert.strictEqual(b.balanceText, '¥12.50')
    assert.strictEqual(b.unit, 'CNY')
    assert.strictEqual(b.aside, true)
    assert.strictEqual(b.used, undefined)
    assert.strictEqual(b.limit, undefined)
    assert.strictEqual(b.amount, undefined)
    assert.strictEqual(r.until, c.runsOutAt)
    const urls = calls.map((x) => x.url)
    assert.ok(urls.includes('https://maas.antdigital.com/api/v1/tenants/t-9/credit/plan/overview'))
    assert.ok(urls.includes('https://maas.antdigital.com/api/v1/tenants/t-9/credit/plan/packages'))
    assert.ok(urls.includes('https://maas.antdigital.com/api/v1/tenants/t-9/balance'))
    for (const x of calls) {
      assert.strictEqual(x.headers.get('cookie'), COOKIE)
      assert.ok((x.headers.get('accept') || '').includes('application/json'))
      assert.ok((x.headers.get('referer') || '').startsWith('https://maas.antdigital.com'))
      assert.ok(/chrome/i.test(x.headers.get('user-agent') || ''))
      assert.ok(!x.url.includes('maas-api.antdigital.com'), 'usage 不得请求推理域名')
    }
  })
})

test('AC-19 tenantId 缺失时补取 userInfo', async () => {
  await withFetch([
    ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { profile: { tenantId: 't-nest' }, nickName: 'N' } })],
    ['/credit/plan/overview', () => J(200, okOverview)],
    ['/credit/plan/packages', () => J(200, { success: true, data: [] })],
    ['/balance', () => J(200, { success: true, data: { balance: '0.00', currencyValue: '156' } })],
  ], async (calls) => {
    const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE } }))
    assert.strictEqual(calls[0].url, 'https://maas.antdigital.com/onexapi/common/spi/userInfo')
    assert.ok(calls.some((x) => x.url.includes('tenants/t-nest/')))
    assert.strictEqual(r.windows[0].name, 'Credits')
  })
  await withFetch([
    ['/onexapi/common/spi/userInfo', () => J(403, F13)],
  ], async (calls) => {
    const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE } }))
    assert.strictEqual(r.signIn, 'expired')
    assert.deepStrictEqual(r.windows, [])
    assert.strictEqual(calls.length, 1)
  })
  await withFetch([
    ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { foo: 'bar' } })],
  ], async (calls) => {
    const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE } }))
    assert.strictEqual(r.signIn, 'kept')
    assert.deepStrictEqual(r.windows, [])
    assert.ok(r.error)
    assert.strictEqual(calls.length, 1, 'tenantId 解析失败后不得再发后续请求')
  })
})

test('AC-20 overview 过期 → expired 且脱敏', async () => {
  await withFetch([
    ['/credit/plan/overview', () => J(403, F13)],
  ], async (calls) => {
    const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE, tenantId: 't-SECRET9x' } }))
    assert.strictEqual(r.signIn, 'expired')
    assert.deepStrictEqual(r.windows, [])
    assert.ok(r.error)
    assert.match(r.error, /cookie/i)
    assert.match(r.error, /expired|失效|过期|sign/i)
    for (const secret of ['SECRET9x', 'TESTCOOKIE9f2e', 'TESTSESS77aa', KEY]) {
      assert.ok(!r.error.includes(secret), 'error 泄漏 ' + secret)
    }
    assert.strictEqual(calls.length, 1)
  })
})

test('AC-21 packages/balance 失败静默降级', async () => {
  const t0 = Date.now()
  await withFetch([
    ['/credit/plan/overview', () => J(200, { success: true, data: { totalCredit: 1000, totalRemainingCredit: 500, totalConsumedCredit: 500, nearestExpireDays: 12, activePackages: [{ packageDisplayName: 'P1', remainingCredit: 500, expireDays: 10 }] } })],
    ['/credit/plan/packages', () => J(500, { error: 'x' })],
    ['/balance', () => J(500, { error: 'x' })],
  ], async () => {
    const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE, tenantId: 't-9' } }))
    assert.strictEqual(r.signIn, 'kept')
    assert.ok(!r.error)
    assert.strictEqual(r.windows.length, 1)
    const c = r.windows[0]
    assert.strictEqual(c.runsOut, 500)
    const at = Date.parse(c.runsOutAt)
    assert.ok(Math.abs(at - (t0 + 10 * 86400000)) < 5000, 'runsOutAt 应为 now+10d')
    assert.strictEqual(r.until, c.runsOutAt)
    assert.ok(!r.windows[1], '不应有 Balance 窗口')
  })
})

const bu = (overview, packages = null, balance = null, user = '') =>
  _internal.buildUsage({ overview, packages, balance, user, now: NOW })

test('AC-22 shape 错误不产生 0 窗口', () => {
  for (const o of [{}, { success: true, data: null }, { success: true, data: { totalCredit: 1000 } }]) {
    const r = bu(o)
    assert.deepStrictEqual(r.windows, [])
    assert.ok(r.error)
    assert.strictEqual(r.signIn, 'kept')
  }
})

test('AC-23 数值解析与推导', () => {
  let r = bu({ success: true, data: { totalCredit: '1000', totalRemainingCredit: '875', totalConsumedCredit: '125' } })
  let c = r.windows[0]
  assert.strictEqual(c.used, 12.5)
  assert.strictEqual(c.amount, 125)
  assert.strictEqual(c.limit, 1000)
  r = bu({ success: true, data: { totalCredit: 100, totalRemainingCredit: 0, totalConsumedCredit: 150 } })
  c = r.windows[0]
  assert.strictEqual(c.used, 150)
  assert.ok(c.used > 100, 'used > 100 不封顶')
  assert.strictEqual(c.amount, 150)
  assert.strictEqual(c.limit, 100)
  r = bu({ success: true, data: { totalCredit: 0, totalRemainingCredit: 0, totalConsumedCredit: 0 } })
  c = r.windows[0]
  assert.strictEqual(c.used, undefined)
  assert.strictEqual(c.amount, undefined)
  assert.strictEqual(c.limit, undefined)
  assert.ok(typeof c.display === 'string' && c.display.length > 0)
  r = bu({ success: true, data: { totalCredit: 1000, totalRemainingCredit: 875 } })
  c = r.windows[0]
  assert.strictEqual(c.used, 12.5)
  assert.strictEqual(c.amount, 125)
  r = bu({ success: true, data: { totalRemainingCredit: 875, totalConsumedCredit: 125 } })
  c = r.windows[0]
  assert.strictEqual(c.limit, 1000)
  assert.strictEqual(c.used, 12.5)
  r = bu({ success: true, data: { totalRemainingCredit: 875 } })
  assert.deepStrictEqual(r.windows, [])
  assert.ok(r.error)
})

test('AC-24 到期优先级', () => {
  let r = bu(
    { success: true, data: { totalCredit: 1000, totalRemainingCredit: 500, totalConsumedCredit: 500, nearestExpireDays: 1, activePackages: [{ remainingCredit: 999, expireDays: 1 }] } },
    { success: true, data: [
      { remainingCredit: 0, expireTime: '2026-01-01T00:00:00Z' },
      { remainingCredit: 300, expireTime: '2026-12-20T00:00:00Z' },
      { remainingCredit: 100, expireTime: '2026-12-18T00:00:00Z' },
    ] })
  let c = r.windows[0]
  assert.strictEqual(c.runsOutAt, '2026-12-18T00:00:00.000Z')
  assert.strictEqual(c.runsOut, 100)
  assert.strictEqual(r.until, c.runsOutAt)
  r = bu({ success: true, data: { totalCredit: 1000, totalRemainingCredit: 500, totalConsumedCredit: 500, nearestExpireDays: 1, activePackages: [{ remainingCredit: 50, expireDays: 3 }, { remainingCredit: 200, expireDays: 9 }] } })
  c = r.windows[0]
  assert.strictEqual(Date.parse(c.runsOutAt), NOW + 3 * 86400000)
  assert.strictEqual(c.runsOut, 50)
  r = bu({ success: true, data: { totalCredit: 1000, totalRemainingCredit: 500, totalConsumedCredit: 500, nearestExpireDays: 5, activePackages: [{ remainingCredit: 0, expireDays: 2 }] } })
  c = r.windows[0]
  assert.strictEqual(Date.parse(c.runsOutAt), NOW + 5 * 86400000)
  assert.strictEqual(c.runsOut, undefined)
  r = bu({ success: true, data: { totalCredit: 1000, totalRemainingCredit: 500, totalConsumedCredit: 500 } })
  c = r.windows[0]
  assert.strictEqual(c.runsOutAt, undefined)
  assert.strictEqual(r.until, undefined)
  r = bu(
    { success: true, data: { totalCredit: 1000, totalRemainingCredit: 500, totalConsumedCredit: 500 } },
    { success: true, data: [{ remainingCredit: 5, expireTime: 'not-a-date' }, { remainingCredit: 6, expireTime: '2026-12-22T00:00:00Z' }] })
  c = r.windows[0]
  assert.strictEqual(c.runsOutAt, '2026-12-22T00:00:00.000Z')
  assert.strictEqual(c.runsOut, 6)
})

test('AC-25 formatMoney', () => {
  assert.deepStrictEqual(_internal.formatMoney('0.00', '156'), { balance: 0, text: '¥0.00', unit: 'CNY' })
  assert.deepStrictEqual(_internal.formatMoney('12.5', '840'), { balance: 12.5, text: '$12.50', unit: 'USD' })
  const unknown = _internal.formatMoney('12.5', '999')
  assert.strictEqual(unknown.text, '12.50 999')
  assert.strictEqual(unknown.unit, '999')
  assert.deepStrictEqual(_internal.formatMoney('12.5', ''), { balance: 12.5, text: '¥12.50', unit: 'CNY' })
  for (const b of ['abc', '', null, undefined]) assert.strictEqual(_internal.formatMoney(b, '156'), null)
  assert.deepStrictEqual(_internal.formatMoney(12.5, '840'), { balance: 12.5, text: '$12.50', unit: 'USD' })
})

test('AC-26 plan 字段', () => {
  let r = bu({ success: true, data: { totalCredit: 10, totalRemainingCredit: 5, totalConsumedCredit: 5, activePackages: [{ packageDisplayName: 'Custom Plan X' }] } })
  assert.strictEqual(r.plan, 'Custom Plan X')
  r = bu({ success: true, data: { totalCredit: 10, totalRemainingCredit: 5, totalConsumedCredit: 5 } })
  assert.strictEqual(r.plan, 'Token Plan for Agent')
})

test('AC-27 maskedUserLabel', () => {
  const m = _internal.maskedUserLabel
  assert.strictEqual(m({ nickName: 'Ada Lovelace' }), 'Ada Lovelace')
  assert.strictEqual(m({ email: 'alice@example.com' }), 'a***@example.com')
  assert.strictEqual(m({ mobile: '+86 138-0013-8000' }), '138****8000')
  assert.strictEqual(m({ name: '  Bob  ' }), 'Bob')
  assert.strictEqual(m({}), '')
  assert.strictEqual(m({ userId: 'U999', tenantId: 'T888' }), '')
  assert.strictEqual(m({ name: 'X'.repeat(50) }).length, 40)
  assert.strictEqual(m({ nickName: 'Nick', email: 'a@b.c' }), 'Nick')
  assert.strictEqual(m({ data: { userName: 'deep' } }), 'deep')
})

test('AC-28 scrub', () => {
  const s = _internal.scrub
  assert.strictEqual(s('error contains KEYVALUE123 and more', ['KEYVALUE123']), 'error contains [redacted] and more')
  assert.strictEqual(s('see authorization=hmac%20SECRET9f here', []), 'see authorization=[redacted] here')
  assert.strictEqual(s('ALIPAYJSESSIONID=ABC123; path=/', []), 'ALIPAYJSESSIONID=[redacted]; path=/')
  assert.strictEqual(s('plain text', []), 'plain text')
  assert.strictEqual(s('k1=SECRETAAA k2=SECRETBB', ['SECRETAAA', 'SECRETBB']), 'k1=[redacted] k2=[redacted]')
  assert.strictEqual(s('session = abc123 end', []), 'session = [redacted] end')
})

// ================= §9.2 _internal 契约 =================

test('§9.2 _internal 契约完整性', () => {
  const names = ['ID', 'DISPLAY_NAME', 'NPM', 'CHAT_BASE', 'CONSOLE_BASE', 'MODELS_URL', 'DEFAULT_CONTEXT', 'DEFAULT_OUTPUT', 'normalizeApiKey', 'normalizeCookie', 'scrub', 'isExpired', 'findTenantId', 'maskedUserLabel', 'formatMoney', 'isNonChatModel', 'isVisionModel', 'modelFromRow', 'modelsFromList', 'buildUsage']
  for (const k of names) assert.ok(k in _internal, '_internal 缺少 ' + k)
  assert.strictEqual(_internal.DISPLAY_NAME, 'Maas AntDigital')
  assert.strictEqual(_internal.NPM, '@ai-sdk/openai-compatible')
  assert.strictEqual(_internal.CHAT_BASE, 'https://maas-api.antdigital.com/v1')
  assert.strictEqual(_internal.CONSOLE_BASE, 'https://maas.antdigital.com')
  assert.strictEqual(_internal.MODELS_URL, 'https://maas-api.antdigital.com/v1/models?limit=100')
  assert.strictEqual(_internal.DEFAULT_CONTEXT, 128000)
  assert.strictEqual(_internal.DEFAULT_OUTPUT, 32000)
})

test('§9.2 modelsFromList / modelFromRow 契约', () => {
  const r = _internal.modelsFromList({ data: [{ id: 'a', display_name: 'A' }, { id: 'b' }, { id: 'text-embedding-v4' }] })
  assert.deepStrictEqual(Object.keys(r).sort(), ['a', 'b'])
  assert.strictEqual(r.a.name, 'A')
  assert.strictEqual(r.b.name, 'b')
  assert.deepStrictEqual(r.b.limit, { context: 128000, output: 32000 })
  assert.deepStrictEqual(_internal.modelsFromList({}), {})
  assert.deepStrictEqual(_internal.modelsFromList(null), {})
  const row = _internal.modelFromRow({ id: 'x' })
  assert.strictEqual(row.name, 'x')
  assert.strictEqual(row.release_date, '')
  assert.deepStrictEqual(row.limit, { context: 128000, output: 32000 })
})

// ================= 静态与交付物 =================

test('AC-29 源码卫生', () => {
  for (const f of ['index.mjs', 'opencode.mjs']) {
    const src = readFileSync(join(ROOT, f), 'utf8')
    assert.ok(!/console\./.test(src), f + ' 含 console.*')
    assert.ok(!/process\.env/.test(src), f + ' 含 process.env')
    assert.ok(!/[A-Za-z]:\\/.test(src), f + ' 含本机盘符路径')
    assert.ok(!/\/Users\/|\/home\//.test(src), f + ' 含本机用户路径')
    assert.ok(!/insecureTLS|rejectUnauthorized\s*:\s*false/.test(src), f + ' 含 TLS 旁路')
    assert.ok(!/1[3-9]\d{9}/.test(src), f + ' 疑似真实手机号')
    const urls = src.match(/https?:\/\/[^\s'"`\\)]+/g) || []
    for (const u of urls) {
      assert.ok(u.startsWith('https://maas.antdigital.com') || u.startsWith('https://maas-api.antdigital.com'), f + ' 出现非白名单 URL: ' + u)
    }
  }
})

test('AC-30 交付物元数据（package.json / LICENSE / README）', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.strictEqual(pkg.name, 'maas-antdigital')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.strictEqual(pkg.type, 'module')
  assert.strictEqual(pkg.main, './opencode.mjs')
  for (const f of ['index.mjs', 'opencode.mjs', 'README.md', 'LICENSE']) assert.ok(pkg.files.includes(f), 'files 缺 ' + f)
  for (const k of ['opencode', 'opencode-plugin', 'magpie', 'magpie-plugin', 'antdigital', 'maas']) assert.ok(pkg.keywords.includes(k), 'keywords 缺 ' + k)
  assert.strictEqual(pkg.license, 'MIT')
  assert.strictEqual(pkg.author, 'SnarkyGhost')
  assert.ok(Array.isArray(pkg.contributors) && pkg.contributors.some((c) => /xiyingruyi/.test(c)), 'contributors 应保留修补者 xiyingruyi 署名')
  assert.ok(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, '不得有运行时依赖')
  assert.ok(!pkg.devDependencies || Object.keys(pkg.devDependencies).length === 0, '不得有构建依赖')
  assert.strictEqual(pkg.magpie && pkg.magpie.name, 'Maas AntDigital')
  const lic = readFileSync(join(ROOT, 'LICENSE'), 'utf8')
  assert.ok(/MIT License/.test(lic), 'LICENSE 应为标准 MIT')
  assert.ok(/Permission is hereby granted, free of charge/.test(lic))
  assert.ok(/Copyright \(c\) 2026 SnarkyGhost/.test(lic), 'LICENSE 应保留原作者 SnarkyGhost 版权行')
  assert.ok(/Copyright \(c\) 2026 xiyingruyi/.test(lic), 'LICENSE 应包含派生作者版权行')
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
  assert.ok(readme.includes('magpie plugin add maas-antdigital'), 'README 应保留 npm 安装方式')
  assert.ok(readme.includes('github:SnarkyGhost/maas-antdigital'), 'README 安装命令应指向本仓库')
  assert.ok(readme.includes('xiyingruyi/magpie-maas-antdigital'), 'README 应注明修补贡献者')
  for (const s of ['maas.antdigital.com', 'Cookie', 'plugin-auth.json', 'maas-api-antdigital', 'maas-antdigital']) assert.ok(readme.includes(s), 'README 缺 ' + s)
  assert.ok(!/hmac%20[A-Za-z0-9%]{20,}/.test(readme), 'README 疑似携带真实 cookie')
  assert.ok(!/1[3-9]\d{9}/.test(readme), 'README 疑似真实手机号')
  assert.ok(!/[A-Za-z]:\\/.test(readme), 'README 含本机盘符路径')
})

test('AC-31 语法检查', () => {
  assert.doesNotThrow(() => execSync('node --check index.mjs', { cwd: ROOT, stdio: 'pipe' }))
  assert.doesNotThrow(() => execSync('node --check opencode.mjs', { cwd: ROOT, stdio: 'pipe' }))
  assert.doesNotThrow(() => execSync('node --check browser-login.mjs', { cwd: ROOT, stdio: 'pipe' }))
  assert.doesNotThrow(() => execSync('node --check icon.mjs', { cwd: ROOT, stdio: 'pipe' }))
})

test('AC-33 默认浏览器登录方式与蚂蚁集团官方图标', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.ok(pkg.files.includes('browser-login.mjs'), 'files 缺 browser-login.mjs')
  assert.ok(pkg.files.includes('icon.mjs'), 'files 缺 icon.mjs')
  assert.ok(typeof pkg.magpie.icon === 'string' && pkg.magpie.icon.startsWith('data:image/svg+xml;base64,'))
  assert.strictEqual(hooks.auth.icon, pkg.magpie.icon, 'auth.icon 应与 package.json magpie.icon 同源')
  assert.strictEqual(hooks.auth.keysUrl, 'https://maas.antdigital.com/console/apiKey')
  const browser = hooks.auth.methods.find((m) => m.type === 'oauth')
  assert.ok(browser, '应提供 oauth 浏览器登录方式')
  assert.strictEqual(browser.id, 'browser')
  const flow = browser.authorize({ apiKey: 'K' })
  assert.ok(flow && typeof flow === 'object')
  // 环境冒烟：真实 OS 探测结果因机器而异；三分支确定性行为由 test/browser-login.test.mjs 的 AC-33g/AC-33d2 覆盖。
  assert.ok(flow.method === 'auto' || flow.method === 'code')
  if (flow.method === 'auto') {
    assert.strictEqual(flow.url, '')
    assert.strictEqual(flow.opened, true)
  } else {
    assert.strictEqual(flow.url, 'https://maas.antdigital.com/console/apiKey')
  }
  assert.strictEqual(typeof flow.callback, 'function')
  assert.ok(typeof flow.instructions === 'string' && flow.instructions.includes('maas.antdigital.com'))
  const missing = browser.authorize({})
  assert.strictEqual(missing.type, 'failed')
  assert.ok(typeof missing.error === 'string' && missing.error.length > 0)
})
