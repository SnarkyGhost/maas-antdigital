// 默认浏览器检测、三引擎（CDP / BiDi / WebKit）登录流程与 Cookie 头的实现级测试（全部离线桩，不启动真实浏览器）。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { _internal } from '../index.mjs'
import {
  LOGIN_PAGE_URL,
  browserCandidates,
  buildMacWebKitScript,
  cookieHeaderFrom,
  detectDefaultBrowser,
  findBrowser,
  findInstalledChromium,
  parseLinuxDesktopExec,
  parseMacDefaultBrowserId,
  parseWindowsDefaultBrowserCommand,
  probeLinuxBinEngine,
  probeMacAppEngine,
  probeWindowsExeEngine,
  signInWithBrowser,
} from '../browser-login.mjs'

test('AC-33: browserCandidates 返回跨平台候选且默认 Chromium 排首位，不硬编码用户路径', () => {
  const list = browserCandidates()
  assert.ok(Array.isArray(list) && list.length > 0)
  for (const p of list) assert.strictEqual(typeof p, 'string')
  assert.ok(list.some((p) => /msedge\.exe$/i.test(p) || /chrome(\.exe)?$/i.test(p) || /google-chrome|chromium|microsoft-edge/i.test(p)))

  const prioritized = browserCandidates({
    os: 'darwin',
    home: '/tmp/fake-home',
    defaultBrowser: {
      supported: true,
      engine: 'cdp',
      executable: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      name: 'Brave Browser',
    },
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

test('AC-33c: detectDefaultBrowser 跨平台匹配 cdp / bidi / webkit / manual 引擎', () => {
  // macOS: Safari -> webkit (osascript exists)
  const macSafari = detectDefaultBrowser({
    os: 'darwin',
    home: '/tmp/fake-home',
    exists: (p) => p.endsWith('.plist') || p === '/usr/bin/osascript',
    exec: () => JSON.stringify({ LSHandlers: [{ LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'com.apple.safari' }] }),
  })
  assert.deepStrictEqual(macSafari, {
    supported: true,
    engine: 'webkit',
    executable: '/usr/bin/osascript',
    name: 'Safari',
    id: 'com.apple.safari',
  })

  // macOS: Safari without osascript -> manual fallback
  const macSafariNoOsa = detectDefaultBrowser({
    os: 'darwin',
    home: '/tmp/fake-home',
    exists: (p) => p.endsWith('.plist'),
    exec: () => JSON.stringify({ LSHandlers: [{ LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'com.apple.safari' }] }),
  })
  assert.deepStrictEqual(macSafariNoOsa, {
    supported: false,
    engine: 'manual',
    executable: null,
    name: 'Safari',
    id: 'com.apple.safari',
  })

  // macOS: Firefox -> bidi
  const macFirefox = detectDefaultBrowser({
    os: 'darwin',
    home: '/tmp/fake-home',
    exists: (p) => p.endsWith('.plist') || p === '/Applications/Firefox.app/Contents/MacOS/firefox',
    exec: () => JSON.stringify({ LSHandlers: [{ LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'org.mozilla.firefox' }] }),
  })
  assert.deepStrictEqual(macFirefox, {
    supported: true,
    engine: 'bidi',
    executable: '/Applications/Firefox.app/Contents/MacOS/firefox',
    name: 'Firefox',
    id: 'org.mozilla.firefox',
  })

  // macOS: Brave -> cdp
  const macBrave = detectDefaultBrowser({
    os: 'darwin',
    home: '/tmp/fake-home',
    exists: (p) => p.endsWith('.plist') || p === '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    exec: () => JSON.stringify({ LSHandlers: [{ LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'com.brave.Browser' }] }),
  })
  assert.strictEqual(macBrave.supported, true)
  assert.strictEqual(macBrave.engine, 'cdp')
  assert.strictEqual(macBrave.name, 'Brave Browser')
  assert.strictEqual(macBrave.executable, '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser')

  // macOS: ego lite -> cdp
  const macEgo = detectDefaultBrowser({
    os: 'darwin',
    home: '/tmp/fake-home',
    exists: (p) => p.endsWith('.plist') || p === '/Applications/ego lite.app/Contents/MacOS/ego lite',
    exec: () => JSON.stringify({ LSHandlers: [{ LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'com.citrolabs.ego.lite' }] }),
  })
  assert.deepStrictEqual(macEgo, {
    supported: true,
    engine: 'cdp',
    executable: '/Applications/ego lite.app/Contents/MacOS/ego lite',
    name: 'ego lite',
    id: 'com.citrolabs.ego.lite',
  })

  // macOS: unlisted third-party Chromium fork -> auto-probed as cdp
  const macCustomChromium = detectDefaultBrowser({
    os: 'darwin',
    home: '/tmp/fake-home',
    exists: (p) =>
      p.endsWith('launchservices.secure.plist') ||
      p === '/Applications/CustomFork.app/Contents/Info.plist' ||
      p === '/Applications/CustomFork.app/Contents/MacOS/CustomFork' ||
      p === '/Applications/CustomFork.app/Contents/Frameworks/Custom Framework.framework/Resources/chrome_100_percent.pak',
    listDir: (dir) => (dir === '/Applications/CustomFork.app/Contents/Frameworks' ? ['Custom Framework.framework'] : []),
    exec: (cmd, args) => {
      if (cmd === 'mdfind') return '/Applications/CustomFork.app\n'
      if (args.includes('/Applications/CustomFork.app/Contents/Info.plist')) {
        return JSON.stringify({ CFBundleIdentifier: 'com.example.customfork', CFBundleExecutable: 'CustomFork', CFBundleDisplayName: 'CustomFork' })
      }
      return JSON.stringify({ LSHandlers: [{ LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'com.example.customfork' }] })
    },
  })
  assert.deepStrictEqual(macCustomChromium, {
    supported: true,
    engine: 'cdp',
    executable: '/Applications/CustomFork.app/Contents/MacOS/CustomFork',
    name: 'CustomFork',
    id: 'com.example.customfork',
  })

  // Generic Windows & Linux probes for unlisted Chromium / Gecko browsers
  assert.strictEqual(
    probeMacAppEngine('/Applications/Floorp.app', {
      exists: (p) => p === '/Applications/Floorp.app/Contents/MacOS/XUL',
      listDir: () => [],
    }),
    'bidi',
  )
  assert.strictEqual(
    probeWindowsExeEngine('C:\\Apps\\Ego\\ego.exe', { exists: (p) => p === 'C:\\Apps\\Ego\\chrome_elf.dll' }),
    'cdp',
  )
  assert.strictEqual(
    probeWindowsExeEngine('C:\\Apps\\Floorp\\floorp.exe', { exists: (p) => p === 'C:\\Apps\\Floorp\\xul.dll' }),
    'bidi',
  )
  assert.strictEqual(
    probeLinuxBinEngine('/opt/custom-browser/browser', { exists: (p) => p === '/opt/custom-browser/chrome_100_percent.pak' }),
    'cdp',
  )
  assert.strictEqual(
    probeLinuxBinEngine('/opt/floorp/floorp', { exists: (p) => p === '/opt/floorp/libxul.so' }),
    'bidi',
  )

  // macOS: Arc -> manual (绝不强开 Chrome)
  const macArc = detectDefaultBrowser({
    os: 'darwin',
    home: '/tmp/fake-home',
    exists: (p) => p.endsWith('.plist'),
    exec: () => JSON.stringify({ LSHandlers: [{ LSHandlerURLScheme: 'https', LSHandlerRoleAll: 'company.thebrowser.Browser' }] }),
  })
  assert.deepStrictEqual(macArc, {
    supported: false,
    engine: 'manual',
    executable: null,
    name: 'Arc',
    id: 'company.thebrowser.browser',
  })

  // Windows: Edge -> cdp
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
  assert.strictEqual(winEdge.engine, 'cdp')
  assert.strictEqual(winEdge.name, 'Microsoft Edge')
  assert.strictEqual(winEdge.executable, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe')

  // Windows: Firefox -> bidi
  const winFf = detectDefaultBrowser({
    os: 'win32',
    home: 'C:\\Users\\example',
    exists: () => true,
    exec: (_cmd, args) => {
      if (args.includes('ProgId')) return '    ProgId    REG_SZ    FirefoxURL-123\n'
      return '    (Default)    REG_SZ    "C:\\Program Files\\Mozilla Firefox\\firefox.exe" -osint -url "%1"\n'
    },
  })
  assert.deepStrictEqual(winFf, {
    supported: true,
    engine: 'bidi',
    executable: 'C:\\Program Files\\Mozilla Firefox\\firefox.exe',
    name: 'Firefox',
    id: 'FirefoxURL-123',
  })

  // Linux: Firefox -> bidi; Edge -> cdp; Epiphany -> manual
  const linuxFf = detectDefaultBrowser({
    os: 'linux',
    home: '/tmp/fake-home',
    exists: (p) => p === '/usr/bin/firefox',
    exec: () => 'firefox.desktop\n',
  })
  assert.deepStrictEqual(linuxFf, {
    supported: true,
    engine: 'bidi',
    executable: '/usr/bin/firefox',
    name: 'Firefox',
    id: 'firefox.desktop',
  })

  const linuxEdge = detectDefaultBrowser({
    os: 'linux',
    home: '/tmp/fake-home',
    exists: (p) => p === '/usr/bin/microsoft-edge',
    exec: () => 'microsoft-edge.desktop\n',
  })
  assert.deepStrictEqual(linuxEdge, {
    supported: true,
    engine: 'cdp',
    executable: '/usr/bin/microsoft-edge',
    name: 'Microsoft Edge',
    id: 'microsoft-edge.desktop',
  })

  const linuxWeb = detectDefaultBrowser({
    os: 'linux',
    home: '/tmp/fake-home',
    exists: () => false,
    exec: () => 'org.gnome.Epiphany.desktop\n',
  })
  assert.deepStrictEqual(linuxWeb, {
    supported: false,
    engine: 'manual',
    executable: null,
    name: 'GNOME Web',
    id: 'org.gnome.Epiphany.desktop',
  })
})

test('AC-33c: findBrowser 当默认浏览器不支持自动捕获时直接拒绝，绝不偷偷回退 Google Chrome', () => {
  assert.throws(
    () =>
      findBrowser({
        defaultBrowser: { supported: false, engine: 'manual', executable: null, name: 'Arc', id: 'company.thebrowser.browser' },
        exists: () => true,
      }),
    /Arc/,
  )
  assert.strictEqual(
    findBrowser({
      defaultBrowser: {
        supported: true,
        engine: 'cdp',
        executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
        name: 'Microsoft Edge',
      },
      exists: (p) => p === '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    }),
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  )
})

test('AC-33: cookieHeaderFrom 兼容 CDP / BiDi BytesValue / WebKit 格式并只保留 antdigital.com', () => {
  const nowSec = Math.floor(Date.now() / 1000)
  const header = cookieHeaderFrom([
    { name: 'authorization', value: 'hmac%20x', domain: '.antdigital.com', path: '/', expires: nowSec + 3600 },
    { name: 'ALIPAYJSESSIONID', value: { type: 'string', value: 'bidi-sess' }, domain: 'maas.antdigital.com', path: '/', expiry: nowSec + 3600 },
    { name: 'receive-cookie-deprecation', value: '1', domain: '.antdigital.com', path: '/' },
    { name: 'spanner', value: 'other-site', domain: '.alipay.com', path: '/' },
    { name: 'old-cdp', value: '1', domain: '.antdigital.com', path: '/', expires: 1 },
    { name: 'old-bidi', value: { type: 'string', value: '1' }, domain: '.antdigital.com', path: '/', expiry: 1 },
    { name: 'dup', value: 'parent', domain: '.antdigital.com', path: '/' },
    { name: 'dup', value: { type: 'string', value: 'host' }, domain: 'maas.antdigital.com', path: '/' },
  ])
  assert.ok(header.includes('authorization=hmac%20x'))
  assert.ok(header.includes('ALIPAYJSESSIONID=bidi-sess'))
  assert.ok(header.includes('receive-cookie-deprecation=1'))
  assert.ok(header.includes('dup=host'), '同名的 host-only cookie 应优先于父域 cookie')
  assert.ok(!header.includes('dup=parent'))
  assert.ok(!header.includes('spanner') && !header.includes('old-cdp') && !header.includes('old-bidi'))
  assert.ok(header.split('; ').every((part) => part.includes('=')))
})

test('AC-33e: buildMacWebKitScript 使用纯内存无痕会话并支持关闭/弹窗/过滤', () => {
  const script = buildMacWebKitScript()
  assert.ok(script.includes('nonPersistentDataStore'))
  assert.ok(script.includes('httpCookieStore.getAllCookies'))
  assert.ok(script.includes('windowWillClose:'))
  assert.ok(script.includes('createWebViewWithConfiguration'))
  assert.ok(script.includes('antdigital.com'))
})

test('AC-33e: signInWithBrowser 透传 engine 并通过 session.getCookies 完成校验和关闭', async () => {
  let closed = false
  let receivedEngine = null
  const result = await signInWithBrowser({
    engine: 'webkit',
    browserPath: '/usr/bin/osascript',
    openSession: async ({ engine }) => {
      receivedEngine = engine
      return {
        getCookies: async () => [
          { name: 'authorization', value: 'hmac%20wk', domain: '.antdigital.com', path: '/', expires: -1 },
          { name: 'ALIPAYJSESSIONID', value: 'S-WK', domain: 'maas.antdigital.com', path: '/', expires: -1 },
        ],
        close: async () => {
          closed = true
        },
        isClosed: () => false,
      }
    },
    validate: async (header) => ({ ok: header.includes('hmac%20wk'), meta: { tenantId: 't-wk' } }),
  })
  assert.strictEqual(receivedEngine, 'webkit')
  assert.strictEqual(closed, true)
  assert.strictEqual(result.ok, true)
  assert.strictEqual(result.meta.tenantId, 't-wk')
  assert.ok(result.cookie.includes('ALIPAYJSESSIONID=S-WK'))
})

test('AC-33: 默认浏览器为 Chromium 系时走 method=auto (engine=cdp) 并显式传入默认浏览器路径', async () => {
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
    let seen = null
    const fakeSignIn = async ({ browserPath, engine, validate, timeoutMs }) => {
      seen = { browserPath, engine }
      assert.ok(typeof validate === 'function')
      assert.ok(timeoutMs > 0)
      const verdict = await validate('authorization=hmac%20demo; ALIPAYJSESSIONID=S')
      return { ok: true, cookie: 'authorization=hmac%20demo; ALIPAYJSESSIONID=S', meta: verdict.meta }
    }
    const method = _internal.makeBrowserMethod({
      signIn: fakeSignIn,
      detectBrowser: () => ({
        supported: true,
        engine: 'cdp',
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
    assert.deepStrictEqual(seen, {
      browserPath: '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      engine: 'cdp',
    })
    assert.strictEqual(r.type, 'success')
    assert.strictEqual(r.key, 'K')
    assert.strictEqual(r.access, 'K')
    assert.strictEqual(r.accountId, 'alice')
    assert.strictEqual(r.uid, 't-9')
    assert.strictEqual(r.metadata.cookie, 'authorization=hmac%20demo; ALIPAYJSESSIONID=S')
    assert.strictEqual(r.metadata.tenantId, 't-9')
    assert.ok(!('email' in r.metadata), 'loginName 不是邮箱，不应写入 metadata.email')
    assert.strictEqual(r.metadata.user, 'alice')
    assert.ok(calls.some((u) => u.includes('/v1/models?limit=1')))
    assert.ok(calls.some((u) => u.includes('/credit/plan/overview')))
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('AC-33f: 默认浏览器为 macOS Safari 时走 method=auto (engine=webkit) 自动读取 Cookie，绝不启动 Chrome', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/v1/models?limit=1')) return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 })
    if (u.includes('/onexapi/common/spi/userInfo'))
      return new Response(JSON.stringify({ success: true, data: { tenantId: 't-safari', nickName: 'Ada' } }), { status: 200 })
    if (u.includes('/credit/plan/overview'))
      return new Response(JSON.stringify({ success: true, data: { totalRemainingCredit: 500, totalCredit: 1000 } }), { status: 200 })
    throw new Error('unexpected fetch ' + u)
  }
  try {
    let seen = null
    const method = _internal.makeBrowserMethod({
      signIn: async ({ browserPath, engine, validate }) => {
        seen = { browserPath, engine }
        const verdict = await validate('authorization=hmac%20wk; ALIPAYJSESSIONID=SWK')
        return { ok: true, cookie: 'authorization=hmac%20wk; ALIPAYJSESSIONID=SWK', meta: verdict.meta }
      },
      detectBrowser: () => ({
        supported: true,
        engine: 'webkit',
        executable: '/usr/bin/osascript',
        name: 'Safari',
        id: 'com.apple.safari',
      }),
    })
    const flow = method.authorize({ apiKey: 'K-SAFARI' })
    assert.strictEqual(flow.method, 'auto')
    assert.strictEqual(flow.opened, true)
    assert.ok(flow.instructions.includes('WebKit'))
    assert.ok(flow.instructions.includes('Safari'))
    const r = await flow.callback('', {})
    assert.deepStrictEqual(seen, { browserPath: '/usr/bin/osascript', engine: 'webkit' })
    assert.strictEqual(r.type, 'success')
    assert.strictEqual(r.accountId, 'Ada')
    assert.strictEqual(r.uid, 't-safari')
    assert.ok(!('email' in r.metadata), '仅昵称时 metadata.email 应缺省')
    assert.strictEqual(r.metadata.tenantId, 't-safari')
    assert.strictEqual(r.metadata.user, 'Ada')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('AC-33f: 默认浏览器为 Firefox 时走 method=auto (engine=bidi) 自动读取 Cookie', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/v1/models?limit=1')) return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 })
    if (u.includes('/onexapi/common/spi/userInfo'))
      return new Response(JSON.stringify({ success: true, data: { tenantId: 't-ff', nickName: 'Fox', email: 'fox@example.com' } }), { status: 200 })
    if (u.includes('/credit/plan/overview'))
      return new Response(JSON.stringify({ success: true, data: { totalRemainingCredit: 500, totalCredit: 1000 } }), { status: 200 })
    throw new Error('unexpected fetch ' + u)
  }
  try {
    let seen = null
    const method = _internal.makeBrowserMethod({
      signIn: async ({ browserPath, engine, validate }) => {
        seen = { browserPath, engine }
        const verdict = await validate('authorization=hmac%20ff; ALIPAYJSESSIONID=SFF')
        return { ok: true, cookie: 'authorization=hmac%20ff; ALIPAYJSESSIONID=SFF', meta: verdict.meta }
      },
      detectBrowser: () => ({
        supported: true,
        engine: 'bidi',
        executable: '/Applications/Firefox.app/Contents/MacOS/firefox',
        name: 'Firefox',
        id: 'org.mozilla.firefox',
      }),
    })
    const flow = method.authorize({ apiKey: 'K-FF' })
    assert.strictEqual(flow.method, 'auto')
    assert.ok(flow.instructions.includes('WebDriver BiDi'))
    const r = await flow.callback('', {})
    assert.deepStrictEqual(seen, { browserPath: '/Applications/Firefox.app/Contents/MacOS/firefox', engine: 'bidi' })
    assert.strictEqual(r.type, 'success')
    assert.strictEqual(r.accountId, 'f***@example.com')
    assert.strictEqual(r.uid, 't-ff')
    assert.strictEqual(r.metadata.email, 'f***@example.com')
    assert.strictEqual(r.metadata.user, 'Fox')
    assert.strictEqual(r.metadata.tenantId, 't-ff')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('AC-33d: 默认浏览器不支持自动捕获（如 Arc）时降级为 method=code 打开默认浏览器且绝不启动 Chrome', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/v1/models?limit=1')) return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 })
    if (u.includes('/onexapi/common/spi/userInfo'))
      return new Response(JSON.stringify({ success: true, data: { tenantId: 't-arc', nickName: 'Ada' } }), { status: 200 })
    throw new Error('unexpected fetch ' + u)
  }
  try {
    let launched = false
    const method = _internal.makeBrowserMethod({
      signIn: async () => {
        launched = true
        return { ok: true, cookie: 'x', meta: {} }
      },
      detectBrowser: () => ({
        supported: false,
        engine: 'manual',
        executable: null,
        name: 'Arc',
        id: 'company.thebrowser.browser',
      }),
    })
    const flow = method.authorize({ apiKey: 'K-ARC' })
    assert.strictEqual(flow.method, 'code')
    assert.strictEqual(flow.url, LOGIN_PAGE_URL)
    assert.ok(flow.instructions.includes('Arc'))
    assert.ok(flow.instructions.includes('maas.antdigital.com'))

    const r = await flow.callback('Cookie: authorization=hmac%20demo; ALIPAYJSESSIONID=S')
    assert.strictEqual(launched, false, '不支持自动捕获的默认浏览器绝不应启动 Chrome')
    assert.strictEqual(r.type, 'success')
    assert.strictEqual(r.key, 'K-ARC')
    assert.strictEqual(r.access, 'K-ARC')
    assert.strictEqual(r.accountId, 'Ada')
    assert.strictEqual(r.uid, 't-arc')
    assert.ok(!('email' in r.metadata), '仅昵称时 metadata.email 应缺省')
    assert.strictEqual(r.metadata.cookie, 'authorization=hmac%20demo; ALIPAYJSESSIONID=S')
    assert.strictEqual(r.metadata.tenantId, 't-arc')
    assert.strictEqual(r.metadata.user, 'Ada')

    const bad = await flow.callback('   ')
    assert.strictEqual(bad.type, 'failed')
    assert.ok(!bad.error.includes('K-ARC'))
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
        engine: 'cdp',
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
        engine: 'webkit',
        executable: '/usr/bin/osascript',
        name: 'Safari',
        id: 'com.apple.safari',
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

test('AC-33g: findInstalledChromium 仅在存在对应可执行文件时返回 CDP 回退候选', () => {
  const hit = findInstalledChromium({
    os: 'darwin',
    home: '/Users/demo',
    exists: (p) => p === '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  })
  assert.deepStrictEqual(hit, {
    supported: true,
    engine: 'cdp',
    executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    name: 'Microsoft Edge',
    id: 'fallback-cdp',
  })
  assert.strictEqual(
    findInstalledChromium({ os: 'darwin', home: '/Users/demo', exists: () => false }),
    null,
  )
})

test('AC-33g: 默认浏览器探测失败但存在已安装 Chromium 候选→回退 CDP auto，且文案不自称系统默认浏览器', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/v1/models?limit=1')) return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 })
    if (u.includes('/onexapi/common/spi/userInfo'))
      return new Response(JSON.stringify({ success: true, data: { tenantId: 't-fb', nickName: 'Ada' } }), { status: 200 })
    if (u.includes('/credit/plan/overview'))
      return new Response(JSON.stringify({ success: true, data: { totalRemainingCredit: 500, totalCredit: 1000 } }), { status: 200 })
    throw new Error('unexpected fetch ' + u)
  }
  try {
    const fallback = {
      supported: true,
      engine: 'cdp',
      executable: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      name: 'Microsoft Edge',
      id: 'fallback-cdp',
    }
    let fallbackCalls = 0
    let seen = null
    const method = _internal.makeBrowserMethod({
      detectBrowser: () => null,
      fallbackBrowser: () => {
        fallbackCalls++
        return fallback
      },
      signIn: async ({ browserPath, engine, validate }) => {
        seen = { browserPath, engine }
        const verdict = await validate('authorization=hmac%20fbtest; ALIPAYJSESSIONID=FBFB')
        return { ok: true, cookie: 'authorization=hmac%20fbtest; ALIPAYJSESSIONID=FBFB', meta: verdict.meta }
      },
    })
    const flow = method.authorize({ apiKey: 'K-FB' })
    assert.strictEqual(fallbackCalls, 1)
    assert.strictEqual(flow.method, 'auto')
    assert.strictEqual(flow.opened, true)
    assert.ok(flow.instructions.includes('未能识别系统默认浏览器'))
    assert.ok(flow.instructions.includes('Microsoft Edge'))
    assert.ok(!flow.instructions.includes('将使用你的系统默认浏览器'), '回退文案不得自称系统默认浏览器')
    const r = await flow.callback('', {})
    assert.deepStrictEqual(seen, { browserPath: fallback.executable, engine: 'cdp' })
    assert.strictEqual(r.type, 'success')
    assert.strictEqual(r.accountId, 'Ada')
    assert.strictEqual(r.uid, 't-fb')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('AC-33g: 默认浏览器探测失败且无候选→method=code，文案准确不出现“系统默认浏览器为 系统默认浏览器”', () => {
  let fallbackCalls = 0
  const method = _internal.makeBrowserMethod({
    detectBrowser: () => {
      throw new Error('detect failed')
    },
    fallbackBrowser: () => {
      fallbackCalls++
      return null
    },
    signIn: async () => {
      throw new Error('must not launch browser when no candidate')
    },
  })
  const flow = method.authorize({ apiKey: 'K-NONE' })
  assert.strictEqual(fallbackCalls, 1)
  assert.strictEqual(flow.method, 'code')
  assert.strictEqual(flow.url, LOGIN_PAGE_URL)
  assert.ok(flow.instructions.includes('未能识别系统默认浏览器'))
  assert.ok(flow.instructions.includes('未找到可自动捕获 Cookie 的 Chromium 系浏览器'))
  assert.ok(!flow.instructions.includes('检测到系统默认浏览器为 系统默认浏览器'))
})

test('AC-33d2: 明确不支持的默认浏览器（Arc）不调用 Chromium 候选回退，保持 method=code', async () => {
  let fallbackCalls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('/v1/models?limit=1')) return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), { status: 200 })
    if (u.includes('/onexapi/common/spi/userInfo'))
      return new Response(JSON.stringify({ success: true, data: { tenantId: 't-arc2', nickName: 'Ada' } }), { status: 200 })
    throw new Error('unexpected fetch ' + u)
  }
  try {
    const method = _internal.makeBrowserMethod({
      detectBrowser: () => ({
        supported: false,
        engine: 'manual',
        executable: null,
        name: 'Arc',
        id: 'company.thebrowser.browser',
      }),
      fallbackBrowser: () => {
        fallbackCalls++
        return { supported: true, engine: 'cdp', executable: '/fake/chrome', name: 'Google Chrome' }
      },
      signIn: async () => {
        throw new Error('must not launch any browser')
      },
    })
    const flow = method.authorize({ apiKey: 'K-ARC2' })
    assert.strictEqual(fallbackCalls, 0, '已知不支持的默认浏览器不得偷偷回退 Chromium')
    assert.strictEqual(flow.method, 'code')
    assert.ok(flow.instructions.includes('Arc'))
    const r = await flow.callback('authorization=hmac%20arc; ALIPAYJSESSIONID=ARC')
    assert.strictEqual(r.type, 'success')
    assert.strictEqual(r.accountId, 'Ada')
    assert.strictEqual(r.uid, 't-arc2')
    assert.ok(!('email' in r.metadata))
  } finally {
    globalThis.fetch = originalFetch
  }
})
