// Default-browser-first console sign-in for Maas AntDigital.
// Detects the OS default browser first:
// - If the default browser is a CDP-capable Chromium-family browser (Edge, Chrome,
//   Chromium, Brave, Vivaldi, Opera), opens an isolated temporary profile of THAT
//   default browser, captures maas.antdigital.com cookies over CDP, validates them,
//   closes the window and removes the temporary profile.
// - If the default browser is non-Chromium (e.g. Safari, Firefox, Arc, Zen, Orion),
//   never force-launches Google Chrome; reports `supported: false` so the caller
//   can open the console directly in the system default browser instead.
// No password is read or stored; no machine-specific paths are hard-coded.

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, platform, tmpdir } from 'node:os'
import { basename, join, parse as parsePath, posix, win32 } from 'node:path'

export const LOGIN_PAGE_URL = 'https://maas.antdigital.com/console/apiKey'
export const DEFAULT_LOGIN_TIMEOUT_MS = 300000
const PORT_START = 9333
const PORT_TRIES = 30
const POLL_MS = 900
const COOKIE_SCOPE = 'antdigital.com'
const DETECT_TIMEOUT_MS = 3000

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// macOS bundle IDs known to support isolated --user-data-dir + --remote-debugging-port.
const MAC_CDP_BROWSERS = {
  'com.microsoft.edgemac': { name: 'Microsoft Edge', app: 'Microsoft Edge.app', bin: 'Microsoft Edge' },
  'com.microsoft.edgemac.beta': { name: 'Microsoft Edge Beta', app: 'Microsoft Edge Beta.app', bin: 'Microsoft Edge Beta' },
  'com.microsoft.edgemac.dev': { name: 'Microsoft Edge Dev', app: 'Microsoft Edge Dev.app', bin: 'Microsoft Edge Dev' },
  'com.microsoft.edgemac.canary': { name: 'Microsoft Edge Canary', app: 'Microsoft Edge Canary.app', bin: 'Microsoft Edge Canary' },
  'com.google.chrome': { name: 'Google Chrome', app: 'Google Chrome.app', bin: 'Google Chrome' },
  'com.google.chrome.beta': { name: 'Google Chrome Beta', app: 'Google Chrome Beta.app', bin: 'Google Chrome Beta' },
  'com.google.chrome.dev': { name: 'Google Chrome Dev', app: 'Google Chrome Dev.app', bin: 'Google Chrome Dev' },
  'com.google.chrome.canary': { name: 'Google Chrome Canary', app: 'Google Chrome Canary.app', bin: 'Google Chrome Canary' },
  'org.chromium.chromium': { name: 'Chromium', app: 'Chromium.app', bin: 'Chromium' },
  'com.brave.browser': { name: 'Brave Browser', app: 'Brave Browser.app', bin: 'Brave Browser' },
  'com.brave.browser.beta': { name: 'Brave Browser Beta', app: 'Brave Browser Beta.app', bin: 'Brave Browser Beta' },
  'com.brave.browser.nightly': { name: 'Brave Browser Nightly', app: 'Brave Browser Nightly.app', bin: 'Brave Browser Nightly' },
  'com.vivaldi.vivaldi': { name: 'Vivaldi', app: 'Vivaldi.app', bin: 'Vivaldi' },
  'com.operasoftware.opera': { name: 'Opera', app: 'Opera.app', bin: 'Opera' },
  'com.operasoftware.operagx': { name: 'Opera GX', app: 'Opera GX.app', bin: 'Opera GX' },
}

// macOS bundle IDs that do not support isolated Chromium CDP sign-in.
const MAC_NON_CDP_NAMES = {
  'com.apple.safari': 'Safari',
  'com.apple.safaritechnologypreview': 'Safari Technology Preview',
  'org.mozilla.firefox': 'Firefox',
  'org.mozilla.firefoxdeveloperedition': 'Firefox Developer Edition',
  'org.mozilla.nightly': 'Firefox Nightly',
  'app.zen-browser.zen': 'Zen Browser',
  'io.github.zen-browser.zen': 'Zen Browser',
  'company.thebrowser.browser': 'Arc',
  'company.thebrowser.dia': 'Dia',
  'com.kagi.kagimacos': 'Orion',
  'org.torproject.torbrowser': 'Tor Browser',
  'net.waterfox.waterfox': 'Waterfox',
  'io.gitlab.librewolf-community.librewolf': 'LibreWolf',
}

const WIN_CDP_EXES = {
  'msedge.exe': 'Microsoft Edge',
  'chrome.exe': 'Google Chrome',
  'chromium.exe': 'Chromium',
  'brave.exe': 'Brave Browser',
  'vivaldi.exe': 'Vivaldi',
  'opera.exe': 'Opera',
}

const LINUX_CDP_DESKTOPS = [
  { match: /^microsoft-edge/i, name: 'Microsoft Edge', bins: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/usr/bin/microsoft-edge-beta', '/opt/microsoft/msedge/microsoft-edge'] },
  { match: /^google-chrome/i, name: 'Google Chrome', bins: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'] },
  { match: /^chromium/i, name: 'Chromium', bins: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'] },
  { match: /^brave/i, name: 'Brave Browser', bins: ['/usr/bin/brave-browser', '/usr/bin/brave', '/opt/brave.com/brave/brave'] },
  { match: /^vivaldi/i, name: 'Vivaldi', bins: ['/usr/bin/vivaldi', '/usr/bin/vivaldi-stable'] },
  { match: /^opera/i, name: 'Opera', bins: ['/usr/bin/opera'] },
]

const LINUX_NON_CDP_NAMES = [
  { match: /firefox/i, name: 'Firefox' },
  { match: /zen/i, name: 'Zen Browser' },
  { match: /epiphany/i, name: 'GNOME Web' },
  { match: /librewolf/i, name: 'LibreWolf' },
  { match: /waterfox/i, name: 'Waterfox' },
  { match: /torbrowser|tor-browser/i, name: 'Tor Browser' },
]

/**
 * Parse macOS LaunchServices plist JSON and return the default https/http bundle id.
 * On macOS, when no explicit https/http override is stored in LSHandlers, Safari is the OS default.
 */
export function parseMacDefaultBrowserId(plistData) {
  if (!plistData || typeof plistData !== 'object') return ''
  const handlers = Array.isArray(plistData.LSHandlers) ? plistData.LSHandlers : []
  for (const scheme of ['https', 'http']) {
    const entry = handlers.find(
      (h) => h && typeof h === 'object' && String(h.LSHandlerURLScheme || '').toLowerCase() === scheme,
    )
    const id = entry && (entry.LSHandlerRoleAll || entry.LSHandlerRoleViewer)
    if (typeof id === 'string' && id.trim()) return id.trim().toLowerCase()
  }
  return 'com.apple.safari'
}

/**
 * Parse Windows `reg query` output for a `shell\open\command` entry and return the executable path.
 */
export function parseWindowsDefaultBrowserCommand(regOutput) {
  const raw = String(regOutput || '')
  const line = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /REG_(?:EXPAND_)?SZ/i.test(l))
  const value = line ? line.replace(/^.*?REG_(?:EXPAND_)?SZ\s+/i, '').trim() : raw.trim()
  if (!value) return ''
  const quoted = /^"([^"]+\.exe)"/i.exec(value)
  if (quoted && quoted[1]) return quoted[1].trim()
  const bare = /^([^\s"]+\.exe)(?:\s|$)/i.exec(value)
  if (bare && bare[1]) return bare[1].trim()
  const spaced = /^([A-Za-z]:\\[^"]+?\.exe)(?:\s|$)/i.exec(value)
  return spaced && spaced[1] ? spaced[1].trim() : ''
}

/**
 * Parse a Linux .desktop file's `Exec=` line and return the command binary path/name.
 */
export function parseLinuxDesktopExec(desktopContent) {
  const raw = String(desktopContent || '')
  const line = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /^Exec\s*=/i.test(l))
  if (!line) return ''
  const cmd = line.replace(/^Exec\s*=\s*/i, '').trim()
  if (!cmd) return ''
  if (cmd.startsWith('"')) {
    const end = cmd.indexOf('"', 1)
    return end > 1 ? cmd.slice(1, end).trim() : ''
  }
  return cmd.split(/\s+/)[0] || ''
}

function friendlyExeName(exePath) {
  const base = String(exePath || '').split(/[\\/]+/).pop() || ''
  const stem = base.replace(/\.exe$/i, '')
  const lower = stem.toLowerCase()
  if (lower === 'firefox') return 'Firefox'
  if (lower === 'zen') return 'Zen Browser'
  if (lower === 'msedge') return 'Microsoft Edge'
  if (lower === 'chrome') return 'Google Chrome'
  if (lower === 'chromium') return 'Chromium'
  if (lower === 'brave') return 'Brave Browser'
  if (lower === 'vivaldi') return 'Vivaldi'
  if (lower === 'opera') return 'Opera'
  return stem || 'default browser'
}

function detectMacDefaultBrowser({ home, runExec, exists }) {
  const plistPath = posix.join(
    home,
    'Library',
    'Preferences',
    'com.apple.LaunchServices',
    'com.apple.launchservices.secure.plist',
  )
  let bundleId = 'com.apple.safari'
  if (exists(plistPath)) {
    try {
      const jsonText = runExec('plutil', ['-convert', 'json', '-o', '-', plistPath])
      const parsed = JSON.parse(jsonText)
      bundleId = parseMacDefaultBrowserId(parsed) || 'com.apple.safari'
    } catch {
      return null
    }
  }
  const cdpInfo = MAC_CDP_BROWSERS[bundleId]
  if (cdpInfo) {
    const candidates = [
      posix.join('/Applications', cdpInfo.app, 'Contents', 'MacOS', cdpInfo.bin),
      posix.join(home, 'Applications', cdpInfo.app, 'Contents', 'MacOS', cdpInfo.bin),
    ]
    for (const candidate of candidates) {
      if (exists(candidate)) {
        return { supported: true, executable: candidate, name: cdpInfo.name, id: bundleId }
      }
    }
    try {
      const found = String(runExec('mdfind', [`kMDItemCFBundleIdentifier == '${bundleId}'`]) || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s.endsWith('.app'))
      for (const appPath of found) {
        const binPath = posix.join(appPath, 'Contents', 'MacOS', cdpInfo.bin)
        if (exists(binPath)) {
          return { supported: true, executable: binPath, name: cdpInfo.name, id: bundleId }
        }
      }
    } catch {
      /* ignore mdfind errors */
    }
    return { supported: false, executable: null, name: cdpInfo.name, id: bundleId }
  }
  const nonCdpName = MAC_NON_CDP_NAMES[bundleId]
  return {
    supported: false,
    executable: null,
    name: nonCdpName || bundleId,
    id: bundleId,
  }
}

function detectWindowsDefaultBrowser({ runExec, exists }) {
  let progId = ''
  for (const scheme of ['https', 'http']) {
    try {
      const out = runExec('reg', [
        'query',
        `HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\${scheme}\\UserChoice`,
        '/v',
        'ProgId',
      ])
      const match = /ProgId\s+REG_\w+\s+([^\r\n]+)/i.exec(String(out || ''))
      if (match && match[1]) {
        progId = match[1].trim()
        break
      }
    } catch {
      /* try next scheme */
    }
  }
  if (!progId) return null
  let commandOut = ''
  try {
    commandOut = runExec('reg', ['query', `HKCR\\${progId}\\shell\\open\\command`, '/ve'])
  } catch {
    return { supported: false, executable: null, name: progId, id: progId }
  }
  const exe = parseWindowsDefaultBrowserCommand(commandOut)
  if (!exe) return { supported: false, executable: null, name: progId, id: progId }
  const lowerBase = win32.basename(exe).toLowerCase()
  const cdpName = WIN_CDP_EXES[lowerBase]
  if (cdpName && exists(exe)) {
    const resolvedName =
      lowerBase === 'chrome.exe' && /\\chromium\\/i.test(exe) ? 'Chromium' : cdpName
    return { supported: true, executable: exe, name: resolvedName, id: progId }
  }
  return {
    supported: false,
    executable: null,
    name: cdpName || friendlyExeName(exe),
    id: progId,
  }
}

function detectLinuxDefaultBrowser({ home, runExec, exists, readText }) {
  let desktopId = ''
  try {
    desktopId = String(runExec('xdg-settings', ['get', 'default-web-browser']) || '').trim()
  } catch {
    try {
      desktopId = String(runExec('xdg-mime', ['query', 'default', 'x-scheme-handler/https']) || '').trim()
    } catch {
      desktopId = ''
    }
  }
  if (!desktopId) return null

  const cdpEntry = LINUX_CDP_DESKTOPS.find((d) => d.match.test(desktopId))
  if (cdpEntry) {
    const desktopDirs = [
      posix.join(home, '.local', 'share', 'applications'),
      '/usr/local/share/applications',
      '/usr/share/applications',
    ]
    for (const dir of desktopDirs) {
      const file = posix.join(dir, desktopId)
      if (!exists(file)) continue
      try {
        const execBin = parseLinuxDesktopExec(readText(file))
        if (execBin && execBin.startsWith('/') && exists(execBin)) {
          return { supported: true, executable: execBin, name: cdpEntry.name, id: desktopId }
        }
      } catch {
        /* ignore unreadable desktop file */
      }
    }
    for (const bin of cdpEntry.bins) {
      if (exists(bin)) {
        return { supported: true, executable: bin, name: cdpEntry.name, id: desktopId }
      }
    }
    return { supported: false, executable: null, name: cdpEntry.name, id: desktopId }
  }

  const nonCdp = LINUX_NON_CDP_NAMES.find((d) => d.match.test(desktopId))
  return {
    supported: false,
    executable: null,
    name: nonCdp ? nonCdp.name : desktopId.replace(/\.desktop$/i, ''),
    id: desktopId,
  }
}

/**
 * Detect the OS default web browser and whether it supports isolated Chromium CDP capture.
 * Never falls back to launching another browser (e.g. Chrome) when the default is Safari/Firefox.
 */
export function detectDefaultBrowser({
  os = platform(),
  home = homedir(),
  exists = existsSync,
  readText = (p) => readFileSync(p, 'utf8'),
  exec = (cmd, args) =>
    execFileSync(cmd, args, {
      encoding: 'utf8',
      timeout: DETECT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }),
} = {}) {
  try {
    if (os === 'darwin') return detectMacDefaultBrowser({ home, runExec: exec, exists })
    if (os === 'win32') return detectWindowsDefaultBrowser({ runExec: exec, exists })
    return detectLinuxDefaultBrowser({ home, runExec: exec, exists, readText })
  } catch {
    return null
  }
}

/**
 * Chromium-family browsers installed in the usual places for each OS.
 * If the system default browser is Chromium-family, it is placed first.
 * Paths are derived from the runtime home/platform, never hard-coded per machine.
 */
export function browserCandidates({ os = platform(), home = homedir(), defaultBrowser } = {}) {
  let list
  if (os === 'win32') {
    const root = parsePath(home).root || 'C:\\'
    const sys32 = join(root, 'Program Files')
    const sys32x86 = join(root, 'Program Files (x86)')
    const local = join(home, 'AppData', 'Local')
    list = [
      join(sys32x86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(sys32, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(sys32, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(sys32x86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(local, 'Chromium', 'Application', 'chrome.exe'),
      join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
      join(local, 'Vivaldi', 'Application', 'vivaldi.exe'),
    ]
  } else if (os === 'darwin') {
    list = [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      join(home, 'Applications', 'Microsoft Edge.app', 'Contents', 'MacOS', 'Microsoft Edge'),
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      join(home, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Vivaldi.app/Contents/MacOS/Vivaldi',
      '/Applications/Opera.app/Contents/MacOS/Opera',
    ]
  } else {
    list = [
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
      '/usr/bin/opera',
    ]
  }
  const preferred =
    defaultBrowser && defaultBrowser.supported && typeof defaultBrowser.executable === 'string'
      ? defaultBrowser.executable
      : ''
  if (preferred) {
    return [preferred, ...list.filter((p) => p !== preferred)]
  }
  return list
}

export function findBrowser({ defaultBrowser, exists = existsSync } = {}) {
  const detected = defaultBrowser === undefined ? detectDefaultBrowser({ exists }) : defaultBrowser
  if (detected && detected.supported && detected.executable && exists(detected.executable)) {
    return detected.executable
  }
  if (detected && !detected.supported) {
    throw new Error(
      `系统默认浏览器为 ${detected.name}（不支持 CDP 自动读取 Cookie）。请改用系统默认浏览器直接打开控制台并复制 Cookie，或使用“手动粘贴 Cookie”方式。 · Default browser (${detected.name}) does not support automatic CDP cookie capture.`,
    )
  }
  for (const candidate of browserCandidates({ defaultBrowser: detected })) {
    if (candidate && exists(candidate)) return candidate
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
    const timer = setTimeout(
      () => reject(new Error('连接浏览器调试端口超时。 · Timed out connecting to the browser debugger.')),
      Math.max(1000, deadline - Date.now()),
    )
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
 * Launch a CDP-capable default browser with a throw-away profile and connect to its DevTools port.
 * Returns a session object with cdp.send, close and isClosed.
 */
export async function openBrowserSession({
  browserPath,
  headless = false,
  timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
  signal,
  log,
} = {}) {
  const exe = browserPath || findBrowser()
  const port = await findFreePort()
  const profileDir = mkdtempSync(join(tmpdir(), 'maas-antdigital-login-'))
  const os = platform()
  const exeBase = basename(exe)
  const args = [
    '--user-data-dir=' + profileDir,
    '--remote-debugging-port=' + String(port),
    '--remote-debugging-address=127.0.0.1',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-sync',
  ]
  if (os === 'darwin') args.push('--use-mock-keychain')
  if (/^(?:msedge|microsoft[- ]edge)(?:\.exe)?$/i.test(exeBase)) {
    args.push('--edge-skip-compat-layer-relaunch')
  }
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
    if (typeof log === 'function') log('正在打开默认浏览器窗口… 请在窗口中登录 maas.antdigital.com 控制台。')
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
