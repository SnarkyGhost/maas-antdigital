// Magpie / OpenCode provider plugin for AntDigital MaaS (蚂蚁数科 MaaS).
// Zero-dependency single-file implementation; all endpoints are constants, no local state.

import pkg from './package.json' with { type: 'json' }
import { ICON } from './icon.mjs'
import {
  DEFAULT_LOGIN_TIMEOUT_MS as BROWSER_LOGIN_TIMEOUT_MS,
  LOGIN_PAGE_URL,
  detectDefaultBrowser,
  findInstalledChromium,
  signInWithBrowser,
} from './browser-login.mjs'

const ID = 'maas-antdigital'
const DISPLAY_NAME = 'Maas AntDigital'
const NPM = '@ai-sdk/openai-compatible'
const CHAT_BASE = 'https://maas-api.antdigital.com/v1'
const CONSOLE_BASE = 'https://maas.antdigital.com'
const MODELS_URL = CHAT_BASE + '/models?limit=100'
const LOGIN_MODELS_URL = CHAT_BASE + '/models?limit=1'
const USER_INFO_PATH = '/onexapi/common/spi/userInfo'
const SOURCE = 'maas-antdigital/' + pkg.version
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const REFERER = CONSOLE_BASE + '/'
const TIMEOUT = 20000
const USAGE_TIMEOUT = 30000
const MAX_BODY = 1 << 20
const DEFAULT_CONTEXT = 128000
const DEFAULT_OUTPUT = 32000

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

const text = (v) => (typeof v === 'string' ? v.trim() : '')

const num = (v) => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string') {
    const s = v.trim()
    if (/^-?\d+(\.\d+)?$/.test(s)) {
      const n = Number(s)
      return Number.isFinite(n) ? n : null
    }
  }
  return null
}

const normalizeApiKey = (v) => (typeof v === 'string' ? v.trim() : '')

const normalizeCookie = (v) => {
  if (typeof v !== 'string') return ''
  return v
    .trim()
    .replace(/^cookie\s*:\s*/i, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const scrub = (value, secrets = []) => {
  let out = value === null || value === undefined ? '' : String(value)
  const list = Array.isArray(secrets)
    ? secrets.filter((s) => typeof s === 'string' && s.length >= 4).sort((a, b) => b.length - a.length)
    : []
  for (const secret of list) {
    out = out.split(secret).join('[redacted]')
  }
  const pattern = /((?:authorization|ALIPAYJSESSIONID|sessionid|session|token|cookie)\s*[=:]\s*)[^\s;,]+/gi
  return out.replace(pattern, '$1[redacted]')
}

const isExpired = (status, body) => {
  if (status === 401 || status === 403) return true
  if (!isPlainObject(body) || body.success !== false) return false
  if (Number(body.errorCode) === 10002) return true
  if (typeof body.errorMsg === 'string' && /^forbidden$/i.test(body.errorMsg.trim())) return true
  if (typeof body.errorDetail === 'string' && /verifyUserSession failed/i.test(body.errorDetail)) return true
  return false
}

const findTenantId = (json) => {
  const seen = new Set()
  const walk = (v, depth) => {
    if (depth > 8 || v === null || typeof v !== 'object') return ''
    if (seen.has(v)) return ''
    seen.add(v)
    if (Array.isArray(v)) {
      for (const item of v) {
        const r = walk(item, depth + 1)
        if (r) return r
      }
      return ''
    }
    for (const [k, val] of Object.entries(v)) {
      if (/^tenantid$/i.test(k) && (typeof val === 'string' || typeof val === 'number')) {
        const s = String(val).trim()
        if (s) return s
      }
    }
    for (const val of Object.values(v)) {
      const r = walk(val, depth + 1)
      if (r) return r
    }
    return ''
  }
  return walk(json, 0)
}

const LABEL_KEYS = [
  'nickName',
  'nickname',
  'displayName',
  'name',
  'userName',
  'loginName',
  'loginId',
  'email',
  'mobile',
  'phone',
  'phoneNumber',
  'accountName',
  'loginAccount',
  'userAccount',
  'alipayLogonId',
  'logonId',
  'tenantName',
  'operatorName',
]

const findLabelValue = (json, key) => {
  const seen = new Set()
  const target = key.toLowerCase()
  const walk = (v, depth) => {
    if (depth > 8 || v === null || typeof v !== 'object') return ''
    if (seen.has(v)) return ''
    seen.add(v)
    if (Array.isArray(v)) {
      for (const item of v) {
        const r = walk(item, depth + 1)
        if (r) return r
      }
      return ''
    }
    for (const [k, val] of Object.entries(v)) {
      if (k.toLowerCase() === target && typeof val === 'string' && val.trim()) return val
    }
    for (const val of Object.values(v)) {
      const r = walk(val, depth + 1)
      if (r) return r
    }
    return ''
  }
  return walk(json, 0)
}

const maskLabel = (raw) => {
  const s = String(raw).trim()
  if (!s) return ''
  if (s.includes('@')) {
    const at = s.indexOf('@')
    const local = s.slice(0, at)
    const domain = s.slice(at + 1)
    return (local ? local[0] : '') + '***@' + domain
  }
  const digits = s.replace(/[\s-]/g, '').replace(/^\+?86/, '')
  if (/^\d{7,}$/.test(digits)) return digits.slice(0, 3) + '****' + digits.slice(-4)
  return s.slice(0, 40)
}

const maskedUserLabel = (json) => {
  for (const key of LABEL_KEYS) {
    const raw = findLabelValue(json, key)
    if (raw) {
      const masked = maskLabel(raw)
      if (masked) return masked
    }
  }
  return ''
}

const STABLE_ACCOUNT_KEYS = ['email', 'alipayLogonId', 'logonId', 'mobile', 'phone', 'phoneNumber']

const stableAccountLabel = (json) => {
  if (!json || typeof json !== 'object') return ''
  for (const key of STABLE_ACCOUNT_KEYS) {
    const raw = findLabelValue(json, key)
    if (!raw) continue
    const masked = maskLabel(raw)
    if (masked) return masked
  }
  return ''
}

const maskedEmail = (json) => {
  if (!json || typeof json !== 'object') return ''
  const raw = findLabelValue(json, 'email')
  return raw ? maskLabel(raw) : ''
}

const accountDisplayName = (json, user, tenantId) => {
  const stable = stableAccountLabel(json)
  if (stable) return stable
  const label = text(user)
  if (label) return label
  const tid = text(tenantId)
  if (!tid) return ''
  return tid.length <= 12 ? tid : 'AntDigital-' + tid.slice(-6)
}

const requiredValidator = (what) => (value) => {
  const s = typeof value === 'string' ? value.trim() : ''
  if (s) return undefined
  return `${what} is required. · 缺少${what}，请粘贴后再继续。`
}

const MSG_EXPIRED =
  'AntDigital MaaS: the console sign-in expired — sign in again with a fresh cookie from maas.antdigital.com. · AntDigital MaaS 控制台登录已失效，请重新登录 maas.antdigital.com 并粘贴新的 Cookie。'

const MSG_MISSING_KEY =
  'AntDigital MaaS: missing API Key. Paste the API Key from the console API Key page. · AntDigital MaaS 缺少 API Key，请粘贴控制台 API Key 页面复制的 API Key。'

const MSG_MISSING_COOKIE =
  'AntDigital MaaS: missing console Cookie. Copy the whole Cookie request header from the browser after signing in to maas.antdigital.com. · AntDigital MaaS 缺少控制台 Cookie，请在浏览器登录 maas.antdigital.com 后复制完整 Cookie 请求头。'

const msgBadKey = (status) =>
  `AntDigital MaaS: the API Key was rejected (HTTP ${status}). Check the key on the console API Key page. · AntDigital MaaS API Key 被拒绝（HTTP ${status}），请检查并重新粘贴有效的 API Key。`

const MSG_CONSOLE_NETWORK =
  'AntDigital MaaS: could not reach the console to verify the Cookie (network error). Check your connection and try again. · AntDigital MaaS 无法连接控制台校验 Cookie（网络错误），请检查网络后重试。'

const msgConsoleStatus = (status) =>
  `AntDigital MaaS: the console Cookie check failed (HTTP ${status}). Try again later. · AntDigital MaaS 控制台 Cookie 校验失败（HTTP ${status}），请稍后重试。`

const MSG_CONSOLE_UNREADABLE =
  'AntDigital MaaS: the console Cookie check returned an unreadable response. · AntDigital MaaS 控制台 Cookie 校验返回了无法解析的响应。'

const MSG_NO_TENANT =
  'AntDigital MaaS: the console profile returned no tenant id. Make sure you are signed in to the right console account. · AntDigital MaaS 控制台用户信息未包含 tenantId，请确认登录了正确的控制台账号。'

const MSG_BROWSER_LOGIN_FAILED =
  'AntDigital MaaS: browser sign-in did not produce a valid console login. Try again, or use the manual Cookie method. · AntDigital MaaS 浏览器登录未取得有效的控制台登录态，请重试或改用手动粘贴 Cookie。'

const MSG_BROWSER_LOGIN_CANCELLED =
  'AntDigital MaaS: browser sign-in was cancelled (window closed). Try again, or use the manual Cookie method. · AntDigital MaaS 浏览器登录已取消（窗口被关闭），请重试或改用手动粘贴 Cookie。'

const MSG_BROWSER_LOGIN_TIMEOUT =
  'AntDigital MaaS: browser sign-in timed out. Try again, or use the manual Cookie method. · AntDigital MaaS 浏览器登录超时，请重试或改用手动粘贴 Cookie。'

const boundedError = (message, secrets) => scrub(message, secrets).slice(0, 300)

// fetch is read from globalThis at call time so tests/proxies can stub it.
const fetchJson = async (url, headers, timeoutMs) => {
  const init = { method: 'GET', headers }
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    init.signal = AbortSignal.timeout(timeoutMs)
  }
  try {
    const res = await globalThis.fetch(url, init)
    let body = null
    try {
      const raw = await res.text()
      if (raw && raw.length <= MAX_BODY) {
        try {
          body = JSON.parse(raw)
        } catch {
          body = null
        }
      }
    } catch {
      body = null
    }
    return { status: res.status, ok: Boolean(res.ok), body, networkError: false }
  } catch {
    return { status: 0, ok: false, body: null, networkError: true }
  }
}

const authorize = async (inputs) => {
  const rawApiKey = inputs && typeof inputs === 'object' ? inputs.apiKey : ''
  const rawCookie = inputs && typeof inputs === 'object' ? inputs.cookie : ''
  const apiKey = normalizeApiKey(rawApiKey)
  const cookie = normalizeCookie(rawCookie)
  if (!apiKey) return { type: 'failed', error: boundedError(MSG_MISSING_KEY, [cookie, apiKey]) }
  if (!cookie) return { type: 'failed', error: boundedError(MSG_MISSING_COOKIE, [cookie, apiKey]) }

  const keyCheck = await fetchJson(
    LOGIN_MODELS_URL,
    { accept: 'application/json', authorization: 'Bearer ' + apiKey, 'user-agent': SOURCE },
    TIMEOUT,
  )
  if (keyCheck.status === 401 || keyCheck.status === 403) {
    return { type: 'failed', error: boundedError(msgBadKey(keyCheck.status), [cookie, apiKey]) }
  }

  const info = await fetchJson(
    CONSOLE_BASE + USER_INFO_PATH,
    { accept: 'application/json', cookie, referer: REFERER, 'user-agent': BROWSER_UA },
    TIMEOUT,
  )
  if (info.networkError) {
    return { type: 'failed', error: boundedError(MSG_CONSOLE_NETWORK, [cookie, apiKey]) }
  }
  if (isExpired(info.status, info.body)) {
    return { type: 'failed', error: boundedError(MSG_EXPIRED, [cookie, apiKey]) }
  }
  if (!info.ok) {
    return { type: 'failed', error: boundedError(msgConsoleStatus(info.status), [cookie, apiKey]) }
  }
  if (info.body === null) {
    return { type: 'failed', error: boundedError(MSG_CONSOLE_UNREADABLE, [cookie, apiKey]) }
  }
  const tenantId = findTenantId(info.body)
  if (!tenantId) return { type: 'failed', error: boundedError(MSG_NO_TENANT, [cookie, apiKey]) }
  const user = maskedUserLabel(info.body)
  const accountId = accountDisplayName(info.body, user, tenantId)
  const email = maskedEmail(info.body)
  const metadata = { cookie, tenantId, ...(email ? { email } : {}) }
  if (user) metadata.user = user
  return { type: 'success', key: apiKey, accountId, uid: tenantId, metadata }
}

const loginMethod = {
  type: 'api',
  label: 'AntDigital MaaS (API Key + 手动粘贴 Cookie，备用)',
  prompts: [
    {
      type: 'password',
      key: 'apiKey',
      message: 'AntDigital MaaS API Key (console API Key page). · 粘贴 AntDigital MaaS API Key。',
      placeholder: '<your MaaS API Key>',
      validate: requiredValidator('API Key'),
    },
    {
      type: 'password',
      key: 'cookie',
      message:
        'Console Cookie for maas.antdigital.com (copy the full Cookie request header from your browser DevTools). · 粘贴控制台完整 Cookie 请求头。',
      placeholder: '<paste the whole Cookie header>',
      validate: requiredValidator('Cookie'),
    },
  ],
  authorize,
}

const browserAuthorizeFlow = (inputs, deps = {}) => {
  const apiKey = normalizeApiKey(inputs && typeof inputs === 'object' ? inputs.apiKey : '')
  if (!apiKey) return { type: 'failed', error: boundedError(MSG_MISSING_KEY, [apiKey]) }

  const signIn = typeof deps === 'function' ? deps : deps.signIn || signInWithBrowser
  const detectBrowser =
    typeof deps === 'function'
      ? detectDefaultBrowser
      : typeof deps.detectBrowser === 'function'
        ? deps.detectBrowser
        : detectDefaultBrowser
  const fallbackBrowser =
    typeof deps === 'function'
      ? findInstalledChromium
      : deps && typeof deps.fallbackBrowser === 'function'
        ? deps.fallbackBrowser
        : findInstalledChromium

  let detected = null
  try {
    detected = detectBrowser()
  } catch {
    detected = null
  }
  const detectionFailed = !detected
  if (detectionFailed) {
    try {
      detected = fallbackBrowser()
    } catch {
      detected = null
    }
  }

  // Fallback only when detection failed or the detected browser cannot provide
  // isolated automatic cookie capture (e.g. Arc/Dia).
  if (!detected || !detected.supported || !detected.executable) {
    const detectedName = detected && detected.name ? detected.name : ''
    const manualCallback = async (code) => {
      const res = await authorize({ apiKey, cookie: code })
      if (res.type !== 'success') return res
      return {
        type: 'success',
        key: res.key,
        access: res.key,
        apiKey: res.key,
        accountId: res.accountId,
        uid: res.uid,
        metadata: res.metadata,
      }
    }
    if (detectionFailed) {
      return {
        url: LOGIN_PAGE_URL,
        method: 'code',
        instructions:
          `Could not detect the system default browser, and no installed Chromium-family browser was found for automatic cookie capture. Open ${LOGIN_PAGE_URL} in your default browser, sign in, open DevTools → Network, copy the full Cookie request header from any console request, and paste it below.\n` +
          `未能识别系统默认浏览器，也未找到可自动捕获 Cookie 的 Chromium 系浏览器。请用系统默认浏览器打开 ${LOGIN_PAGE_URL} 登录，打开开发者工具 → 网络（Network），复制任意控制台请求的完整 Cookie 请求头并粘贴到下方输入框。`,
        callback: manualCallback,
      }
    }
    const label = detectedName || '当前默认浏览器'
    const labelEn = detectedName || 'your default browser'
    const namedZh = detectedName
      ? `检测到系统默认浏览器为 ${label}（不支持自动隔离读取 Cookie）`
      : '当前默认浏览器不支持自动隔离读取 Cookie'
    return {
      url: LOGIN_PAGE_URL,
      method: 'code',
      instructions:
        `Opening ${LOGIN_PAGE_URL} in ${labelEn} (does not support automatic isolated cookie capture). Sign in there (or reuse an existing session), open DevTools → Network, copy the full Cookie request header from any console request, and paste it below.\n` +
        `${namedZh}，已直接用你的默认浏览器打开蚂蚁数科控制台（${LOGIN_PAGE_URL}），不会强制启动 Google Chrome。请在默认浏览器中完成登录（已登录可直接复用），打开开发者工具 → 网络（Network），复制任意控制台请求的完整 Cookie 请求头并粘贴到下方输入框。`,
      callback: manualCallback,
    }
  }

  const engine = detected.engine || 'cdp'
  const browserName = detected.name || 'Chromium browser'
  const fallbackInstructions =
    `Could not detect the system default browser. Falling back to your installed ${browserName} in an isolated temporary profile to open the AntDigital console — sign in there (Alipay scan / password / SMS as prompted); the plugin reads only the maas.antdigital.com console Cookie, validates it, then closes the window. No password is read or stored. The window waits up to 5 minutes.\n` +
    `未能识别系统默认浏览器，已回退到已安装的 ${browserName} 隔离临时窗口并打开蚂蚁数科控制台，请在里面完成登录（支付宝扫码/账号密码/短信均可）。插件只读取 maas.antdigital.com 的控制台 Cookie 并校验，成功后自动关闭窗口；不读取密码，最长等待 5 分钟。`
  const normalInstructions =
    engine === 'webkit'
      ? `A native macOS WebKit window (same engine as ${browserName}, non-persistent in-memory session) opens on the AntDigital console — sign in there (Alipay scan / password / SMS as prompted); the plugin reads only the maas.antdigital.com console Cookie, validates it against the console API, then closes the window. No password is read or stored, daily Safari data is untouched, and Google Chrome is not launched. The window waits up to 5 minutes.\n` +
        `将打开 macOS 原生 WebKit 独立登录窗口（与你的默认浏览器 ${browserName} 同源内核，纯内存无痕会话，不会启动 Google Chrome）并加载蚂蚁数科控制台，请在里面完成登录（支付宝扫码/账号密码/短信均可）。插件只读取 maas.antdigital.com 的控制台 Cookie 并校验，成功后自动关闭窗口；不读取密码、不碰日常 Safari 数据，最长等待 5 分钟。`
      : engine === 'bidi'
        ? `A private ${browserName} window (your system default browser) opens on the AntDigital console — sign in there (Alipay scan / password / SMS as prompted); the plugin reads only the maas.antdigital.com console Cookie over WebDriver BiDi, validates it against the console API, then closes the window. No password is read or stored. The window waits up to 5 minutes.\n` +
          `将使用你的系统默认浏览器（${browserName}）弹出独立窗口并打开蚂蚁数科控制台，请在里面完成登录（支付宝扫码/账号密码/短信均可）。插件通过 WebDriver BiDi 只读取 maas.antdigital.com 的控制台 Cookie 并校验，成功后自动关闭窗口；不读取密码，最长等待 5 分钟。`
        : `A private ${browserName} window (your system default browser) opens on the AntDigital console — sign in there (Alipay scan / password / SMS as prompted); the plugin reads only the maas.antdigital.com console Cookie, validates it against the console API, then closes the window. No password is read or stored. The window waits up to 5 minutes.\n` +
          `将使用你的系统默认浏览器（${browserName}）弹出独立窗口并打开蚂蚁数科控制台，请在里面完成登录（支付宝扫码/账号密码/短信均可）。插件只读取 maas.antdigital.com 的控制台 Cookie 并校验，成功后自动关闭窗口；不读取密码，最长等待 5 分钟。`
  const instructions = detectionFailed ? fallbackInstructions : normalInstructions

  return {
    url: '',
    opened: true,
    method: 'auto',
    instructions,
    async callback(_code, ctx = {}) {
      const signal = ctx && ctx.signal
      const keyCheck = await fetchJson(
        LOGIN_MODELS_URL,
        { accept: 'application/json', authorization: 'Bearer ' + apiKey, 'user-agent': SOURCE },
        TIMEOUT,
      )
      if (keyCheck.status === 401 || keyCheck.status === 403) {
        return { type: 'failed', error: boundedError(msgBadKey(keyCheck.status), [apiKey]) }
      }
      if (keyCheck.networkError) {
        return {
          type: 'failed',
          error: MSG_CONSOLE_NETWORK,
        }
      }
      try {
        const res = await signIn({
          browserPath: detected.executable,
          engine,
          signal,
          timeoutMs: BROWSER_LOGIN_TIMEOUT_MS,
          validate: async (cookie) => {
            const info = await fetchJson(CONSOLE_BASE + USER_INFO_PATH, consoleHeaders(cookie), TIMEOUT)
            if (info.networkError || !info.ok || info.body === null) return { ok: false }
            const tenantId = findTenantId(info.body)
            if (!tenantId) return { ok: false }
            const base = CONSOLE_BASE + '/api/v1/tenants/' + encodeURIComponent(tenantId)
            const ov = await fetchJson(base + '/credit/plan/overview', consoleHeaders(cookie), USAGE_TIMEOUT)
            if (ov.networkError || !ov.ok) return { ok: false }
            const meta = { tenantId }
            const user = maskedUserLabel(info.body)
            const accountId = accountDisplayName(info.body, user, tenantId)
            const email = maskedEmail(info.body)
            if (user) meta.user = user
            if (accountId) meta.accountId = accountId
            if (email) meta.email = email
            return { ok: true, meta }
          },
        })
        if (!res || !res.ok || typeof res.cookie !== 'string' || !res.cookie) {
          return { type: 'failed', error: boundedError(MSG_BROWSER_LOGIN_FAILED, [apiKey]) }
        }
        const meta = res.meta && typeof res.meta === 'object' ? res.meta : {}
        const tenantId = typeof meta.tenantId === 'string' ? meta.tenantId.trim() : ''
        if (!tenantId) return { type: 'failed', error: boundedError(MSG_NO_TENANT, [apiKey, res.cookie]) }
        const user = meta.user ? String(meta.user).trim() : ''
        const accountId = text(meta.accountId) || accountDisplayName(null, user, tenantId)
        const email = text(meta.email)
        const metadata = { cookie: res.cookie, tenantId, ...(email ? { email } : {}) }
        if (user) metadata.user = user
        return { type: 'success', key: apiKey, access: apiKey, apiKey, accountId, uid: tenantId, metadata }
      } catch (e) {
        const message =
          e && e.cancelled
            ? MSG_BROWSER_LOGIN_CANCELLED
            : e && e.timeout
              ? MSG_BROWSER_LOGIN_TIMEOUT
              : e && e.message
                ? e.message
                : MSG_BROWSER_LOGIN_FAILED
        return { type: 'failed', error: boundedError(message, [apiKey]) }
      }
    },
  }
}

const makeBrowserMethod = (deps = {}) => ({
  type: 'oauth',
  id: 'browser',
  label: 'API Key + 默认浏览器登录控制台（推荐）',
  prompts: [
    {
      type: 'password',
      key: 'apiKey',
      message: 'AntDigital MaaS API Key (console API Key page). · 粘贴 AntDigital MaaS API Key。',
      placeholder: '<your MaaS API Key>',
      validate: requiredValidator('API Key'),
    },
  ],
  authorize: (inputs) => browserAuthorizeFlow(inputs, deps),
})

const config = async (cfg) => {
  if (!cfg || typeof cfg !== 'object') return
  if (!cfg.provider || typeof cfg.provider !== 'object') cfg.provider = {}
  if (!(ID in cfg.provider)) {
    cfg.provider[ID] = { name: DISPLAY_NAME, npm: NPM, api: CHAT_BASE, models: {} }
  }
}

const loader = async (getAuth) => {
  let auth = null
  try {
    auth = typeof getAuth === 'function' ? await getAuth() : null
  } catch {
    auth = null
  }
  const key = normalizeApiKey(auth && auth.key)
  return key ? { baseURL: CHAT_BASE, apiKey: key } : {}
}

const fmtNum = (n) => {
  if (typeof n !== 'number' || !Number.isFinite(n)) return ''
  return String(Math.round(n * 100) / 100)
}

const moneyText = (n) => (typeof n === 'number' && Number.isFinite(n) ? n.toFixed(2) : '')

const formatMoney = (balance, currencyValue) => {
  const amount = num(balance)
  if (amount === null) return null
  const code = currencyValue === null || currencyValue === undefined ? '' : String(currencyValue).trim()
  if (code === '' || code === '156') {
    return { balance: amount, text: '¥' + moneyText(amount), unit: 'CNY' }
  }
  if (code === '840') {
    return { balance: amount, text: '$' + moneyText(amount), unit: 'USD' }
  }
  return { balance: amount, text: moneyText(amount) + ' ' + code, unit: code }
}

const parseTime = (v) => {
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return null
    return v < 1e11 ? v * 1000 : v
  }
  if (typeof v === 'string') {
    const s = v.trim()
    if (!s) return null
    const ms = Date.parse(s)
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

const packageList = (packages) => {
  const d = packages && typeof packages === 'object' ? packages.data : undefined
  if (Array.isArray(d)) return d
  if (isPlainObject(d)) {
    for (const k of ['list', 'records', 'packages']) {
      if (Array.isArray(d[k])) return d[k]
    }
  }
  if (Array.isArray(packages)) return packages
  return []
}

const earliestExpiry = (packages, data, now) => {
  let bestMs = null
  let bestCredits = null
  const consider = (ms, credits) => {
    if (bestMs === null || ms < bestMs) {
      bestMs = ms
      bestCredits = credits
    }
  }
  for (const p of packageList(packages)) {
    if (!isPlainObject(p)) continue
    const rem = num(p.remainingCredit)
    const at = parseTime(p.expireTime)
    if (rem !== null && rem > 0 && at !== null) consider(at, rem)
  }
  if (bestMs !== null) return { at: new Date(bestMs).toISOString(), credits: bestCredits }
  const active = isPlainObject(data) && Array.isArray(data.activePackages) ? data.activePackages : []
  for (const p of active) {
    if (!isPlainObject(p)) continue
    const rem = num(p.remainingCredit)
    const days = num(p.expireDays)
    if (rem !== null && rem > 0 && days !== null && days > 0) consider(now + days * 86400000, rem)
  }
  if (bestMs !== null) return { at: new Date(bestMs).toISOString(), credits: bestCredits }
  const days = isPlainObject(data) ? num(data.nearestExpireDays) : null
  if (days !== null && days > 0) return { at: new Date(now + days * 86400000).toISOString(), credits: null }
  return { at: null, credits: null }
}

const usageError = (message) => ({ windows: [], error: message, signIn: 'kept' })

const buildUsage = ({ overview, packages = null, balance = null, user = '', now = Date.now() } = {}) => {
  const data = isPlainObject(overview) && isPlainObject(overview.data) ? overview.data : null
  if (!data) {
    return usageError(
      'AntDigital MaaS usage: unexpected overview response shape (missing data). · AntDigital MaaS 额度接口返回格式异常（缺少 data）。',
    )
  }
  const remaining = num(data.totalRemainingCredit)
  let consumed = num(data.totalConsumedCredit)
  let total = num(data.totalCredit)
  if (consumed === null && total !== null && remaining !== null) consumed = total - remaining
  if (total === null && consumed !== null && remaining !== null) total = consumed + remaining
  if (total === null || remaining === null || consumed === null) {
    return usageError(
      'AntDigital MaaS usage: unexpected overview response shape (missing credit numbers). · AntDigital MaaS 额度接口返回格式异常（缺少额度数值）。',
    )
  }
  const credits = { name: 'Credits' }
  if (total > 0) {
    credits.used = Math.max(0, Math.round((consumed / total) * 1000) / 10)
    credits.amount = consumed
    credits.limit = total
    credits.unit = 'credits'
  }
  credits.display = `${fmtNum(remaining)} / ${fmtNum(total)} credits left`
  const exp = earliestExpiry(packages, data, now)
  if (exp.at) credits.runsOutAt = exp.at
  if (exp.at && exp.credits !== null) credits.runsOut = exp.credits
  const windows = [credits]
  const balData = isPlainObject(balance) && isPlainObject(balance.data) ? balance.data : null
  if (balData) {
    const money = formatMoney(balData.balance, balData.currencyValue)
    if (money) {
      windows.push({ name: 'Balance', balance: money.balance, balanceText: money.text, unit: money.unit, aside: true })
    }
  }
  let plan = 'Token Plan for Agent'
  if (Array.isArray(data.activePackages)) {
    const first = data.activePackages[0]
    if (isPlainObject(first) && text(first.packageDisplayName)) plan = text(first.packageDisplayName)
  }
  const out = { plan }
  if (typeof user === 'string' && user.trim()) out.user = user.trim()
  if (exp.at) out.until = exp.at
  out.windows = windows
  out.signIn = 'kept'
  return out
}

const NON_CHAT_PATTERNS = [
  /embed/,
  /rerank/,
  /tts/,
  /asr/,
  /audio/,
  /image/,
  /video/,
  /t2i/,
  /t2v/,
  /i2v/,
  /r2v/,
  /decision/,
  /^happyhorse/,
  /^wan\d/,
  /^agentar_/,
]

const isNonChatModel = (id) => {
  if (typeof id !== 'string' || !id) return false
  const s = id.toLowerCase()
  return NON_CHAT_PATTERNS.some((re) => re.test(s))
}

const isVisionModel = (id) => typeof id === 'string' && /(^|[-_.])vl([-_.]|$)/i.test(id)

const positiveNum = (v) => {
  const n = num(v)
  return n !== null && n > 0 ? n : null
}

const modelFromRow = (row) => {
  const r = isPlainObject(row) ? row : {}
  const id = typeof r.id === 'string' ? r.id.trim() : ''
  const display = typeof r.display_name === 'string' ? r.display_name.trim() : ''
  const vl = isVisionModel(id)
  const created = typeof r.created_at === 'string' ? r.created_at : ''
  const dateMatch = /^(\d{4}-\d{2}-\d{2})/.exec(created)
  return {
    id,
    name: display || id,
    api: { id, url: CHAT_BASE, npm: NPM },
    status: 'active',
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: {
      context: positiveNum(r.max_input_tokens) ?? DEFAULT_CONTEXT,
      output: positiveNum(r.max_tokens) ?? DEFAULT_OUTPUT,
    },
    capabilities: {
      temperature: true,
      reasoning: false,
      attachment: vl,
      toolcall: true,
      input: { text: true, image: vl, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: dateMatch ? dateMatch[1] : '',
    variants: {},
  }
}

const modelsFromList = (body) => {
  const out = {}
  const list = isPlainObject(body) && Array.isArray(body.data) ? body.data : []
  for (const row of list) {
    if (!isPlainObject(row)) continue
    const id = typeof row.id === 'string' ? row.id.trim() : ''
    if (!id || isNonChatModel(id) || id in out) continue
    out[id] = modelFromRow({ ...row, id })
  }
  return out
}

const msgModelsRejected = (status) =>
  `AntDigital MaaS: the API Key was rejected (HTTP ${status}). Sign in again with a valid API key. · AntDigital MaaS API Key 被拒绝（HTTP ${status}），请重新登录并填写有效的 API Key。`

const models = async (provider, ctx) => {
  const prev = provider && typeof provider === 'object' && provider.models !== undefined ? provider.models : {}
  const key = normalizeApiKey(ctx && ctx.auth && ctx.auth.key)
  if (!key) return prev
  const headers = { accept: 'application/json', authorization: 'Bearer ' + key, 'user-agent': SOURCE }
  const collected = {}
  let url = MODELS_URL
  let failed = false
  for (let page = 0; page < 10; page++) {
    const res = await fetchJson(url, headers, TIMEOUT)
    if (res.status === 401 || res.status === 403) {
      throw Object.assign(new Error(scrub(msgModelsRejected(res.status), [key])), { signIn: 'expired' })
    }
    if (res.networkError || !res.ok || !isPlainObject(res.body) || !Array.isArray(res.body.data)) {
      failed = true
      break
    }
    for (const row of res.body.data) {
      if (!isPlainObject(row)) continue
      const id = typeof row.id === 'string' ? row.id.trim() : ''
      if (!id || isNonChatModel(id) || id in collected) continue
      collected[id] = modelFromRow({ ...row, id })
    }
    const hasMore = res.body.has_more === true
    const lastId = typeof res.body.last_id === 'string' ? res.body.last_id.trim() : ''
    if (!hasMore || !lastId) break
    url = MODELS_URL + '&after_id=' + encodeURIComponent(lastId)
  }
  if (failed) return prev
  return Object.keys(collected).length ? collected : prev
}

const MSG_USAGE_NO_COOKIE =
  'AntDigital MaaS usage: no console Cookie saved — sign in again with a fresh cookie. · AntDigital MaaS 未保存控制台 Cookie，请重新登录并粘贴新的 Cookie。'

const MSG_USAGE_UNREACHABLE =
  'AntDigital MaaS usage: could not reach the console (network error). · AntDigital MaaS 无法连接控制台获取额度（网络错误），请稍后重试。'

const MSG_USAGE_NO_TENANT =
  'AntDigital MaaS usage: the console profile returned no tenant id. · AntDigital MaaS 控制台用户信息未包含 tenantId。'

const msgUsageStatus = (status) =>
  `AntDigital MaaS usage: the console returned HTTP ${status}. · AntDigital MaaS 控制台接口返回 HTTP ${status}。`

const consoleHeaders = (cookie) => ({
  accept: 'application/json',
  cookie,
  referer: REFERER,
  'user-agent': BROWSER_UA,
})

const backfillAccountFields = async (authClient, fallbackAuth, ctx = {}) => {
  if (!authClient || typeof authClient.set !== 'function') return false
  const { tenantId, displayUser, infoBody, apiKey } = ctx
  const apply = async (stored) => {
    if (!isPlainObject(stored)) return false
    if (text(stored.accountId)) return false
    const sMeta = isPlainObject(stored.metadata) ? stored.metadata : {}
    const storedTenant = text(sMeta.tenantId) || text(tenantId)
    if (!storedTenant) return false
    const storedKey = normalizeApiKey(stored.key)
    const body = infoBody && storedKey && storedKey === apiKey ? infoBody : null
    const display = text(sMeta.user) || text(sMeta.email) || text(displayUser)
    const accountId = accountDisplayName(body, display, storedTenant)
    if (!accountId) return false
    const nextMeta = { ...sMeta }
    if (!text(nextMeta.tenantId)) nextMeta.tenantId = storedTenant
    if (!text(nextMeta.user) && display) nextMeta.user = display
    const nextAuth = { ...stored, accountId, metadata: nextMeta }
    if (!text(stored.uid)) nextAuth.uid = storedTenant
    await authClient.set({ path: { id: ID }, body: nextAuth })
    return true
  }
  try {
    if (typeof authClient.lock === 'function') {
      let ran = false
      await authClient.lock.call(authClient, { path: { id: ID } }, async (stored) => {
        ran = true
        await apply(stored)
      })
      if (ran) return true
    }
    return await apply(fallbackAuth)
  } catch {
    return false
  }
}

const makeUsage = (authClient) => async (getAuth) => {
  let auth = null
  try {
    auth = typeof getAuth === 'function' ? await getAuth() : null
  } catch {
    auth = null
  }
  const meta =
    auth && typeof auth === 'object' && auth.metadata && typeof auth.metadata === 'object' ? auth.metadata : {}
  const apiKey = normalizeApiKey(auth && auth.key)
  const cookie = typeof meta.cookie === 'string' ? meta.cookie.trim() : ''
  const secrets = [cookie, apiKey, typeof meta.tenantId === 'string' ? meta.tenantId : '']
  if (!cookie) {
    return { windows: [], error: boundedError(MSG_USAGE_NO_COOKIE, secrets), signIn: 'kept' }
  }
  let tenantId = typeof meta.tenantId === 'string' ? meta.tenantId.trim() : ''
  const hasAccountId = Boolean(auth && typeof auth.accountId === 'string' && auth.accountId.trim())
  let infoBody = null
  let user =
    (typeof meta.user === 'string' && meta.user.trim()) ||
    (typeof meta.email === 'string' && meta.email.trim()) ||
    (auth && typeof auth.accountId === 'string' && auth.accountId.trim()) ||
    ''

  if (!tenantId) {
    const info = await fetchJson(CONSOLE_BASE + USER_INFO_PATH, consoleHeaders(cookie), USAGE_TIMEOUT)
    if (isExpired(info.status, info.body)) {
      return { windows: [], error: boundedError(MSG_EXPIRED, secrets), signIn: 'expired' }
    }
    if (info.networkError) {
      return { windows: [], error: boundedError(MSG_USAGE_UNREACHABLE, secrets), signIn: 'kept' }
    }
    if (!info.ok) {
      return { windows: [], error: boundedError(msgUsageStatus(info.status), secrets), signIn: 'kept' }
    }
    infoBody = info.body
    tenantId = findTenantId(info.body)
    if (!user) user = maskedUserLabel(info.body)
    if (!tenantId) {
      return { windows: [], error: boundedError(MSG_USAGE_NO_TENANT, secrets), signIn: 'kept' }
    }
  }

  const base = CONSOLE_BASE + '/api/v1/tenants/' + encodeURIComponent(tenantId)
  const ov = await fetchJson(base + '/credit/plan/overview', consoleHeaders(cookie), USAGE_TIMEOUT)
  if (isExpired(ov.status, ov.body)) {
    return { windows: [], error: boundedError(MSG_EXPIRED, secrets), signIn: 'expired' }
  }
  if (ov.networkError) {
    return { windows: [], error: boundedError(MSG_USAGE_UNREACHABLE, secrets), signIn: 'kept' }
  }
  if (!ov.ok) {
    return { windows: [], error: boundedError(msgUsageStatus(ov.status), secrets), signIn: 'kept' }
  }
  const [pk, bal] = await Promise.all([
    fetchJson(base + '/credit/plan/packages', consoleHeaders(cookie), USAGE_TIMEOUT),
    fetchJson(base + '/balance', consoleHeaders(cookie), USAGE_TIMEOUT),
  ])
  const accountId = accountDisplayName(infoBody, user, tenantId)
  if (!hasAccountId && auth) {
    await backfillAccountFields(authClient, auth, { tenantId, displayUser: user, infoBody, apiKey })
  }
  const packagesBody = pk && pk.ok ? pk.body : null
  const balanceBody = bal && bal.ok ? bal.body : null
  return buildUsage({ overview: ov.body, packages: packagesBody, balance: balanceBody, user: user || accountId, now: Date.now() })
}

export const AntdigitalAuthPlugin = async (input) => ({
  config,
  auth: {
    provider: ID,
    icon: ICON,
    keysUrl: LOGIN_PAGE_URL,
    methods: [makeBrowserMethod(), loginMethod],
    loader,
    usage: makeUsage(input && input.client && input.client.auth),
  },
  provider: {
    id: ID,
    models,
  },
})

export const _internal = {
  ID,
  DISPLAY_NAME,
  NPM,
  CHAT_BASE,
  CONSOLE_BASE,
  MODELS_URL,
  DEFAULT_CONTEXT,
  DEFAULT_OUTPUT,
  normalizeApiKey,
  normalizeCookie,
  scrub,
  isExpired,
  findTenantId,
  maskedUserLabel,
  formatMoney,
  buildUsage,
  isNonChatModel,
  isVisionModel,
  modelFromRow,
  modelsFromList,
  ICON,
  browserAuthorizeFlow,
  makeBrowserMethod,
}
