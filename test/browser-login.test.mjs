// 默认浏览器检测、登录流程与 Cookie 头的实现级测试（全部离线桩，不启动真实浏览器）。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { _internal } from '../index.mjs'
import {
  LOGIN_PAGE_URL,
  browserCandidates,
  cookieHeaderFrom,
  detectDefaultBrowser,
  findBrowser,
  parseLinuxDesktopExec,
  parseMacDefaultBrowserId,
  parseWindowsDefaultBrowserCommand,
} from '../browser-login.mjs'

test('AC-33: browserCandidates 返回跨平台候选且默认 Chromium 排首位，不硬编码用户路径', () => {
  const list = browserCandidates()
  assert.ok(Array.isArray(list) && list.length > 0)
  for (const p of list) assert.strictEqual(typeof p, 'string')
  assert.ok(list.some((p) => /msedge\.exe$/i.test(p) || /chrome(\.exe)?$/i.test(p) || /google-chrome|chromium|microsoft-edge/i.test(p)))

  const prioritized = browserCandidates({
    os: 'darwin',
    home: '/tmp/fake-home',
    defaultBrowser: { supported: true, executable: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', name: 'Brave Browser' },
  })
  assert.strictEqual(prioritized[0], '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')
  assert.strictEqual(prioritized.filter((p) => p === prioritized[0]).length, 1, '不应重复')
})

test('AC-33b: parseMacDefaultBrowserId 优先 https、次选 http、缺省 Safari', () => {
  assert.strictEqual(
    parseMacDefaultBrowserId({
      LSHandlers: [
        { LSHandlerURLScheme: 'http', LSHandlerRoleAll: 'com.google.chrome' },
        { LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'com.apple.Safari' },
      ],
    }),
    'com.apple.safari',
  )
  assert.strictEqual(
    parseMacDefaultBrowserId({
      LSHandlers: [{ LSHandlerURLScheme: 'http', LSHandlerRoleViewer: 'com.brave.Browser' }],
    }),
    'com.brave.browser',
  )
  assert.strictEqual(parseMacDefaultBrowserId({ LSHandlers: [] }), 'com.apple.safari')
})

test('AC-33b: parseWindowsDefaultBrowserCommand 解析带引号与无引号路径', () => {
  assert.strictEqual(
    parseWindowsDefaultBrowserCommand(
      '    (Default)    REG_SZ    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" --single-argument %1',
    ),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  )
  assert.strictEqual(
    parseWindowsDefaultBrowserCommand('    (Default)    REG_SZ    C:\\Firefox\\firefox.exe -osint -url "%1"'),
    'C:\\Firefox\\firefox.exe',
  )
})

test('AC-33b: parseLinuxDesktopExec 解析 .desktop Exec 字段', () => {
  assert.strictEqual(parseLinuxDesktopExec('[Desktop Entry]\nExec=/usr/bin/brave-browser-stable %U\n'), '/usr/bin/brave-browser-stable')
  assert.strictEqual(parseLinuxDesktopExec('Exec="/opt/custom browser/bin" --new-window %U'), '/opt/custom browser/bin')
})

test('AC-33c: detectDefaultBrowser 跨平台区分 Chromium 与非 Chromium 默认浏览器', () => {
  // macOS: Safari -> supported: false
  const macSafari = detectDefaultBrowser({
    os: 'darwin',
    home: '/tmp/fake-home',
    exists: (p) => p.endsWith('.plist'),
    exec: () => JSON.stringify({ LSHandlers: [{ LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'com.apple.safari' }] }),
  })
  assert.deepStrictEqual(macSafari, { supported: false, executable: null, name: 'Safari', id: 'com.apple.safari' })

  // macOS: Brave -> supported: true + executable
  const macBrave = detectDefaultBrowser({
    os: 'darwin',
    home: '/tmp/fake-home',
    exists: (p) => p.endsWith('.plist') || p === '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    exec: () => JSON.stringify({ LSHandlers: [{ LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'com.brave.Browser' }] }),
  })
  assert.strictEqual(macBrave.supported, true)
  assert.strictEqual(macBrave.name, 'Brave Browser')
  assert.strictEqual(macBrave.executable, '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')

  // macOS: Arc -> supported: false (不强开 Chrome)
  const macArc = detectDefaultBrowser({
    os: 'darwin',
    home: '/tmp/fake-home',
    exists: (p) => p.endsWith('.plist'),
    exec: () => JSON.stringify({ LSHandlers: [{ LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'company.thebrowser.Browser' }] }),
  })
  assert.deepStrictEqual(macArc, { supported: false, executable: null, name: 'Arc', id: 'company.thebrowser.browser' })

  // Windows: Edge -> supported: true
  const winEdge = detectDefaultBrowser({
    os: 'win32',
    home: 'C:\\Users\\example',
    exists: (p) => p.endsWith('msedge.exe'),
    exec: (_cmd, args) => {
      if (args.includes('ProgId')) return '    ProgId    REG_SZ    MSEdgeHTM\n'
      return '    (Default)    REG_SZ    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" -- "%1"\n'
    },
  })
  assert.strictEqual(winEdge.supported, true)
  assert.strictEqual(winEdge.name, 'Microsoft Edge')
  assert.strictEqual(winEdge.executable, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe')

  // Windows: Firefox -> supported: false
  const winFf = detectDefaultBrowser({
    os: 'win32',
    home: 'C:\\Users\\example',
    exists: () => true,
    exec: (_cmd, args) => {
      if (args.includes('ProgId')) return '    ProgId    REG_SZ    FirefoxURL-123\n'
      return '    (Default)    REG_SZ    "C:\\Program Files\\Mozilla Firefox\\firefox.exe" -osint -url "%1"\n'
    },
  })
  assert.strictEqual(winFf.supported, false)
  assert.strictEqual(winFf.name, 'Firefox')
  assert.strictEqual(winFf.executable, null)

  // Linux: Firefox -> supported: false; Edge -> supported: true
  const linuxFf = detectDefaultBrowser({
    os: 'linux',
    home: '/tmp/fake-home',
    exists: () => false,
    exec: () => 'firefox.desktop\n',
  })
  assert.deepStrictEqual(linuxFf, { supported: false, executable: null, name: 'Firefox', id: 'firefox.desktop' })

  const linuxEdge = detectDefaultBrowser({
    os: 'linux',
    home: '/tmp/fake-home',
    exists: (p) => p === '/usr/bin/microsoft-edge',
    exec: () => 'microsoft-edge.desktop\n',
  })
  assert.deepStrictEqual(linuxEdge, {
    supported: true,
    executable: '/usr/bin/microsoft-edge',
    name: 'Microsoft Edge',
    id: 'microsoft-edge.desktop',
  })
})

test('AC-33c: findBrowser 当默认浏览器不支持 CDP 时直接拒绝，绝不偷偷回退 Google Chrome', () => {
  assert.throws(
    () =>
      findBrowser({
        defaultBrowser: { supported: false, executable: null, name: 'Safari', id: 'com.apple.safari' },
        exists: () => true,
      }),
    /Safari/,
  )
  assert.strictEqual(
    findBrowser({
      defaultBrowser: { supported: true, executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', name: 'Microsoft Edge' },
      exists: (p) => p === '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    }),
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  )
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

test('AC-33: 默认浏览器为 Chromium 系时走 method=auto 并显式传入默认浏览器路径', async () => {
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
    let seenBrowserPath = null
    const fakeSignIn = async ({ browserPath, validate, timeoutMs }) => {
      seenBrowserPath = browserPath
      assert.ok(typeof validate === 'function')
      assert.ok(timeoutMs > 0)
      const verdict = await validate('authorization=hmac%20demo; ALIPAYJSESSIONID=S')
      return { ok: true, cookie: 'authorization=hmac%20demo; ALIPAYJSESSIONID=S', meta: verdict.meta }
    }
    const method = _internal.makeBrowserMethod({
      signIn: fakeSignIn,
      detectBrowser: () => ({
        supported: true,
        executable: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
        name: 'Brave Browser',
        id: 'com.brave.browser',
      }),
    })
    const flow = method.authorize({ apiKey: 'K' })
    assert.strictEqual(flow.method, 'auto')
    assert.strictEqual(flow.opened, true)
    assert.strictEqual(flow.url, '')
    assert.ok(flow.instructions.includes('Brave Browser'))
    const r = await flow.callback('', {})
    assert.strictEqual(seenBrowserPath, '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')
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

test('AC-33d: 默认浏览器为 Safari（非 Chromium）时走 method=code 打开默认浏览器且绝不启动 Chrome', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/v1/models?limit=1')) return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 })
    if (u.includes('/onexapi/common/spi/userInfo'))
      return new Response(JSON.stringify({ success: true, data: { tenantId: 't-safari', nickName: 'Ada' } }), { status: 200 })
    throw new Error('unexpected fetch ' + u)
  }
  try {
    let cdpLaunched = false
    const method = _internal.makeBrowserMethod({
      signIn: async () => {
        cdpLaunched = true
        return { ok: true, cookie: 'x', meta: {} }
      },
      detectBrowser: () => ({
        supported: false,
        executable: null,
        name: 'Safari',
        id: 'com.apple.safari',
      }),
    })
    const flow = method.authorize({ apiKey: 'K-SAFARI' })
    assert.strictEqual(flow.method, 'code')
    assert.strictEqual(flow.url, LOGIN_PAGE_URL)
    assert.ok(flow.instructions.includes('Safari'))
    assert.ok(flow.instructions.includes('maas.antdigital.com'))

    const r = await flow.callback('Cookie: authorization=hmac%20demo; ALIPAYJSESSIONID=S')
    assert.strictEqual(cdpLaunched, false, '非 Chromium 默认浏览器绝不应启动 CDP 浏览器')
    assert.strictEqual(r.type, 'success')
    assert.strictEqual(r.key, 'K-SAFARI')
    assert.strictEqual(r.access, 'K-SAFARI')
    assert.strictEqual(r.metadata.cookie, 'authorization=hmac%20demo; ALIPAYJSESSIONID=S')
    assert.strictEqual(r.metadata.tenantId, 't-safari')
    assert.strictEqual(r.metadata.user, 'Ada')

    // 空 cookie 粘贴返回 failed 且不回显 apiKey
    const bad = await flow.callback('   ')
    assert.strictEqual(bad.type, 'failed')
    assert.ok(!bad.error.includes('K-SAFARI'))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('AC-33: oauth 浏览器登录→API Key 401 直接失败且不启动浏览器', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'invalid' }), { status: 401 })
  try {
    let launched = false
    const flow = _internal.makeBrowserMethod({
      signIn: async () => {
        launched = true
        return { ok: true, cookie: 'x', meta: {} }
      },
      detectBrowser: () => ({
        supported: true,
        executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        name: 'Microsoft Edge',
        id: 'com.microsoft.edgemac',
      }),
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
    const flow = _internal.makeBrowserMethod({
      signIn: async () => {
        const e = new Error('window closed with secret=abc')
        e.cancelled = true
        throw e
      },
      detectBrowser: () => ({
        supported: true,
        executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        name: 'Microsoft Edge',
        id: 'com.microsoft.edgemac',
      }),
    }).authorize({ apiKey: 'KEY-SECRET-XYZ' })
    const r = await flow.callback('', {})
    assert.strictEqual(r.type, 'failed')
    assert.ok(/manual|手动/.test(r.error), '取消应提示可改用手动 Cookie 备用方式')
    assert.ok(!r.error.includes('KEY-SECRET-XYZ'))
  } finally {
    globalThis.fetch = originalFetch
  }
})
