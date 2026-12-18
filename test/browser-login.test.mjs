// 浏览器登录流程与 Cookie 头的实现级测试（全部离线桩，不启动真实浏览器）。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { _internal } from '../index.mjs'
import { browserCandidates, cookieHeaderFrom } from '../browser-login.mjs'

test('AC-33: browserCandidates 返回跨平台候选且不硬编码用户路径', () => {
  const list = browserCandidates()
  assert.ok(Array.isArray(list) && list.length > 0)
  for (const p of list) assert.strictEqual(typeof p, 'string')
  assert.ok(list.some((p) => /msedge\.exe$/i.test(p) || /chrome(\.exe)?$/i.test(p) || /google-chrome|chromium|microsoft-edge/i.test(p)))
})

test('AC-33: cookieHeaderFrom 只保留 antdigital.com、剔除过期、按名称取最具体域', () => {
  const nowSec = Math.floor(Date.now() / 1000)
  const header = cookieHeaderFrom([
    { name: 'authorization', value: 'hmac%20x', domain: '.antdigital.com', path: '/', expires: nowSec + 3600 },
    { name: 'ALIPAYJSESSIONID', value: 'sess', domain: 'maas.antdigital.com', path: '/', expires: -1 },
    { name: 'receive-cookie-deprecation', value: '1', domain: '.antdigital.com', path: '/' },
    { name: 'spanner', value: 'other-site', domain: '.alipay.com', path: '/' },
    { name: 'old', value: '1', domain: '.antdigital.com', path: '/', expires: 1 },
    { name: 'dup', value: 'parent', domain: '.antdigital.com', path: '/' },
    { name: 'dup', value: 'host', domain: 'maas.antdigital.com', path: '/' },
  ])
  assert.ok(header.includes('authorization=hmac%20x'))
  assert.ok(header.includes('ALIPAYJSESSIONID=sess'))
  assert.ok(header.includes('receive-cookie-deprecation=1'))
  assert.ok(header.includes('dup=host'), '同名的 host-only cookie 应优先于父域 cookie')
  assert.ok(!header.includes('dup=parent'))
  assert.ok(!header.includes('spanner') && !header.includes('old=1'))
  assert.ok(header.split('; ').every((part) => part.includes('=')))
})

test('AC-33: oauth 浏览器登录成功→返回 key/access/metadata(cookie, tenantId, user)', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url) => {
    const u = String(url)
    calls.push(u)
    if (u.includes('/v1/models?limit=1')) return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 })
    if (u.includes('/onexapi/common/spi/userInfo'))
      return new Response(JSON.stringify({ success: true, data: { tenantId: 't-9', loginName: 'alice' } }), { status: 200 })
    if (u.includes('/credit/plan/overview'))
      return new Response(JSON.stringify({ success: true, data: { totalRemainingCredit: 2999.8, totalCredit: 3000 } }), { status: 200 })
    throw new Error('unexpected fetch ' + u)
  }
  try {
    const fakeSignIn = async ({ validate, timeoutMs }) => {
      assert.ok(typeof validate === 'function')
      assert.ok(timeoutMs > 0)
      const verdict = await validate('authorization=hmac%20demo; ALIPAYJSESSIONID=S')
      return { ok: true, cookie: 'authorization=hmac%20demo; ALIPAYJSESSIONID=S', meta: verdict.meta }
    }
    const method = _internal.makeBrowserMethod(fakeSignIn)
    const flow = method.authorize({ apiKey: 'K' })
    assert.strictEqual(flow.method, 'auto')
    assert.strictEqual(flow.opened, true)
    const r = await flow.callback('', {})
    assert.strictEqual(r.type, 'success')
    assert.strictEqual(r.key, 'K')
    assert.strictEqual(r.access, 'K')
    assert.strictEqual(r.metadata.cookie, 'authorization=hmac%20demo; ALIPAYJSESSIONID=S')
    assert.strictEqual(r.metadata.tenantId, 't-9')
    assert.strictEqual(r.metadata.user, 'alice')
    assert.ok(calls.some((u) => u.includes('/v1/models?limit=1')))
    assert.ok(calls.some((u) => u.includes('/credit/plan/overview')))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('AC-33: oauth 浏览器登录→API Key 401 直接失败且不启动浏览器', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'invalid' }), { status: 401 })
  try {
    let launched = false
    const flow = _internal.makeBrowserMethod(async () => {
      launched = true
      return { ok: true, cookie: 'x', meta: {} }
    }).authorize({ apiKey: 'BADKEY-SECRET' })
    const r = await flow.callback('', {})
    assert.strictEqual(r.type, 'failed')
    assert.ok(!launched, 'API Key 被拒时不应启动浏览器')
    assert.ok(!String(r.error).includes('BADKEY-SECRET'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('AC-33: oauth 浏览器登录取消→返回 failed 且提示手动备用，不泄漏凭据', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/v1/models?limit=1')) return new Response(JSON.stringify({ data: [{ id: 'm' }] }), { status: 200 })
    throw new Error('unexpected')
  }
  try {
    const flow = _internal.makeBrowserMethod(async () => {
      const e = new Error('window closed with secret=abc')
      e.cancelled = true
      throw e
    }).authorize({ apiKey: 'KEY-SECRET-XYZ' })
    const r = await flow.callback('', {})
    assert.strictEqual(r.type, 'failed')
    assert.ok(/manual|手动/.test(r.error), '取消应提示可改用手动 Cookie 备用方式')
    assert.ok(!r.error.includes('KEY-SECRET-XYZ'))
  } finally {
    globalThis.fetch = originalFetch
  }
})
