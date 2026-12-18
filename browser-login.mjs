// Browser-based console sign-in for Maas Antdigital.
// Opens an isolated Chromium-family browser profile, lets the user sign in to
// maas.antdigital.com, reads the console cookies over the DevTools protocol and
// hands them back only after the caller validates them against the console API.
// No password is read or stored; the temporary browser profile is removed on exit.

import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, platform, tmpdir } from 'node:os'
import { join, parse as parsePath } from 'node:path'

export const LOGIN_PAGE_URL = 'https://maas.antdigital.com/console/apiKey'
export const DEFAULT_LOGIN_TIMEOUT_MS = 300000
const PORT_START = 9333
const PORT_TRIES = 30
const POLL_MS = 900
const COOKIE_SCOPE = 'antdigital.com'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Chromium-family browsers installed in the usual places for each OS.
 * Paths are derived from the runtime home/platform, never hard-coded per machine.
 */
export function browserCandidates() {
  const home = homedir()
  const os = platform()
  if (os === 'win32') {
    const root = parsePath(home).root
    const sys32 = join(root, 'Program Files')
    const sys32x86 = join(root, 'Program Files (x86)')
    const local = join(home, 'AppData', 'Local')
    return [
      join(sys32x86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(sys32, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(sys32, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(sys32x86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(local, 'Chromium', 'Application', 'chrome.exe'),
      join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    ]
  }
  if (os === 'darwin') {
    return [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      join(home, 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi',
    ]
  }
  return [
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/usr/bin/microsoft-edge-beta',
    '/opt/microsoft/msedge/microsoft-edge',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/opt/google/chrome/chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/brave-browser',
    '/usr/bin/vivaldi',
  ]
}

export function findBrowser() {
  for (const candidate of browserCandidates()) {
    if (candidate && existsSync(candidate)) return candidate
  }
  const names =
    platform() === 'win32'
      ? 'Microsoft Edge 或 Google Chrome'
      : platform() === 'darwin'
        ? 'Microsoft Edge、Google Chrome、Chromium、Brave 或 Vivaldi'
        : 'microsoft-edge、google-chrome、chromium、brave 或 vivaldi'
  throw new Error(
    `未找到 ${names}。请安装一个 Chromium 系浏览器后重试，或改用“手动粘贴 Cookie”登录。 · No Chromium-family browser (${names}) was found; install one or use the manual Cookie login.`,
  )
}

/**
 * Build a Cookie request header from CDP cookie objects (Storage.getCookies).
 * Keeps only cookies under antdigital.com (host-only or parent domain), drops
 * expired cookies, and keeps the most specific cookie per name (longer domain,
 * then longer path).
 */
export function cookieHeaderFrom(cookies) {
  const now = Date.now()
  const picked = new Map()
  for (const c of Array.isArray(cookies) ? cookies : []) {
    if (!c || typeof c.name !== 'string' || !c.name) continue
    const domain = String(c.domain || '').replace(/^\./, '').toLowerCase()
    if (!(domain === COOKIE_SCOPE || domain.endsWith('.' + COOKIE_SCOPE))) continue
    if (typeof c.expires === 'number' && c.expires > 0 && c.expires * 1000 <= now) continue
    const path = typeof c.path === 'string' && c.path ? c.path : '/'
    const score = domain.length * 1000 + path.length
    const prev = picked.get(c.name)
    if (!prev || score > prev.score) {
      picked.set(c.name, { name: c.name, value: String(c.value ?? ''), score })
    }
  }
  return [...picked.values()]
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .map((c) => c.name + '=' + c.value)
    .join('; ')
}

async function findFreePort(start = PORT_START) {
  for (let port = start; port < start + PORT_TRIES; port++) {
    let busy = false
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/version', {
        signal: AbortSignal.timeout(350),
      })
      busy = res.ok
    } catch {
      busy = false
    }
    if (!busy) return port
  }
  throw new Error('找不到空闲的浏览器调试端口。 · No free browser debugging port was found.')
}

async function waitDebugger(port, deadline) {
  while (Date.now() < deadline) {
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/json/version', {
        signal: AbortSignal.timeout(1200),
      })
      if (res.ok) return await res.json()
    } catch {
      /* browser still starting */
    }
    await sleep(350)
  }
  throw new Error('浏览器没有把调试端口开起来。 · The browser did not open its debugging port.')
}

async function cdpConnect(wsUrl, deadline) {
  if (typeof WebSocket !== 'function') {
    throw new Error(
      '当前运行时没有 WebSocket（浏览器登录需要 Magpie 的 Bun 或较新的 Node）。 · This runtime has no WebSocket; browser sign-in needs Magpie\'s Bun or a newer Node.',
    )
  }
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('连接浏览器调试端口超时。 · Timed out connecting to the browser debugger.')), Math.max(1000, deadline - Date.now()))
    ws.addEventListener(
      'open',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
    ws.addEventListener(
      'error',
      () => {
        clearTimeout(timer)
        reject(new Error('连不上浏览器调试端口。 · Could not connect to the browser debugger.'))
      },
      { once: true },
    )
  })
  let id = 0
  const pending = new Map()
  ws.addEventListener('message', (ev) => {
    let msg
    try {
      msg = JSON.parse(String(ev.data))
    } catch {
      return
    }
    const slot = pending.get(msg.id)
    if (!slot) return
    pending.delete(msg.id)
    if (msg.error) slot.reject(new Error(msg.error.message || 'browser debugger error'))
    else slot.resolve(msg.result)
  })
  ws.addEventListener('close', () => {
    for (const slot of pending.values()) slot.reject(new Error('browser debugger closed'))
    pending.clear()
  })
  return {
    send(method, params = {}) {
      const mid = ++id
      return new Promise((resolve, reject) => {
        pending.set(mid, { resolve, reject })
        try {
          ws.send(JSON.stringify({ id: mid, method, params }))
        } catch (e) {
          pending.delete(mid)
          reject(e)
        }
      })
    },
    close() {
      try {
        ws.close()
      } catch {
        /* already closed */
      }
    },
  }
}

/**
 * Launch a browser with a throw-away profile and connect to its DevTools port.
 * Returns a session object with cdp.send, close and isClosed.
 */
export async function openBrowserSession({ browserPath, headless = false, timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS, signal, log } = {}) {
  const exe = browserPath || findBrowser()
  const port = await findFreePort()
  const profileDir = mkdtempSync(join(tmpdir(), 'maas-antdigital-login-'))
  const args = [
    '--user-data-dir=' + profileDir,
    '--remote-debugging-port=' + String(port),
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
  ]
  if (headless) args.push('--headless=new')
  args.push(LOGIN_PAGE_URL)

  let child
  let exited = false
  let cdp = null
  const deadline = Date.now() + timeoutMs
  const waitExit = (ms) =>
    new Promise((resolve) => {
      if (exited || !child) return resolve(exited || !child)
      let done = false
      const finish = (v) => {
        if (done) return
        done = true
        resolve(v)
      }
      const timer = setTimeout(() => finish(exited), ms)
      child.once('exit', () => {
        clearTimeout(timer)
        finish(true)
      })
    })
  const close = async () => {
    try {
      if (cdp) await Promise.race([cdp.send('Browser.close'), sleep(1500)])
    } catch {
      /* ignore */
    }
    try {
      if (cdp) cdp.close()
    } catch {
      /* ignore */
    }
    if (!exited && child) {
      const graceful = await waitExit(1200)
      if (!graceful && !exited) {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
        await waitExit(800)
      }
    }
    for (let i = 0; i < 6; i++) {
      try {
        rmSync(profileDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
        break
      } catch {
        await sleep(200)
      }
    }
  }

  try {
    child = spawn(exe, args, { stdio: 'ignore' })
    child.once('exit', () => {
      exited = true
    })
    child.once('error', () => {
      exited = true
    })
    if (signal && signal.aborted) {
      const e = new Error('登录已取消。 · Sign-in was cancelled.')
      e.cancelled = true
      throw e
    }
    if (typeof log === 'function') log('正在打开浏览器窗口… 请在窗口中登录 maas.antdigital.com 控制台。')
    const version = await waitDebugger(port, deadline)
    cdp = await cdpConnect(version.webSocketDebuggerUrl, deadline)
    return { child, cdp, profileDir, exe, port, close, isClosed: () => exited }
  } catch (e) {
    await close()
    throw e
  }
}

/**
 * Wait until `validate(cookieHeader)` accepts the cookies captured from the
 * browser session. Resolves with { ok, cookie, meta } or throws on cancel,
 * window close, or timeout. Always closes the browser and removes its profile.
 */
export async function signInWithBrowser({
  validate,
  signal,
  timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
  browserPath,
  headless = false,
  log,
  openSession,
} = {}) {
  if (typeof validate !== 'function') throw new Error('validate callback is required')
  const deadline = Date.now() + timeoutMs
  const session = await (openSession || openBrowserSession)({ browserPath, headless, timeoutMs, signal, log })
  let last = ''
  try {
    while (Date.now() < deadline) {
      if (signal && signal.aborted) {
        const e = new Error('登录已取消。 · Sign-in was cancelled.')
        e.cancelled = true
        throw e
      }
      if (session.isClosed && session.isClosed()) {
        const e = new Error('浏览器窗口被关闭了。 · The browser window was closed.')
        e.cancelled = true
        throw e
      }
      let out = null
      try {
        out = await session.cdp.send('Storage.getCookies')
      } catch {
        out = null
      }
      const header = cookieHeaderFrom(out && out.cookies)
      if (header && header !== last) {
        last = header
        let verdict = null
        try {
          verdict = await validate(header)
        } catch {
          verdict = null
        }
        if (verdict && verdict.ok) {
          return { ok: true, cookie: header, meta: verdict.meta || {} }
        }
      }
      await sleep(POLL_MS)
    }
    const e = new Error('等待登录超时。 · Timed out waiting for sign-in.')
    e.timeout = true
    throw e
  } finally {
    if (session && typeof session.close === 'function') await session.close()
  }
}
