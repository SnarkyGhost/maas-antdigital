// 实现级 TDD 测试（DS 自写自维护）：纯函数 + 登录/loader
// 数据全为合成占位值，无真实凭据。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { AntdigitalAuthPlugin, _internal } from '../index.mjs'
import { J, withFetch } from './helpers.mjs'

const hooks = await AntdigitalAuthPlugin({})
const KEY = 'SYNTHETIC_API_KEY_A1'
const COOKIE = 'authorization=hmac%20SYNTHCOOKIE1234; ALIPAYJSESSIONID=SYNTHSESS99'

const F13 = {
  success: false,
  errorMsg: 'Forbidden',
  errorCode: 10002,
  errorDetail: '[AntCloudIamClientImpl] verifyUserSession failed, request=',
  data: null,
}

// ================= 纯函数 =================

test('AC-12b: normalizeApiKey / normalizeCookie', () => {
  assert.strictEqual(_internal.normalizeApiKey('  k  '), 'k')
  assert.strictEqual(_internal.normalizeApiKey(null), '')
  assert.strictEqual(_internal.normalizeApiKey(undefined), '')
  assert.strictEqual(_internal.normalizeApiKey('   '), '')
  assert.strictEqual(_internal.normalizeCookie(' Cookie: a=1\r\nb=2 '), 'a=1 b=2')
  assert.strictEqual(_internal.normalizeCookie('cookie:a=1; b=2'), 'a=1; b=2')
  assert.strictEqual(_internal.normalizeCookie('a=1;b=2'), 'a=1;b=2')
  assert.strictEqual(_internal.normalizeCookie(null), '')
  assert.strictEqual(_internal.normalizeCookie('   '), '')
})

test('AC-28: scrub 精确密钥与模式脱敏', () => {
  const s = _internal.scrub
  assert.strictEqual(s('error contains KEYVALUE123 and more', ['KEYVALUE123']), 'error contains [redacted] and more')
  assert.strictEqual(s('see authorization=hmac%20SECRET9f here', []), 'see authorization=[redacted] here')
  assert.strictEqual(s('ALIPAYJSESSIONID=ABC123; path=/', []), 'ALIPAYJSESSIONID=[redacted]; path=/')
  assert.strictEqual(s('plain text', []), 'plain text')
  assert.strictEqual(s('k1=SECRETAAA k2=SECRETBB', ['SECRETAAA', 'SECRETBB']), 'k1=[redacted] k2=[redacted]')
  assert.strictEqual(s('session = abc123 end', []), 'session = [redacted] end')
  // 短于 4 的 secret 不替换（AC-28：仅 ≥4 字符）
  assert.strictEqual(s('ab cd', ['ab']), 'ab cd')
  assert.strictEqual(s('abc abc', ['abc']), 'abc abc')
  // 多个 secret 重叠时先替换更长的
  assert.strictEqual(s('abcdef abcd', ['abcd', 'abcdef']), '[redacted] [redacted]')
  // 相同 secret 多次出现全部替换
  assert.strictEqual(s('X1 X1', ['X1']), 'X1 X1')
  assert.strictEqual(s('SECR SECR', ['SECR']), '[redacted] [redacted]')
  assert.strictEqual(s(null, []), '')
})

test('AC-09/20 判定: isExpired 覆盖 401/403 与 F13 包络变体', () => {
  const e = _internal.isExpired
  assert.strictEqual(e(401, {}), true)
  assert.strictEqual(e(403, {}), true)
  assert.strictEqual(e(200, F13), true)
  assert.strictEqual(e(500, F13), true)
  assert.strictEqual(e(200, { success: false, errorCode: 10002 }), true)
  assert.strictEqual(e(200, { success: false, errorCode: '10002' }), true)
  assert.strictEqual(e(200, { success: false, errorMsg: 'Forbidden' }), true)
  assert.strictEqual(e(200, { success: false, errorDetail: 'x verifyUserSession failed y' }), true)
  assert.strictEqual(e(200, { success: true, data: {} }), false)
  assert.strictEqual(e(200, null), false)
  assert.strictEqual(e(200, { success: false, errorMsg: 'other' }), false)
  assert.strictEqual(e(200, { errorCode: 10002, success: true }), false)
})

test('findTenantId 递归查找（大小写不敏感、string/number、深度上限）', () => {
  const f = _internal.findTenantId
  assert.strictEqual(f({ tenantId: 't-1' }), 't-1')
  assert.strictEqual(f({ data: { tenantId: 't-2' } }), 't-2')
  assert.strictEqual(f({ data: { profile: { tenantId: 't-nest' }, nickName: 'N' } }), 't-nest')
  assert.strictEqual(f({ data: { TENANTID: 't-x' } }), 't-x')
  assert.strictEqual(f({ data: { tenantId: 42 } }), '42')
  assert.strictEqual(f({ data: { tenantId: '  ' } }), '')
  assert.strictEqual(f({ data: { foo: 'bar' } }), '')
  assert.strictEqual(f({}), '')
  assert.strictEqual(f(null), '')
  let deep = { tenantId: 'too-deep' }
  for (let i = 0; i < 10; i++) deep = { data: deep }
  assert.strictEqual(f(deep), '')
  // 数组内也能找到
  assert.strictEqual(f({ data: { items: [{ x: 1 }, { tenantId: 't-arr' }] } }), 't-arr')
})

test('AC-27: maskedUserLabel 优先级、掩码与截断', () => {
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
  // 优先级：displayName > name > userName > email > mobile
  assert.strictEqual(m({ displayName: 'D', name: 'N' }), 'D')
  assert.strictEqual(m({ nickname: 'nick', displayName: 'D' }), 'nick')
  assert.strictEqual(m({ name: 'N', email: 'a@b.c' }), 'N')
  assert.strictEqual(m({ userName: 'U', email: 'a@b.c' }), 'U')
  assert.strictEqual(m({ email: 'a@b.c', mobile: '13900001111' }), 'a***@b.c')
  // 空/非字符串跳过
  assert.strictEqual(m({ nickName: '   ', name: 'N' }), 'N')
  assert.strictEqual(m({ nickName: 123, name: 'N' }), 'N')
  // 绝不输出 id 类字段
  assert.strictEqual(m({ id: 'id-1', userId: 'U1', uid: 'U2', accountId: 'A1', tenantId: 'T1' }), '')
})

// ================= authorize / loader =================

test('AC-06: authorize 成功路径与请求断言（首请求精确 URL、不带 cookie）', async () => {
  await withFetch(
    [
      ['/v1/models', () => J(200, { data: [{ id: 'm1' }] })],
      ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: 't-1', nickName: 'Ada' } })],
    ],
    async (calls) => {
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
      assert.ok(!calls[0].url.includes('maas.antdigital.com/api'), 'API Key 校验不得打控制台')
      assert.strictEqual(calls[1].url, 'https://maas.antdigital.com/onexapi/common/spi/userInfo')
      assert.strictEqual(calls[1].headers.get('cookie'), 'C=1')
      assert.ok((calls[1].headers.get('referer') || '').startsWith('https://maas.antdigital.com'))
      assert.ok(/chrome/i.test(calls[1].headers.get('user-agent') || ''))
    },
  )
})

test('AC-06b: authorize 对输入做规范化', async () => {
  await withFetch(
    [
      ['/v1/models', () => J(200, { data: [] })],
      ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: 't-1' } })],
    ],
    async () => {
      const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: '  K  ', cookie: ' Cookie: a=1\r\nb=2 ' })
      assert.strictEqual(r.type, 'success')
      assert.strictEqual(r.key, 'K')
      assert.strictEqual(r.metadata.cookie, 'a=1 b=2')
    },
  )
})

test('AC-07: 缺凭据直接失败且零请求', async () => {
  await withFetch([['/', () => J(200, {})]], async (calls) => {
    const a = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ cookie: 'C=1' })
    assert.strictEqual(a.type, 'failed')
    assert.match(a.error, /api key/i)
    const b = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: 'K' })
    assert.strictEqual(b.type, 'failed')
    assert.match(b.error, /cookie/i)
    const c = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: '   ', cookie: '  ' })
    assert.strictEqual(c.type, 'failed')
    assert.match(c.error, /api key/i)
    assert.strictEqual(calls.length, 0)
  })
})

test('AC-08: API Key 被拒（401）→ failed 且不回显凭据', async () => {
  await withFetch(
    [
      ['/v1/models', () => J(401, { type: 'error', error: { type: 'authentication_error', message: 'Invalid API key' } })],
      ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: 't-1' } })],
    ],
    async (calls) => {
      const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
      assert.strictEqual(r.type, 'failed')
      assert.match(r.error, /api key/i)
      assert.ok(!r.error.includes(KEY), '错误不得回显 apiKey')
      assert.ok(!r.error.includes('SYNTHCOOKIE1234') && !r.error.includes('SYNTHSESS99'), '错误不得回显 cookie')
      assert.strictEqual(calls.length, 1, 'API Key 被拒后不应继续校验 Cookie')
    },
  )
})

test('AC-08b: API Key 被拒（403）同样失败', async () => {
  await withFetch([['/v1/models', () => J(403, { error: 'nope' })]], async () => {
    const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
    assert.strictEqual(r.type, 'failed')
    assert.match(r.error, /api key/i)
  })
})

test('AC-09: Cookie 失效（403 F13 包络）→ failed 含过期语义且不回显', async () => {
  await withFetch(
    [
      ['/v1/models', () => J(200, { data: [{ id: 'm1' }] })],
      ['/onexapi/common/spi/userInfo', () => J(403, F13)],
    ],
    async () => {
      const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
      assert.strictEqual(r.type, 'failed')
      assert.match(r.error, /cookie/i)
      assert.match(r.error, /expired|失效|过期|sign/i)
      assert.ok(!r.error.includes(KEY))
      assert.ok(!r.error.includes('SYNTHCOOKIE1234') && !r.error.includes('SYNTHSESS99'))
      assert.ok(!r.error.includes(COOKIE))
    },
  )
})

test('AC-10: models 非鉴权失败被容忍；userInfo 失败则整体失败', async () => {
  await withFetch(
    [
      ['/v1/models', () => J(500, { error: 'boom' })],
      ['/onexapi/common/spi/userInfo', () => { throw new Error('network down') }],
    ],
    async () => {
      const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
      assert.strictEqual(r.type, 'failed')
    },
  )
  await withFetch(
    [
      ['/v1/models', () => { throw new Error('network down') }],
      ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: 't-1', nickName: 'Ada' } })],
    ],
    async () => {
      const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
      assert.strictEqual(r.type, 'success')
      assert.strictEqual(r.metadata.tenantId, 't-1')
    },
  )
  await withFetch(
    [
      ['/v1/models', () => J(200, { data: [] })],
      ['/onexapi/common/spi/userInfo', () => J(500, { error: 'oops' })],
    ],
    async () => {
      const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
      assert.strictEqual(r.type, 'failed')
      assert.match(r.error, /cookie/i)
    },
  )
})

test('AC-10b: userInfo 成功但无 tenantId → failed', async () => {
  await withFetch(
    [
      ['/v1/models', () => J(200, { data: [] })],
      ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { foo: 'bar' } })],
    ],
    async () => {
      const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
      assert.strictEqual(r.type, 'failed')
      assert.match(r.error, /tenant/i)
    },
  )
})

test('AC-11: 账号身份优先稳定脱敏标识，metadata.email 仅在 email 字段存在时写入', async () => {
  // 仅昵称：accountId 退回昵称，不伪造 metadata.email
  await withFetch(
    [
      ['/v1/models', () => J(200, { data: [{ id: 'm1' }] })],
      ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: 't-1', nickName: 'Ada' } })],
    ],
    async () => {
      const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
      assert.strictEqual(r.accountId, 'Ada')
      assert.strictEqual(r.uid, 't-1')
      assert.ok(!('email' in r.metadata), '昵称不是邮箱，metadata.email 应缺省')
      assert.strictEqual(r.metadata.user, 'Ada')
      assert.deepStrictEqual(Object.keys(r.metadata).sort(), ['cookie', 'tenantId', 'user'])
    },
  )
  // 仅有 tenantId：沿用 AntDigital-尾6位兜底，不伪造 metadata.email
  await withFetch(
    [
      ['/v1/models', () => J(200, { data: [{ id: 'm1' }] })],
      ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: '2026000012345678' } })],
    ],
    async () => {
      const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
      assert.strictEqual(r.accountId, 'AntDigital-345678')
      assert.strictEqual(r.uid, '2026000012345678')
      assert.ok(!('email' in r.metadata), 'tenant 兜底不是邮箱，metadata.email 应缺省')
      assert.deepStrictEqual(Object.keys(r.metadata).sort(), ['cookie', 'tenantId'])
    },
  )
  // 稳定字段优先于昵称：alipayLogonId 作为脱敏 accountId，但不是 email 字段，不写 metadata.email
  await withFetch(
    [
      ['/v1/models', () => J(200, { data: [{ id: 'm1' }] })],
      ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: 't-3', nickName: 'Ada', alipayLogonId: 'alice@example.com' } })],
    ],
    async () => {
      const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
      assert.strictEqual(r.accountId, 'a***@example.com')
      assert.ok(!('email' in r.metadata), 'alipayLogonId 不是 email 字段，metadata.email 应缺省')
      assert.strictEqual(r.metadata.user, 'Ada')
    },
  )
  // 邮箱优先于昵称/登录名/手机；metadata.email 与 accountId 同值，metadata.user 保留展示昵称
  await withFetch(
    [
      ['/v1/models', () => J(200, { data: [{ id: 'm1' }] })],
      [
        '/onexapi/common/spi/userInfo',
        () =>
          J(200, {
            success: true,
            data: {
              tenantId: 't-4',
              nickName: 'Ada',
              alipayLogonId: 'bob@example.com',
              email: 'alice@example.com',
              mobile: '13800138000',
            },
          }),
      ],
    ],
    async () => {
      const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
      assert.strictEqual(r.accountId, 'a***@example.com')
      assert.strictEqual(r.uid, 't-4')
      assert.strictEqual(r.metadata.email, 'a***@example.com')
      assert.strictEqual(r.metadata.user, 'Ada')
      assert.deepStrictEqual(Object.keys(r.metadata).sort(), ['cookie', 'email', 'tenantId', 'user'])
    },
  )
  // 无邮箱时手机优先于昵称，且不写 metadata.email
  await withFetch(
    [
      ['/v1/models', () => J(200, { data: [{ id: 'm1' }] })],
      ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { tenantId: 't-5', nickName: 'Ada', mobile: '13800138000' } })],
    ],
    async () => {
      const r = await hooks.auth.methods.find((m) => m.type === 'api').authorize({ apiKey: KEY, cookie: COOKIE })
      assert.strictEqual(r.accountId, '138****8000')
      assert.ok(!('email' in r.metadata), '手机不是邮箱，metadata.email 应缺省')
      assert.strictEqual(r.metadata.user, 'Ada')
    },
  )
})

test('AC-12: loader 只回 API Key 不含 cookie', async () => {
  const r = await hooks.auth.loader(async () => ({ type: 'api', key: 'K', metadata: { cookie: 'C=1' } }))
  assert.deepStrictEqual(r, { baseURL: 'https://maas-api.antdigital.com/v1', apiKey: 'K' })
  assert.ok(!('cookie' in r))
  assert.deepStrictEqual(await hooks.auth.loader(async () => null), {})
  assert.deepStrictEqual(await hooks.auth.loader(async () => ({})), {})
  assert.deepStrictEqual(
    await hooks.auth.loader(async () => {
      throw new Error('x')
    }),
    {},
  )
})
