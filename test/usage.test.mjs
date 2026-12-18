// 实现级 TDD 测试（DS 自写自维护）：buildUsage 纯函数 + usage 钩子
// 数据全为合成占位值，无真实凭据。

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { AntdigitalAuthPlugin, _internal } from '../index.mjs'
import { J, F13, withFetch, okOverview } from './helpers.mjs'

const hooks = await AntdigitalAuthPlugin({})
const KEY = 'SYNTHETIC_API_KEY_A1'
const COOKIE = 'authorization=hmac%20SYNTHCOOKIE1234; ALIPAYJSESSIONID=SYNTHSESS99'
const NOW = Date.parse('2026-12-19T00:00:00Z')

const bu = (overview, packages = null, balance = null, user = '') =>
  _internal.buildUsage({ overview, packages, balance, user, now: NOW })

// ================= buildUsage 纯函数 =================

test('AC-22: shape 错误不产生 0 窗口', () => {
  const cases = [
    {},
    { success: true, data: null },
    { success: true, data: { totalCredit: 1000 } },
    null,
    { success: true, data: [] },
    { success: true, data: 'nope' },
  ]
  for (const o of cases) {
    const r = bu(o)
    assert.deepStrictEqual(r.windows, [])
    assert.ok(typeof r.error === 'string' && r.error.length > 0 && r.error.length <= 300)
    assert.strictEqual(r.signIn, 'kept')
  }
})

test('AC-23: 数值解析（字符串数字）与缺失推导', () => {
  let r = bu({ success: true, data: { totalCredit: '1000', totalRemainingCredit: '875', totalConsumedCredit: '125' } })
  let c = r.windows[0]
  assert.strictEqual(c.used, 12.5)
  assert.strictEqual(c.amount, 125)
  assert.strictEqual(c.limit, 1000)
  assert.strictEqual(c.unit, 'credits')
  assert.strictEqual(c.display, '875 / 1000 credits left')

  r = bu({ success: true, data: { totalCredit: 100, totalRemainingCredit: 0, totalConsumedCredit: 150 } })
  c = r.windows[0]
  assert.strictEqual(c.used, 150)
  assert.ok(c.used > 100, 'used 不封顶 100')
  assert.strictEqual(c.amount, 150)
  assert.strictEqual(c.limit, 100)
  assert.strictEqual(c.display, '0 / 100 credits left')

  r = bu({ success: true, data: { totalCredit: 0, totalRemainingCredit: 0, totalConsumedCredit: 0 } })
  c = r.windows[0]
  assert.strictEqual(c.name, 'Credits')
  assert.strictEqual(c.used, undefined)
  assert.strictEqual(c.amount, undefined)
  assert.strictEqual(c.limit, undefined)
  assert.strictEqual(c.unit, undefined)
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

  // 带空白的数字字符串同样解析
  r = bu({ success: true, data: { totalCredit: ' 1000 ', totalRemainingCredit: ' 875', totalConsumedCredit: '125 ' } })
  assert.strictEqual(r.windows[0].limit, 1000)
  // 非数字字符串按未知处理（不得当 0）：total 未知时可由 consumed+remaining 推导
  r = bu({ success: true, data: { totalCredit: 'abc', totalRemainingCredit: 875, totalConsumedCredit: 125 } })
  assert.strictEqual(r.windows[0].limit, 1000)
  assert.strictEqual(r.windows[0].used, 12.5)
  // 全为非法字符串 → shape 错误（绝不产生 0 窗口）
  r = bu({ success: true, data: { totalCredit: 'abc', totalRemainingCredit: 'def', totalConsumedCredit: 'ghi' } })
  assert.deepStrictEqual(r.windows, [])
  assert.ok(r.error)
})

test('AC-23b: used 精度与 display 去尾零（S3）', () => {
  let r = bu({ success: true, data: { totalCredit: 77777, totalRemainingCredit: 76543, totalConsumedCredit: 1234 } })
  let c = r.windows[0]
  assert.strictEqual(c.used, 1.6)
  assert.strictEqual(c.display, '76543 / 77777 credits left')
  r = bu({ success: true, data: { totalCredit: 100, totalRemainingCredit: 12.5, totalConsumedCredit: 87.5 } })
  c = r.windows[0]
  assert.strictEqual(c.display, '12.5 / 100 credits left')
  assert.strictEqual(c.used, 87.5)
  r = bu({ success: true, data: { totalCredit: 3, totalRemainingCredit: 1.333333, totalConsumedCredit: 1.666667 } })
  c = r.windows[0]
  assert.strictEqual(c.display, '1.33 / 3 credits left')
  assert.strictEqual(c.used, 55.6)
})

test('AC-24: 到期优先级（packages.expireTime > activePackages.expireDays > nearestExpireDays）', () => {
  let r = bu(
    {
      success: true,
      data: {
        totalCredit: 1000,
        totalRemainingCredit: 500,
        totalConsumedCredit: 500,
        nearestExpireDays: 1,
        activePackages: [{ remainingCredit: 999, expireDays: 1 }],
      },
    },
    {
      success: true,
      data: [
        { remainingCredit: 0, expireTime: '2026-01-01T00:00:00Z' },
        { remainingCredit: 300, expireTime: '2026-12-20T00:00:00Z' },
        { remainingCredit: 100, expireTime: '2026-12-18T00:00:00Z' },
      ],
    },
  )
  let c = r.windows[0]
  assert.strictEqual(c.runsOutAt, '2026-12-18T00:00:00.000Z')
  assert.strictEqual(c.runsOut, 100)
  assert.strictEqual(r.until, c.runsOutAt)

  r = bu({
    success: true,
    data: {
      totalCredit: 1000,
      totalRemainingCredit: 500,
      totalConsumedCredit: 500,
      nearestExpireDays: 1,
      activePackages: [
        { remainingCredit: 50, expireDays: 3 },
        { remainingCredit: 200, expireDays: 9 },
      ],
    },
  })
  c = r.windows[0]
  assert.strictEqual(Date.parse(c.runsOutAt), NOW + 3 * 86400000)
  assert.strictEqual(c.runsOut, 50)

  r = bu({
    success: true,
    data: {
      totalCredit: 1000,
      totalRemainingCredit: 500,
      totalConsumedCredit: 500,
      nearestExpireDays: 5,
      activePackages: [{ remainingCredit: 0, expireDays: 2 }],
    },
  })
  c = r.windows[0]
  assert.strictEqual(Date.parse(c.runsOutAt), NOW + 5 * 86400000)
  assert.strictEqual(c.runsOut, undefined)

  r = bu({ success: true, data: { totalCredit: 1000, totalRemainingCredit: 500, totalConsumedCredit: 500 } })
  c = r.windows[0]
  assert.strictEqual(c.runsOutAt, undefined)
  assert.strictEqual(r.until, undefined)

  r = bu(
    { success: true, data: { totalCredit: 1000, totalRemainingCredit: 500, totalConsumedCredit: 500 } },
    {
      success: true,
      data: [
        { remainingCredit: 5, expireTime: 'not-a-date' },
        { remainingCredit: 6, expireTime: '2026-12-22T00:00:00Z' },
      ],
    },
  )
  c = r.windows[0]
  assert.strictEqual(c.runsOutAt, '2026-12-22T00:00:00.000Z')
  assert.strictEqual(c.runsOut, 6)
})

test('AC-24b: packages 嵌套数组（list/records/packages）与时间戳格式、非法值忽略', () => {
  const ov = { success: true, data: { totalCredit: 10, totalRemainingCredit: 5, totalConsumedCredit: 5 } }
  // data.list 内数组
  let r = bu(ov, { success: true, data: { list: [{ remainingCredit: 7, expireTime: '2026-11-01T00:00:00Z' }] } })
  assert.strictEqual(r.windows[0].runsOutAt, '2026-11-01T00:00:00.000Z')
  assert.strictEqual(r.windows[0].runsOut, 7)
  // data.packages 内数组
  r = bu(ov, { success: true, data: { packages: [{ remainingCredit: 3, expireTime: '2026-11-02T00:00:00Z' }] } })
  assert.strictEqual(r.windows[0].runsOut, 3)
  // 秒级数字时间戳
  r = bu(ov, { success: true, data: [{ remainingCredit: 2, expireTime: 1798761600 }] })
  assert.strictEqual(r.windows[0].runsOutAt, '2027-01-01T00:00:00.000Z')
  // 毫秒时间戳
  r = bu(ov, { success: true, data: [{ remainingCredit: 2, expireTime: 1798761600000 }] })
  assert.strictEqual(r.windows[0].runsOutAt, '2027-01-01T00:00:00.000Z')
  // 0 / 负时间戳忽略 → 回退 nearestExpireDays
  r = bu(
    { success: true, data: { totalCredit: 10, totalRemainingCredit: 5, totalConsumedCredit: 5, nearestExpireDays: 4 } },
    { success: true, data: [{ remainingCredit: 2, expireTime: 0 }, { remainingCredit: 2, expireTime: -5 }] },
  )
  assert.strictEqual(Date.parse(r.windows[0].runsOutAt), NOW + 4 * 86400000)
  assert.strictEqual(r.windows[0].runsOut, undefined)
})

test('AC-25: formatMoney', () => {
  assert.deepStrictEqual(_internal.formatMoney('0.00', '156'), { balance: 0, text: '¥0.00', unit: 'CNY' })
  assert.deepStrictEqual(_internal.formatMoney('12.5', '840'), { balance: 12.5, text: '$12.50', unit: 'USD' })
  const unknown = _internal.formatMoney('12.5', '999')
  assert.strictEqual(unknown.text, '12.50 999')
  assert.strictEqual(unknown.unit, '999')
  assert.deepStrictEqual(_internal.formatMoney('12.5', ''), { balance: 12.5, text: '¥12.50', unit: 'CNY' })
  assert.deepStrictEqual(_internal.formatMoney('12.5', null), { balance: 12.5, text: '¥12.50', unit: 'CNY' })
  assert.deepStrictEqual(_internal.formatMoney('12.5', undefined), { balance: 12.5, text: '¥12.50', unit: 'CNY' })
  for (const b of ['abc', '', null, undefined, '  ']) assert.strictEqual(_internal.formatMoney(b, '156'), null)
  assert.deepStrictEqual(_internal.formatMoney(12.5, '840'), { balance: 12.5, text: '$12.50', unit: 'USD' })
  assert.deepStrictEqual(_internal.formatMoney('0', '156'), { balance: 0, text: '¥0.00', unit: 'CNY' })
})

test('AC-26: plan 字段', () => {
  let r = bu({
    success: true,
    data: { totalCredit: 10, totalRemainingCredit: 5, totalConsumedCredit: 5, activePackages: [{ packageDisplayName: 'Custom Plan X' }] },
  })
  assert.strictEqual(r.plan, 'Custom Plan X')
  r = bu({ success: true, data: { totalCredit: 10, totalRemainingCredit: 5, totalConsumedCredit: 5 } })
  assert.strictEqual(r.plan, 'Token Plan for Agent')
  r = bu({
    success: true,
    data: { totalCredit: 10, totalRemainingCredit: 5, totalConsumedCredit: 5, activePackages: [{ packageDisplayName: '   ' }] },
  })
  assert.strictEqual(r.plan, 'Token Plan for Agent')
})

test('AC-18/25: buildUsage 完整输出（Credits + Balance 窗口形状）', () => {
  const r = bu(
    okOverview(),
    { success: true, data: [{ packageDisplayName: 'P1', remainingCredit: 500, expireTime: '2026-12-31T00:00:00Z' }] },
    { success: true, data: { balance: '0.00', currencyValue: '156' } },
    'a***@example.com',
  )
  assert.deepStrictEqual(r, {
    plan: 'Token Plan for Agent',
    user: 'a***@example.com',
    until: '2026-12-31T00:00:00.000Z',
    windows: [
      {
        name: 'Credits',
        used: 12.5,
        amount: 125,
        limit: 1000,
        unit: 'credits',
        display: '875 / 1000 credits left',
        runsOutAt: '2026-12-31T00:00:00.000Z',
        runsOut: 500,
      },
      { name: 'Balance', balance: 0, balanceText: '¥0.00', unit: 'CNY', aside: true },
    ],
    signIn: 'kept',
  })
})

test('AC-25b: 余额非法/缺失时不生成 Balance 窗口', () => {
  const ov = { success: true, data: { totalCredit: 10, totalRemainingCredit: 5, totalConsumedCredit: 5 } }
  let r = bu(ov, null, { success: true, data: { balance: 'abc', currencyValue: '156' } })
  assert.strictEqual(r.windows.length, 1)
  r = bu(ov, null, { success: true, data: {} })
  assert.strictEqual(r.windows.length, 1)
  r = bu(ov, null, null)
  assert.strictEqual(r.windows.length, 1)
  r = bu(ov, null, { success: true, data: { balance: '9.5', currencyValue: '840' } })
  assert.deepStrictEqual(r.windows[1], { name: 'Balance', balance: 9.5, balanceText: '$9.50', unit: 'USD', aside: true })
  // user 为空时输出不含 user 键
  assert.ok(!('user' in bu(ov)))
})

// ================= usage 钩子 =================

test('AC-18: usage 全量成功映射与请求断言', async () => {
  await withFetch(
    [
      ['/credit/plan/overview', () => J(200, okOverview())],
      [
        '/credit/plan/packages',
        () =>
          J(200, {
            success: true,
            data: [{ packageDisplayName: 'P1', remainingCredit: 500, totalCredit: 800, expireTime: '2026-12-31T00:00:00Z' }],
          }),
      ],
      ['/balance', () => J(200, { success: true, data: { balance: '12.50', currencyValue: '156' } })],
    ],
    async (calls) => {
      const r = await hooks.auth.usage(async () => ({
        type: 'api',
        key: KEY,
        metadata: { cookie: COOKIE, tenantId: 't-9', user: 'u***@example.com' },
      }))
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
      assert.strictEqual(calls.length, 3)
      assert.strictEqual(calls[0].url, 'https://maas.antdigital.com/api/v1/tenants/t-9/credit/plan/overview')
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
    },
  )
})

test('AC-19: tenantId 缺失时先取 userInfo（嵌套/过期/无 tenantId）', async () => {
  await withFetch(
    [
      ['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { profile: { tenantId: 't-nest' }, nickName: 'N' } })],
      ['/credit/plan/overview', () => J(200, okOverview())],
      ['/credit/plan/packages', () => J(200, { success: true, data: [] })],
      ['/balance', () => J(200, { success: true, data: { balance: '0.00', currencyValue: '156' } })],
    ],
    async (calls) => {
      const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE } }))
      assert.strictEqual(calls[0].url, 'https://maas.antdigital.com/onexapi/common/spi/userInfo')
      assert.ok(calls.some((x) => x.url.includes('tenants/t-nest/')))
      assert.strictEqual(r.windows[0].name, 'Credits')
      assert.strictEqual(r.user, 'N', 'user 缺失时用 userInfo 掩码标签')
    },
  )
  await withFetch([['/onexapi/common/spi/userInfo', () => J(403, F13)]], async (calls) => {
    const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE } }))
    assert.strictEqual(r.signIn, 'expired')
    assert.deepStrictEqual(r.windows, [])
    assert.ok(r.error && r.error.length <= 300)
    assert.strictEqual(calls.length, 1)
  })
  await withFetch([['/onexapi/common/spi/userInfo', () => J(200, { success: true, data: { foo: 'bar' } })]], async (calls) => {
    const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE } }))
    assert.strictEqual(r.signIn, 'kept')
    assert.deepStrictEqual(r.windows, [])
    assert.ok(r.error && r.error.length <= 300)
    assert.strictEqual(calls.length, 1, 'tenantId 解析失败后不得再发后续请求')
  })
  await withFetch([['/onexapi/common/spi/userInfo', () => { throw new Error('net down') }]], async (calls) => {
    const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE } }))
    assert.strictEqual(r.signIn, 'kept')
    assert.deepStrictEqual(r.windows, [])
    assert.ok(r.error && r.error.length <= 300)
    assert.strictEqual(calls.length, 1)
  })
})

test('AC-20: overview 过期 → expired、脱敏、只发 1 次请求', async () => {
  await withFetch([['/credit/plan/overview', () => J(403, F13)]], async (calls) => {
    const r = await hooks.auth.usage(async () => ({
      type: 'api',
      key: KEY,
      metadata: { cookie: COOKIE, tenantId: 't-SECRET9x' },
    }))
    assert.strictEqual(r.signIn, 'expired')
    assert.deepStrictEqual(r.windows, [])
    assert.ok(r.error)
    assert.match(r.error, /cookie/i)
    assert.match(r.error, /expired|失效|过期|sign/i)
    for (const secret of ['SECRET9x', 'SYNTHCOOKIE1234', 'SYNTHSESS99', KEY]) {
      assert.ok(!r.error.includes(secret), 'error 泄漏 ' + secret)
    }
    assert.ok(r.error.length <= 300)
    assert.strictEqual(calls.length, 1, 'overview 过期后不得再请求 packages/balance')
    assert.strictEqual(calls[0].url, 'https://maas.antdigital.com/api/v1/tenants/t-SECRET9x/credit/plan/overview')
  })
})

test('AC-21: packages/balance 失败静默降级', async () => {
  const t0 = Date.now()
  await withFetch(
    [
      [
        '/credit/plan/overview',
        () =>
          J(200, {
            success: true,
            data: {
              totalCredit: 1000,
              totalRemainingCredit: 500,
              totalConsumedCredit: 500,
              nearestExpireDays: 12,
              activePackages: [{ packageDisplayName: 'P1', remainingCredit: 500, expireDays: 10 }],
            },
          }),
      ],
      ['/credit/plan/packages', () => J(500, { error: 'x' })],
      ['/balance', () => J(500, { error: 'x' })],
    ],
    async () => {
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
    },
  )
})

test('AC-21b: packages/balance 网络失败同样静默降级', async () => {
  await withFetch(
    [
      ['/credit/plan/overview', () => J(200, { success: true, data: { totalCredit: 1000, totalRemainingCredit: 500, totalConsumedCredit: 500 } })],
      ['/credit/plan/packages', () => { throw new Error('net') }],
      ['/balance', () => { throw new Error('net') }],
    ],
    async () => {
      const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE, tenantId: 't-9' } }))
      assert.strictEqual(r.signIn, 'kept')
      assert.ok(!r.error)
      assert.strictEqual(r.windows.length, 1)
      assert.strictEqual(r.windows[0].name, 'Credits')
    },
  )
})

test('usage 错误路径：无 cookie / getAuth 异常 / overview 失败 / shape 异常', async () => {
  // 无 cookie：不发请求
  await withFetch([['/', () => J(200, {})]], async (calls) => {
    const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: {} }))
    assert.strictEqual(r.signIn, 'kept')
    assert.deepStrictEqual(r.windows, [])
    assert.match(r.error, /cookie/i)
    assert.ok(r.error.length <= 300)
    assert.strictEqual(calls.length, 0)
  })
  // getAuth 抛错 / 返回 null
  await withFetch([['/', () => J(200, {})]], async (calls) => {
    const a = await hooks.auth.usage(async () => {
      throw new Error('no auth')
    })
    assert.strictEqual(a.signIn, 'kept')
    assert.deepStrictEqual(a.windows, [])
    assert.ok(a.error)
    const b = await hooks.auth.usage(async () => null)
    assert.strictEqual(b.signIn, 'kept')
    assert.deepStrictEqual(b.windows, [])
    assert.ok(b.error)
    assert.strictEqual(calls.length, 0)
  })
  // overview 500
  await withFetch([['/credit/plan/overview', () => J(500, { error: 'x' })]], async (calls) => {
    const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE, tenantId: 't-9' } }))
    assert.strictEqual(r.signIn, 'kept')
    assert.deepStrictEqual(r.windows, [])
    assert.match(r.error, /500/)
    assert.ok(r.error.length <= 300)
    assert.strictEqual(calls.length, 1)
  })
  // overview 网络错误
  await withFetch([['/credit/plan/overview', () => { throw new Error('net down') }]], async () => {
    const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE, tenantId: 't-9' } }))
    assert.strictEqual(r.signIn, 'kept')
    assert.deepStrictEqual(r.windows, [])
    assert.ok(r.error && r.error.length <= 300)
  })
  // overview 200 但 shape 错误 → 不产生 0 窗口
  await withFetch([['/credit/plan/overview', () => J(200, { success: true, data: {} })]], async () => {
    const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE, tenantId: 't-9' } }))
    assert.strictEqual(r.signIn, 'kept')
    assert.deepStrictEqual(r.windows, [])
    assert.ok(r.error && r.error.length <= 300)
  })
  // overview 200 非 JSON
  await withFetch([['/credit/plan/overview', () => J(200, '<html>nope</html>')]], async () => {
    const r = await hooks.auth.usage(async () => ({ type: 'api', key: KEY, metadata: { cookie: COOKIE, tenantId: 't-9' } }))
    assert.strictEqual(r.signIn, 'kept')
    assert.deepStrictEqual(r.windows, [])
    assert.ok(r.error && r.error.length <= 300)
  })
})
