// 账号身份回填测试（合成数据；不访问真实网络）
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { AntdigitalAuthPlugin } from '../index.mjs'
import { J, withFetch, okOverview } from './helpers.mjs'

const OLD = {
  type: 'api',
  key: 'SYN-KEY-BACKFILL',
  metadata: {
    cookie: 'authorization=hmac%20bf1; ALIPAYJSESSIONID=BF1',
    tenantId: 't-backfill',
    user: 'Ada',
  },
}

const USAGE_ROUTES = [
  ['/credit/plan/overview', () => J(200, okOverview())],
  ['/credit/plan/packages', () => J(200, { success: true, data: [] })],
  ['/balance', () => J(200, { success: true, data: { balance: '0.00', currencyValue: '156' } })],
]

const makeClient = ({ storedRef, lockMode = 'run', failOnSet = false } = {}) => {
  const setCalls = []
  const lockCalls = []
  return {
    setCalls,
    lockCalls,
    client: {
      auth: {
        set: async (req) => {
          setCalls.push(req)
          if (failOnSet) throw new Error('set failed')
          if (storedRef) storedRef.value = req.body
        },
        lock: async (req, fn) => {
          lockCalls.push(req)
          if (lockMode === 'noop') return { data: undefined }
          return fn(storedRef ? storedRef.value : null)
        },
      },
    },
  }
}

test('AC-BF1: 缺 accountId 时在 client.auth.lock 内回填，完整保留原字段且不写 metadata.email', async () => {
  const ref = { value: structuredClone(OLD) }
  const { client, setCalls, lockCalls } = makeClient({ storedRef: ref })
  await withFetch(USAGE_ROUTES, async (calls) => {
    const hooks = await AntdigitalAuthPlugin({ client })
    const res = await hooks.auth.usage(async () => ref.value)
    assert.strictEqual(res.signIn, 'kept')
    assert.ok(res.windows.length > 0)
    assert.strictEqual(res.user, 'Ada')
    assert.strictEqual(calls.length, 3)
  })
  assert.strictEqual(lockCalls.length, 1)
  assert.deepStrictEqual(lockCalls[0], { path: { id: 'maas-antdigital' } })
  assert.strictEqual(setCalls.length, 1)
  assert.deepStrictEqual(setCalls[0].path, { id: 'maas-antdigital' })
  const body = setCalls[0].body
  assert.strictEqual(body.type, 'api')
  assert.strictEqual(body.key, OLD.key)
  assert.strictEqual(body.accountId, 'Ada')
  assert.strictEqual(body.uid, 't-backfill')
  assert.strictEqual(body.metadata.cookie, OLD.metadata.cookie)
  assert.strictEqual(body.metadata.tenantId, 't-backfill')
  assert.strictEqual(body.metadata.user, 'Ada')
  assert.ok(!('email' in body.metadata), '回填不得把昵称写进 metadata.email')
})

test('AC-BF2: 已有 accountId 的账号零写入、零加锁；usage.user 仍优先展示昵称', async () => {
  const auth = {
    ...structuredClone(OLD),
    accountId: 'a***@example.com',
    uid: 't-backfill',
    metadata: { ...OLD.metadata, email: 'a***@example.com' },
  }
  const ref = { value: auth }
  const { client, setCalls, lockCalls } = makeClient({ storedRef: ref })
  await withFetch(USAGE_ROUTES, async () => {
    const hooks = await AntdigitalAuthPlugin({ client })
    const res = await hooks.auth.usage(async () => auth)
    assert.strictEqual(res.user, 'Ada', 'accountId 换成邮箱后卡片仍显示昵称')
    assert.ok(res.windows.length > 0)
  })
  assert.strictEqual(lockCalls.length, 0)
  assert.strictEqual(setCalls.length, 0)
})

test('AC-BF3: lock 内 stored 与旧快照不同时，以 stored 的 key/cookie/user/uid 为准且不覆盖已有 uid', async () => {
  const oldSnapshot = structuredClone(OLD)
  const stored = {
    type: 'api',
    key: 'SYN-STORED-KEY',
    uid: 'u-stored',
    metadata: {
      cookie: 'authorization=hmac%20stored; ALIPAYJSESSIONID=STORED',
      tenantId: 't-backfill',
      user: 'StoredUser',
    },
  }
  const ref = { value: stored }
  const { client, setCalls, lockCalls } = makeClient({ storedRef: ref })
  await withFetch(USAGE_ROUTES, async () => {
    const hooks = await AntdigitalAuthPlugin({ client })
    await hooks.auth.usage(async () => oldSnapshot)
  })
  assert.strictEqual(lockCalls.length, 1)
  assert.strictEqual(setCalls.length, 1)
  const body = setCalls[0].body
  assert.strictEqual(body.key, 'SYN-STORED-KEY')
  assert.strictEqual(body.metadata.cookie, stored.metadata.cookie)
  assert.strictEqual(body.accountId, 'StoredUser')
  assert.strictEqual(body.uid, 'u-stored', '已有 uid 不得被覆盖')
  assert.ok(!('email' in body.metadata))
})

test('AC-BF4: lock 存在但未执行 fn（旧版 Magpie）时回退按外层 getAuth 快照回填一次', async () => {
  const ref = { value: structuredClone(OLD) }
  const { client, setCalls, lockCalls } = makeClient({ storedRef: ref, lockMode: 'noop' })
  await withFetch(USAGE_ROUTES, async () => {
    const hooks = await AntdigitalAuthPlugin({ client })
    const res = await hooks.auth.usage(async () => OLD)
    assert.ok(res.windows.length > 0)
  })
  assert.strictEqual(lockCalls.length, 1)
  assert.strictEqual(setCalls.length, 1)
  assert.strictEqual(setCalls[0].body.key, OLD.key)
  assert.strictEqual(setCalls[0].body.accountId, 'Ada')
})

test('AC-BF5: lock 内 stored 为 null 时跳过且不回退写旧快照', async () => {
  const ref = { value: null }
  const { client, setCalls, lockCalls } = makeClient({ storedRef: ref })
  await withFetch(USAGE_ROUTES, async () => {
    const hooks = await AntdigitalAuthPlugin({ client })
    const res = await hooks.auth.usage(async () => OLD)
    assert.ok(res.windows.length > 0)
  })
  assert.strictEqual(lockCalls.length, 1)
  assert.strictEqual(setCalls.length, 0)
})

test('AC-BF6: auth.set 失败不影响 usage 返回（best-effort）', async () => {
  const ref = { value: structuredClone(OLD) }
  const { client, setCalls, lockCalls } = makeClient({ storedRef: ref, failOnSet: true })
  await withFetch(USAGE_ROUTES, async () => {
    const hooks = await AntdigitalAuthPlugin({ client })
    const res = await hooks.auth.usage(async () => ref.value)
    assert.strictEqual(res.signIn, 'kept')
    assert.ok(res.windows.length > 0)
    assert.strictEqual(res.user, 'Ada')
  })
  assert.strictEqual(lockCalls.length, 1)
  assert.strictEqual(setCalls.length, 1)
  assert.deepStrictEqual(ref.value, OLD, 'set 失败后本地快照不得被假更新')
})

test('AC-BF7: 连续两次 usage 第二次不再重复写回填字段', async () => {
  const ref = { value: structuredClone(OLD) }
  const { client, setCalls, lockCalls } = makeClient({ storedRef: ref })
  await withFetch(USAGE_ROUTES, async () => {
    const hooks = await AntdigitalAuthPlugin({ client })
    const first = await hooks.auth.usage(async () => ref.value)
    const second = await hooks.auth.usage(async () => ref.value)
    assert.ok(first.windows.length > 0)
    assert.ok(second.windows.length > 0)
  })
  assert.strictEqual(lockCalls.length, 1, '第二次已有 accountId，不应再加锁')
  assert.strictEqual(setCalls.length, 1)
  assert.strictEqual(ref.value.accountId, 'Ada')
})

test('AC-BF8: 缺 tenantId 时只用本次已发的 userInfo 结果回填（零额外请求），不写 metadata.email', async () => {
  const oldNoTenant = {
    type: 'api',
    key: 'SYN-KEY-BACKFILL',
    metadata: { cookie: OLD.metadata.cookie },
  }
  const longTenant = '2026000012345678'
  const routes = [
    [
      '/onexapi/common/spi/userInfo',
      () => J(200, { success: true, data: { tenantId: longTenant, nickName: 'Ada', email: 'alice@example.com' } }),
    ],
    ...USAGE_ROUTES,
  ]
  const ref = { value: oldNoTenant }
  const { client, setCalls, lockCalls } = makeClient({ storedRef: ref })
  let callUrls = []
  await withFetch(routes, async (calls) => {
    const hooks = await AntdigitalAuthPlugin({ client })
    const res = await hooks.auth.usage(async () => ref.value)
    callUrls = calls.map((c) => c.url)
    assert.ok(res.windows.length > 0)
    assert.strictEqual(res.user, 'Ada')
  })
  assert.strictEqual(callUrls.filter((u) => u.includes('/onexapi/common/spi/userInfo')).length, 1)
  assert.strictEqual(callUrls.length, 4, 'userInfo + overview + packages + balance，回填不得新增请求')
  assert.strictEqual(lockCalls.length, 1)
  assert.strictEqual(setCalls.length, 1)
  const body = setCalls[0].body
  assert.strictEqual(body.accountId, 'a***@example.com', '回填使用本次 userInfo 的稳定邮箱标识')
  assert.strictEqual(body.uid, longTenant)
  assert.strictEqual(body.metadata.tenantId, longTenant)
  assert.strictEqual(body.metadata.user, 'Ada')
  assert.ok(!('email' in body.metadata), '回填路径不写 metadata.email')
})

test('AC-BF9: 无 client.auth.lock（旧宿主）时直接按外层快照 set 一次', async () => {
  const setCalls = []
  const client = {
    auth: {
      set: async (req) => {
        setCalls.push(req)
      },
    },
  }
  await withFetch(USAGE_ROUTES, async () => {
    const hooks = await AntdigitalAuthPlugin({ client })
    const res = await hooks.auth.usage(async () => OLD)
    assert.ok(res.windows.length > 0)
  })
  assert.strictEqual(setCalls.length, 1)
  assert.strictEqual(setCalls[0].body.accountId, 'Ada')
  assert.strictEqual(setCalls[0].body.uid, 't-backfill')
})
