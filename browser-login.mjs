// Default-browser-first console sign-in for Maas AntDigital.
// Detects the OS default browser first and chooses the matching zero-dependency engine:
// 1. Chromium-family defaults (Edge, Chrome, Chromium, Brave, Vivaldi, Opera):
//    Isolated temporary profile + Chrome DevTools Protocol over --remote-debugging-pipe
//    (stdio fd 3/4; no loopback TCP debugging port).
// 2. Firefox-family defaults (Firefox, Zen, LibreWolf, Waterfox):
//    Isolated temporary profile + W3C WebDriver BiDi (storage.getCookies) over Firefox
//    Remote Agent's loopback WebSocket (the only transport Firefox BiDi offers).
// 3. macOS Safari / Safari Technology Preview (and WebKit-native macOS browsers):
//    Native macOS WKWebView non-persistent window (same WebKit engine as Safari)
//    via built-in /usr/bin/osascript (JXA) + WKHTTPCookieStore.getAllCookies.
// 4. Other browsers that cannot expose isolated automatic cookie capture:
//    Reports `supported: false, engine: 'manual'` so the caller opens the console
//    directly in the system default browser — never force-launching Google Chrome.
// No password is read or stored; no daily browser profile is accessed; no machine-specific paths.

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, platform, tmpdir } from 'node:os'
import { join, parse as parsePath, posix, win32 } from 'node:path'

export const LOGIN_PAGE_URL = 'https://maas.antdigital.com/console/apiKey'
export const DEFAULT_LOGIN_TIMEOUT_MS = 300000
const POLL_MS = 900
const COOKIE_SCOPE = 'antdigital.com'
const PROFILE_PREFIXES = ['maas-antdigital-login-', 'maas-antdigital-ff-login-']
const DETECT_TIMEOUT_MS = 3000
const OSASCRIPT_BIN = '/usr/bin/osascript'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// macOS bundle IDs supporting isolated Chromium CDP (--user-data-dir + --remote-debugging-pipe).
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
  'com.citrolabs.ego.lite': { name: 'ego lite', app: 'ego lite.app', bin: 'ego lite' },
}

// macOS bundle IDs supporting isolated Firefox WebDriver BiDi (isolated profile + Remote Agent port).
const MAC_BIDI_BROWSERS = {
  'org.mozilla.firefox': { name: 'Firefox', app: 'Firefox.app', bin: 'firefox' },
  'org.mozilla.firefoxdeveloperedition': { name: 'Firefox Developer Edition', app: 'Firefox Developer Edition.app', bin: 'firefox' },
  'org.mozilla.nightly': { name: 'Firefox Nightly', app: 'Firefox Nightly.app', bin: 'firefox' },
  'app.zen-browser.zen': { name: 'Zen Browser', app: 'Zen.app', bin: 'zen', altApps: ['Zen Browser.app'] },
  'io.github.zen-browser.zen': { name: 'Zen Browser', app: 'Zen.app', bin: 'zen', altApps: ['Zen Browser.app'] },
  'net.waterfox.waterfox': { name: 'Waterfox', app: 'Waterfox.app', bin: 'waterfox' },
  'io.gitlab.librewolf-community.librewolf': { name: 'LibreWolf', app: 'LibreWolf.app', bin: 'librewolf' },
}

// macOS WebKit-native browsers: use Safari-identical native macOS WKWebView non-persistent window.
const MAC_WEBKIT_BROWSERS = {
  'com.apple.safari': 'Safari',
  'com.apple.safaritechnologypreview': 'Safari Technology Preview',
  'com.kagi.kagimacos': 'Orion',
}

// macOS browsers that should fall back to opening directly in the default browser.
const MAC_MANUAL_NAMES = {
  'company.thebrowser.browser': 'Arc',
  'company.thebrowser.dia': 'Dia',
  'org.torproject.torbrowser': 'Tor Browser',
}

const WIN_CDP_EXES = {
  'msedge.exe': 'Microsoft Edge',
  'chrome.exe': 'Google Chrome',
  'chromium.exe': 'Chromium',
  'brave.exe': 'Brave Browser',
  'vivaldi.exe': 'Vivaldi',
  'opera.exe': 'Opera',
}

const WIN_BIDI_EXES = {
  'firefox.exe': 'Firefox',
  'zen.exe': 'Zen Browser',
  'waterfox.exe': 'Waterfox',
  'librewolf.exe': 'LibreWolf',
}

const LINUX_CDP_DESKTOPS = [
  { match: /^microsoft-edge/i, name: 'Microsoft Edge', bins: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/usr/bin/microsoft-edge-beta', '/opt/microsoft/msedge/microsoft-edge'] },
  { match: /^google-chrome/i, name: 'Google Chrome', bins: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'] },
  { match: /^chromium/i, name: 'Chromium', bins: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'] },
  { match: /^brave/i, name: 'Brave Browser', bins: ['/usr/bin/brave-browser', '/usr/bin/brave', '/opt/brave.com/brave/brave'] },
  { match: /^vivaldi/i, name: 'Vivaldi', bins: ['/usr/bin/vivaldi', '/usr/bin/vivaldi-stable'] },
  { match: /^opera/i, name: 'Opera', bins: ['/usr/bin/opera'] },
]

const LINUX_BIDI_DESKTOPS = [
  { match: /firefox/i, name: 'Firefox', bins: ['/usr/bin/firefox', '/usr/bin/firefox-esr', '/snap/bin/firefox'] },
  { match: /zen/i, name: 'Zen Browser', bins: ['/usr/bin/zen-browser', '/usr/bin/zen', '/opt/zen/zen'] },
  { match: /librewolf/i, name: 'LibreWolf', bins: ['/usr/bin/librewolf'] },
  { match: /waterfox/i, name: 'Waterfox', bins: ['/usr/bin/waterfox'] },
]

const LINUX_MANUAL_NAMES = [
  { match: /epiphany/i, name: 'GNOME Web' },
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
  if (lower === 'waterfox') return 'Waterfox'
  if (lower === 'librewolf') return 'LibreWolf'
  if (lower === 'msedge') return 'Microsoft Edge'
  if (lower === 'chrome') return 'Google Chrome'
  if (lower === 'chromium') return 'Chromium'
  if (lower === 'brave') return 'Brave Browser'
  if (lower === 'vivaldi') return 'Vivaldi'
  if (lower === 'opera') return 'Opera'
  return stem || 'default browser'
}

function findMacAppBinary(info, bundleId, { home, runExec, exists }) {
  const appNames = [info.app, ...(Array.isArray(info.altApps) ? info.altApps : [])]
  for (const appName of appNames) {
    const candidates = [
      posix.join('/Applications', appName, 'Contents', 'MacOS', info.bin),
      posix.join(home, 'Applications', appName, 'Contents', 'MacOS', info.bin),
    ]
    for (const candidate of candidates) {
      if (exists(candidate)) return candidate
    }
  }
  try {
    const found = String(runExec('mdfind', [`kMDItemCFBundleIdentifier == '${bundleId}'`]) || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.endsWith('.app'))
    for (const appPath of found) {
      const binPath = posix.join(appPath, 'Contents', 'MacOS', info.bin)
      if (exists(binPath)) return binPath
    }
  } catch {
    /* ignore mdfind errors */
  }
  return null
}

function findMacAppBundleById(bundleId, { home, runExec, exists, listDir }) {
  try {
    const found = String(runExec('mdfind', [`kMDItemCFBundleIdentifier == '${bundleId}'`]) || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.endsWith('.app') && exists(posix.join(s, 'Contents', 'Info.plist')))
    if (found.length > 0) return found[0]
  } catch {
    /* ignore mdfind errors */
  }
  const roots = ['/Applications', posix.join(home, 'Applications')]
  for (const root of roots) {
    let entries = []
    try {
      entries = listDir(root)
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.endsWith('.app')) continue
      const appPath = posix.join(root, entry)
      const plistPath = posix.join(appPath, 'Contents', 'Info.plist')
      if (!exists(plistPath)) continue
      try {
        const info = JSON.parse(runExec('plutil', ['-convert', 'json', '-o', '-', plistPath]))
        if (String(info.CFBundleIdentifier || '').trim().toLowerCase() === bundleId) return appPath
      } catch {
        /* ignore unreadable Info.plist */
      }
    }
  }
  return null
}

/**
 * Inspect an arbitrary macOS .app bundle to detect whether it is Chromium-based (CDP)
 * or Gecko-based (WebDriver BiDi), so third-party forks (e.g. ego lite, Helium, Floorp)
 * work automatically without needing a hard-coded allowlist.
 */
export function probeMacAppEngine(appPath, { exists = existsSync, listDir = readdirSync } = {}) {
  const macosDir = posix.join(appPath, 'Contents', 'MacOS')
  if (exists(posix.join(macosDir, 'XUL')) || exists(posix.join(macosDir, 'libxul.dylib'))) {
    return 'bidi'
  }
  const frameworksDir = posix.join(appPath, 'Contents', 'Frameworks')
  let frameworks = []
  try {
    frameworks = listDir(frameworksDir)
  } catch {
    frameworks = []
  }
  for (const fw of frameworks) {
    if (!fw.endsWith('.framework')) continue
    const fwPath = posix.join(frameworksDir, fw)
    if (
      exists(posix.join(fwPath, 'Resources', 'chrome_100_percent.pak')) ||
      exists(posix.join(fwPath, 'Versions', 'Current', 'Resources', 'chrome_100_percent.pak'))
    ) {
      return 'cdp'
    }
  }
  return null
}

export function probeWindowsExeEngine(exePath, { exists = existsSync } = {}) {
  const dir = win32.dirname(exePath)
  if (
    exists(win32.join(dir, 'chrome_elf.dll')) ||
    exists(win32.join(dir, 'chrome_100_percent.pak')) ||
    exists(win32.join(dir, 'msedge_elf.dll'))
  ) {
    return 'cdp'
  }
  if (exists(win32.join(dir, 'xul.dll'))) {
    return 'bidi'
  }
  return null
}

export function probeLinuxBinEngine(binPath, { exists = existsSync } = {}) {
  const dir = posix.dirname(binPath)
  if (exists(posix.join(dir, 'chrome_100_percent.pak'))) return 'cdp'
  if (exists(posix.join(dir, 'libxul.so'))) return 'bidi'
  return null
}

function detectMacDefaultBrowser({ home, runExec, exists, listDir }) {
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
    const exe = findMacAppBinary(cdpInfo, bundleId, { home, runExec, exists })
    if (exe) return { supported: true, engine: 'cdp', executable: exe, name: cdpInfo.name, id: bundleId }
    return { supported: false, engine: 'manual', executable: null, name: cdpInfo.name, id: bundleId }
  }

  const bidiInfo = MAC_BIDI_BROWSERS[bundleId]
  if (bidiInfo) {
    const exe = findMacAppBinary(bidiInfo, bundleId, { home, runExec, exists })
    if (exe) return { supported: true, engine: 'bidi', executable: exe, name: bidiInfo.name, id: bundleId }
    return { supported: false, engine: 'manual', executable: null, name: bidiInfo.name, id: bundleId }
  }

  const webkitName = MAC_WEBKIT_BROWSERS[bundleId]
  if (webkitName) {
    if (exists(OSASCRIPT_BIN)) {
      return { supported: true, engine: 'webkit', executable: OSASCRIPT_BIN, name: webkitName, id: bundleId }
    }
    return { supported: false, engine: 'manual', executable: null, name: webkitName, id: bundleId }
  }

  const manualName = MAC_MANUAL_NAMES[bundleId]
  if (manualName) {
    return { supported: false, engine: 'manual', executable: null, name: manualName, id: bundleId }
  }

  // Generic engine probe for any unlisted Chromium/Gecko macOS browser.
  const appPath = findMacAppBundleById(bundleId, { home, runExec, exists, listDir })
  if (appPath) {
    try {
      const info = JSON.parse(runExec('plutil', ['-convert', 'json', '-o', '-', posix.join(appPath, 'Contents', 'Info.plist')]))
      const binName = String(info.CFBundleExecutable || '').trim()
      const displayName = String(info.CFBundleDisplayName || info.CFBundleName || bundleId).trim()
      const binPath = binName ? posix.join(appPath, 'Contents', 'MacOS', binName) : ''
      const probed = probeMacAppEngine(appPath, { exists, listDir })
      if (probed && binPath && exists(binPath)) {
        return { supported: true, engine: probed, executable: binPath, name: displayName, id: bundleId }
      }
      return { supported: false, engine: 'manual', executable: null, name: displayName, id: bundleId }
    } catch {
      /* ignore probe errors */
    }
  }

  return {
    supported: false,
    engine: 'manual',
    executable: null,
    name: bundleId,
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
    return { supported: false, engine: 'manual', executable: null, name: progId, id: progId }
  }
  const exe = parseWindowsDefaultBrowserCommand(commandOut)
  if (!exe) return { supported: false, engine: 'manual', executable: null, name: progId, id: progId }
  const lowerBase = win32.basename(exe).toLowerCase()

  const cdpName = WIN_CDP_EXES[lowerBase]
  if (cdpName && exists(exe)) {
    const resolvedName = lowerBase === 'chrome.exe' && /\\chromium\\/i.test(exe) ? 'Chromium' : cdpName
    return { supported: true, engine: 'cdp', executable: exe, name: resolvedName, id: progId }
  }

  const bidiName = WIN_BIDI_EXES[lowerBase]
  if (bidiName && exists(exe)) {
    return { supported: true, engine: 'bidi', executable: exe, name: bidiName, id: progId }
  }

  if (exists(exe)) {
    const probed = probeWindowsExeEngine(exe, { exists })
    if (probed) {
      return { supported: true, engine: probed, executable: exe, name: friendlyExeName(exe), id: progId }
    }
  }

  return {
    supported: false,
    engine: 'manual',
    executable: null,
    name: cdpName || bidiName || friendlyExeName(exe),
    id: progId,
  }
}

function resolveLinuxDesktopBinary(desktopId, entry, { home, exists, readText }) {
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
      if (execBin && execBin.startsWith('/') && exists(execBin)) return execBin
    } catch {
      /* ignore unreadable desktop file */
    }
  }
  for (const bin of entry.bins) {
    if (exists(bin)) return bin
  }
  return null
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
    const bin = resolveLinuxDesktopBinary(desktopId, cdpEntry, { home, exists, readText })
    if (bin) return { supported: true, engine: 'cdp', executable: bin, name: cdpEntry.name, id: desktopId }
    return { supported: false, engine: 'manual', executable: null, name: cdpEntry.name, id: desktopId }
  }

  const bidiEntry = LINUX_BIDI_DESKTOPS.find((d) => d.match.test(desktopId))
  if (bidiEntry) {
    const bin = resolveLinuxDesktopBinary(desktopId, bidiEntry, { home, exists, readText })
    if (bin) return { supported: true, engine: 'bidi', executable: bin, name: bidiEntry.name, id: desktopId }
    return { supported: false, engine: 'manual', executable: null, name: bidiEntry.name, id: desktopId }
  }

  const manual = LINUX_MANUAL_NAMES.find((d) => d.match.test(desktopId))
  if (manual) {
    return { supported: false, engine: 'manual', executable: null, name: manual.name, id: desktopId }
  }

  const genericBin = resolveLinuxDesktopBinary(desktopId, { bins: [] }, { home, exists, readText })
  if (genericBin) {
    const probed = probeLinuxBinEngine(genericBin, { exists })
    if (probed) {
      return {
        supported: true,
        engine: probed,
        executable: genericBin,
        name: desktopId.replace(/\.desktop$/i, ''),
        id: desktopId,
      }
    }
  }

  return {
    supported: false,
    engine: 'manual',
    executable: null,
    name: desktopId.replace(/\.desktop$/i, ''),
    id: desktopId,
  }
}

/**
 * Detect the OS default web browser and the automatic cookie-capture engine it supports.
 * Never falls back to launching Google Chrome when the user's default is another browser.
 */
export function detectDefaultBrowser({
  os = platform(),
  home = homedir(),
  exists = existsSync,
  listDir = readdirSync,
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
    if (os === 'darwin') return detectMacDefaultBrowser({ home, runExec: exec, exists, listDir })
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
    defaultBrowser &&
    defaultBrowser.supported &&
    (defaultBrowser.engine === 'cdp' || defaultBrowser.engine === undefined) &&
    typeof defaultBrowser.executable === 'string'
      ? defaultBrowser.executable
      : ''
  if (preferred) {
    return [preferred, ...list.filter((p) => p !== preferred)]
  }
  return list
}

export function findInstalledChromium({ os = platform(), home = homedir(), exists = existsSync } = {}) {
  for (const candidate of browserCandidates({ os, home })) {
    if (candidate && exists(candidate)) {
      return {
        supported: true,
        engine: 'cdp',
        executable: candidate,
        name: friendlyExeName(candidate),
        id: 'fallback-cdp',
      }
    }
  }
  return null
}

export function findBrowser({ defaultBrowser, exists = existsSync } = {}) {
  const detected = defaultBrowser === undefined ? detectDefaultBrowser({ exists }) : defaultBrowser
  if (detected && detected.supported && detected.executable && exists(detected.executable)) {
    return detected.executable
  }
  if (detected && !detected.supported) {
    throw new Error(
      `系统默认浏览器为 ${detected.name}（不支持自动读取 Cookie）。请改用系统默认浏览器直接打开控制台并复制 Cookie，或使用“手动粘贴 Cookie”方式。 · Default browser (${detected.name}) does not support automatic cookie capture.`,
    )
  }
  for (const candidate of browserCandidates({ defaultBrowser: detected })) {
    if (candidate && exists(candidate)) return candidate
  }
  const names =
    platform() === 'win32'
      ? 'Microsoft Edge 或 Google Chrome'
      : platform() === 'darwin'
        ? 'Safari、Firefox、Microsoft Edge 或 Google Chrome'
        : 'firefox、microsoft-edge、google-chrome、chromium 或 brave'
  throw new Error(
    `未找到受支持的浏览器（${names}）。请安装后重试，或改用“手动粘贴 Cookie”登录。 · No supported browser (${names}) was found; use the manual Cookie login instead.`,
  )
}

/**
 * Build a Cookie request header from CDP, WebDriver BiDi, or WKHTTPCookieStore cookie objects.
 * Supports both plain string `value` (CDP / WebKit) and BiDi BytesValue `{ type: 'string', value }`,
 * and both `expires` (CDP / WebKit) and `expiry` (BiDi).
 * Keeps only cookies under antdigital.com, drops expired cookies, and prefers the most specific domain+path.
 */
export function cookieHeaderFrom(cookies) {
  const now = Date.now()
  const picked = new Map()
  for (const c of Array.isArray(cookies) ? cookies : []) {
    if (!c || typeof c.name !== 'string' || !c.name) continue
    const domain = String(c.domain || '').replace(/^\./, '').toLowerCase()
    if (!(domain === COOKIE_SCOPE || domain.endsWith('.' + COOKIE_SCOPE))) continue
    const rawExp = typeof c.expires === 'number' ? c.expires : typeof c.expiry === 'number' ? c.expiry : -1
    if (rawExp > 0 && rawExp * 1000 <= now) continue
    const rawVal =
      c.value && typeof c.value === 'object' && typeof c.value.value === 'string'
        ? c.value.value
        : String(c.value ?? '')
    const path = typeof c.path === 'string' && c.path ? c.path : '/'
    const score = domain.length * 1000 + path.length
    const prev = picked.get(c.name)
    if (!prev || score > prev.score) {
      picked.set(c.name, { name: c.name, value: rawVal, score })
    }
  }
  return [...picked.values()]
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .map((c) => c.name + '=' + c.value)
    .join('; ')
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', () => reject(new Error('找不到空闲的浏览器调试端口。 · No free browser debugging port was found.')))
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = addr && typeof addr === 'object' ? addr.port : 0
      server.close(() => {
        if (port > 0) resolve(port)
        else reject(new Error('找不到空闲的浏览器调试端口。 · No free browser debugging port was found.'))
      })
    })
  })
}

async function wsJsonRpcConnect(wsUrl, deadline) {
  if (typeof WebSocket !== 'function') {
    throw new Error(
      '当前运行时没有 WebSocket（浏览器登录需要 Magpie 的 Bun 或较新的 Node）。 · This runtime has no WebSocket; browser sign-in needs Magpie\'s Bun or a newer Node.',
    )
  }
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('连接浏览器调试端口超时。 · Timed out connecting to the browser debugger.')),
      Math.max(1000, Math.min(8000, deadline - Date.now())),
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
    if (msg.id === undefined) return
    const slot = pending.get(msg.id)
    if (!slot) return
    pending.delete(msg.id)
    if (msg.error || msg.type === 'error') {
      const errText =
        typeof msg.message === 'string'
          ? msg.message
          : msg.error && typeof msg.error.message === 'string'
            ? msg.error.message
            : String(msg.error || 'browser debugger error')
      slot.reject(new Error(errText))
    } else {
      slot.resolve(msg.result)
    }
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
 * Connect to Chromium CDP over --remote-debugging-pipe (fd 3 = commands, fd 4 = replies),
 * framed as JSON followed by a NUL byte. No loopback TCP listener is opened.
 */
export function pipeJsonRpcConnect(child, _deadline) {
  const input = child && Array.isArray(child.stdio) ? child.stdio[4] : null
  const output = child && Array.isArray(child.stdio) ? child.stdio[3] : null
  if (!input || !output) {
    throw new Error(
      '当前运行时无法建立浏览器 CDP pipe（需要可用的 stdio fd 3/4）。 · Could not open the browser CDP pipe channels (stdio fd 3/4).',
    )
  }
  let nextId = 0
  const pending = new Map()
  let closed = false
  let buffer = Buffer.alloc(0)
  const rejectPending = (message) => {
    for (const slot of pending.values()) slot.reject(new Error(message))
    pending.clear()
  }
  const closeWith = (message) => {
    if (closed) return
    closed = true
    rejectPending(message)
  }
  const consumeFrame = (raw) => {
    let msg
    try {
      msg = JSON.parse(raw)
    } catch {
      return
    }
    if (!msg || msg.id === undefined) return
    const slot = pending.get(msg.id)
    if (!slot) return
    pending.delete(msg.id)
    if (msg.error || msg.type === 'error') {
      const errText =
        typeof msg.message === 'string'
          ? msg.message
          : msg.error && typeof msg.error.message === 'string'
            ? msg.error.message
            : String(msg.error || 'browser debugger error')
      slot.reject(new Error(errText))
    } else {
      slot.resolve(msg.result)
    }
  }
  input.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')])
    let end
    while ((end = buffer.indexOf(0)) !== -1) {
      const raw = buffer.subarray(0, end).toString('utf8')
      buffer = buffer.subarray(end + 1)
      if (raw) consumeFrame(raw)
    }
  })
  input.on('error', () => closeWith('browser debugger closed'))
  input.on('close', () => closeWith('browser debugger closed'))
  input.on('end', () => closeWith('browser debugger closed'))
  if (typeof child.once === 'function') {
    child.once('exit', () => closeWith('browser debugger closed'))
    child.once('error', () => closeWith('browser debugger closed'))
  }
  return {
    send(method, params = {}) {
      if (closed) return Promise.reject(new Error('browser debugger closed'))
      const mid = ++nextId
      return new Promise((resolve, reject) => {
        pending.set(mid, { resolve, reject })
        try {
          output.write(JSON.stringify({ id: mid, method, params }) + '\0')
        } catch (e) {
          pending.delete(mid)
          reject(e)
        }
      })
    },
    close() {
      closeWith('browser debugger closed')
      try {
        output.end()
      } catch {
        /* ignore */
      }
      try {
        input.destroy()
      } catch {
        /* ignore */
      }
    },
  }
}

/**
 * Pure argument builder for Chromium CDP sessions:
 * isolated temp profile + --remote-debugging-pipe (no TCP debugging port).
 */
export function buildChromiumCdpArgs({ exe, profileDir, headless = false, os = platform() } = {}) {
  const exeBase = String(exe || '').split(/[\\/]+/).pop() || ''
  const args = [
    '--user-data-dir=' + profileDir,
    '--remote-debugging-pipe',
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
  return args
}

/**
 * Track whether the browser still has an open window after the session was established.
 * `observe(count)` returns true after `requiredMisses` consecutive zero-count polls
 * (with an optional startup grace period before the first observed window).
 */
export function makeWindowCloseTracker({ graceMs = 0, startedAt = Date.now(), requiredMisses = 2 } = {}) {
  let saw = false
  let misses = 0
  const created = Number.isFinite(startedAt) ? startedAt : Date.now()
  return {
    markSeen() {
      saw = true
      misses = 0
    },
    observe(count, now = Date.now()) {
      if (count > 0) {
        saw = true
        misses = 0
        return false
      }
      if (!saw && graceMs > 0 && now - created < graceMs) return false
      misses += 1
      return misses >= requiredMisses
    },
  }
}

async function waitBiDiConnect(port, deadline, isExited) {
  const wsUrl = 'ws://127.0.0.1:' + port + '/session'
  while (Date.now() < deadline) {
    if (isExited && isExited()) {
      throw new Error('浏览器窗口被关闭了。 · The browser window was closed.')
    }
    try {
      const rpc = await wsJsonRpcConnect(wsUrl, Math.min(deadline, Date.now() + 2000))
      try {
        await rpc.send('session.new', { capabilities: {} })
      } catch {
        /* some Firefox builds auto-start an active session */
      }
      return rpc
    } catch {
      /* Firefox Remote Agent still starting */
    }
    await sleep(350)
  }
  throw new Error('Firefox 未能开启 WebDriver BiDi 调试端口（需 Firefox 124+）。 · Firefox did not open its WebDriver BiDi debugging port (requires Firefox 124+).')
}

export async function cleanupProfileDir(profileDir, { rm, exists = existsSync, delay = sleep, attempts = 12 } = {}) {
  if (!profileDir) return true
  const remove =
    typeof rm === 'function'
      ? rm
      : (p) => rmSync(p, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
  for (let i = 0; i < attempts; i++) {
    try {
      remove(profileDir)
    } catch {
      /* retry and verify below */
    }
    let gone = false
    try {
      gone = !exists(profileDir)
    } catch {
      gone = false
    }
    if (gone) return true
    if (i < attempts - 1) await delay(Math.min(250, 100 * (i + 1)))
  }
  return false
}

export function killChildProcessTree(child, { os = platform(), spawnFn = spawn, timeoutMs = 5000 } = {}) {
  if (!child) return Promise.resolve()
  const fallback = () => {
    try {
      child.kill()
    } catch {
      /* ignore */
    }
  }
  if (os !== 'win32' || !child.pid) {
    fallback()
    return Promise.resolve()
  }
  return new Promise((resolve) => {
    let done = false
    let timer = null
    const finish = () => {
      if (done) return
      done = true
      if (timer) clearTimeout(timer)
      resolve()
    }
    let killer = null
    try {
      killer = spawnFn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    } catch {
      fallback()
      finish()
      return
    }
    if (!killer || typeof killer.once !== 'function') {
      fallback()
      finish()
      return
    }
    timer = setTimeout(() => {
      fallback()
      finish()
    }, timeoutMs)
    killer.once('error', () => {
      fallback()
      finish()
    })
    killer.once('exit', (code) => {
      if (code !== 0) fallback()
      finish()
    })
  })
}

export async function sweepStaleProfiles({
  dir = tmpdir(),
  prefixes = PROFILE_PREFIXES,
  maxAgeMs = 60 * 60 * 1000,
  now = Date.now(),
  readdir = readdirSync,
  lstat = lstatSync,
  cleanup = cleanupProfileDir,
} = {}) {
  let entries = []
  try {
    entries = readdir(dir)
  } catch {
    return 0
  }
  let cleaned = 0
  for (const name of Array.isArray(entries) ? entries : []) {
    if (typeof name !== 'string' || !prefixes.some((prefix) => name.startsWith(prefix))) continue
    const full = join(dir, name)
    try {
      const st = lstat(full)
      if (!st) continue
      if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) continue
      if (typeof st.isDirectory !== 'function' || !st.isDirectory()) continue
      const mtime = Number(st.mtimeMs)
      if (!Number.isFinite(mtime) || now - mtime < maxAgeMs) continue
      const ok = await cleanup(full)
      if (ok !== false) cleaned += 1
    } catch {
      /* ignore individual entries */
    }
  }
  return cleaned
}

function makeProfileCleanup(profileDir) {
  return async () => {
    await cleanupProfileDir(profileDir)
  }
}

function makeChildCloser(childRef, isExitedRef, rpcRef, closeMethod, cleanup) {
  const waitExit = (ms) =>
    new Promise((resolve) => {
      const child = childRef()
      if (isExitedRef() || !child) return resolve(true)
      let done = false
      const finish = (v) => {
        if (done) return
        done = true
        resolve(v)
      }
      const timer = setTimeout(() => finish(isExitedRef()), ms)
      child.once('exit', () => {
        clearTimeout(timer)
        finish(true)
      })
    })

  return async () => {
    const rpc = rpcRef()
    try {
      if (rpc && closeMethod) await Promise.race([rpc.send(closeMethod), sleep(1500)])
    } catch {
      /* ignore */
    }
    try {
      if (rpc) rpc.close()
    } catch {
      /* ignore */
    }
    const child = childRef()
    if (!isExitedRef() && child) {
      const graceful = await waitExit(1200)
      if (!graceful && !isExitedRef()) {
        await killChildProcessTree(child)
        await waitExit(800)
      }
    }
    if (cleanup) await cleanup()
  }
}

/**
 * Build the JXA script that opens a native macOS WKWebView non-persistent login window
 * (same WebKit engine as Safari, zero external dependencies, reads HttpOnly cookies).
 */
export function buildMacWebKitScript(targetUrl = LOGIN_PAGE_URL, pollIntervalSec = 0.9) {
  const urlLit = JSON.stringify(targetUrl)
  const scopeLit = JSON.stringify(COOKIE_SCOPE)
  const interval = Number.isFinite(pollIntervalSec) && pollIntervalSec > 0 ? pollIntervalSec : 0.9
  return `
ObjC.import('Cocoa');
ObjC.import('WebKit');
ObjC.import('stdlib');

const TARGET_URL = ${urlLit};
const SCOPE = ${scopeLit};
const app = $.NSApplication.sharedApplication;
app.setActivationPolicy($.NSApplicationActivationPolicyRegular);

const writeLine = (obj) => {
  try {
    const data = $.NSString.stringWithString(JSON.stringify(obj) + '\\n').dataUsingEncoding($.NSUTF8StringEncoding);
    $.NSFileHandle.fileHandleWithStandardOutput.writeData(data);
  } catch (e) {}
};

const mainMenu = $.NSMenu.alloc.init;
const appMenuItem = $.NSMenuItem.alloc.init;
mainMenu.addItem(appMenuItem);
const appMenu = $.NSMenu.alloc.init;
appMenu.addItemWithTitleActionKeyEquivalent('Quit', 'terminate:', 'q');
appMenuItem.submenu = appMenu;

const editMenuItem = $.NSMenuItem.alloc.init;
mainMenu.addItem(editMenuItem);
const editMenu = $.NSMenu.alloc.initWithTitle('Edit');
editMenu.addItemWithTitleActionKeyEquivalent('Cut', 'cut:', 'x');
editMenu.addItemWithTitleActionKeyEquivalent('Copy', 'copy:', 'c');
editMenu.addItemWithTitleActionKeyEquivalent('Paste', 'paste:', 'v');
editMenu.addItemWithTitleActionKeyEquivalent('Select All', 'selectAll:', 'a');
editMenuItem.submenu = editMenu;
app.mainMenu = mainMenu;

ObjC.registerSubclass({
  name: 'MaasAntdigitalLoginDelegate',
  superclass: 'NSObject',
  protocols: ['NSWindowDelegate', 'WKUIDelegate'],
  methods: {
    'windowWillClose:': {
      types: ['void', ['id']],
      implementation: function () {
        writeLine({ event: 'closed' });
        $.NSApplication.sharedApplication.terminate(null);
      },
    },
    'webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:': {
      types: ['id', ['id', 'id', 'id', 'id']],
      implementation: function (webView, _cfg, action) {
        try {
          const tf = action.targetFrame;
          if (!tf || !tf.isMainFrame) webView.loadRequest(action.request);
        } catch (e) {}
        return $();
      },
    },
  },
});

const delegate = $.MaasAntdigitalLoginDelegate.alloc.init;
const config = $.WKWebViewConfiguration.alloc.init;
config.websiteDataStore = $.WKWebsiteDataStore.nonPersistentDataStore;

const frame = $.NSMakeRect(0, 0, 1080, 760);
const style = $.NSWindowStyleMaskTitled | $.NSWindowStyleMaskClosable | $.NSWindowStyleMaskMiniaturizable | $.NSWindowStyleMaskResizable;
const win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(frame, style, $.NSBackingStoreBuffered, false);
win.title = 'Maas AntDigital — 登录控制台（登录后将自动关闭）';
win.delegate = delegate;
win.center;

const webView = $.WKWebView.alloc.initWithFrameConfiguration(frame, config);
webView.UIDelegate = delegate;
webView.autoresizingMask = $.NSViewWidthSizable | $.NSViewHeightSizable;
win.contentView = webView;

webView.loadRequest($.NSURLRequest.requestWithURL($.NSURL.URLWithString(TARGET_URL)));
win.makeKeyAndOrderFront(null);
app.activateIgnoringOtherApps(true);

writeLine({ event: 'ready' });

$.NSTimer.scheduledTimerWithTimeIntervalRepeatsBlock(${interval}, true, () => {
  try {
    config.websiteDataStore.httpCookieStore.getAllCookies((nsCookies) => {
      try {
        const out = [];
        const count = nsCookies.count;
        for (let i = 0; i < count; i++) {
          const c = nsCookies.objectAtIndex(i);
          const domain = String(ObjC.unwrap(c.domain) || '').replace(/^\\./, '').toLowerCase();
          if (!(domain === SCOPE || domain.endsWith('.' + SCOPE))) continue;
          const exp = c.expiresDate;
          const isNil = !exp || exp.isNil();
          out.push({
            name: String(ObjC.unwrap(c.name) || ''),
            value: String(ObjC.unwrap(c.value) || ''),
            domain: String(ObjC.unwrap(c.domain) || ''),
            path: String(ObjC.unwrap(c.path) || '/'),
            expires: isNil ? -1 : Number(exp.timeIntervalSince1970),
          });
        }
        writeLine({ event: 'cookies', cookies: out });
      } catch (e) {}
    });
  } catch (e) {}
});

app.run;
`
}

/**
 * Launch a macOS native WKWebView (WebKit) non-persistent login window via /usr/bin/osascript.
 * Streams only antdigital.com cookies (including HttpOnly) over stdout; zero temp files.
 */
export async function openMacWebKitSession({ timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS, signal, log } = {}) {
  if (!existsSync(OSASCRIPT_BIN)) {
    throw new Error('未找到 macOS osascript，无法打开原生 WebKit 登录窗口。 · /usr/bin/osascript not found.')
  }
  let child = null
  let exited = false
  let latestCookies = []
  let buffer = ''
  const deadline = Date.now() + timeoutMs
  const close = makeChildCloser(() => child, () => exited, () => null, null, null)

  try {
    child = spawn(OSASCRIPT_BIN, ['-l', 'JavaScript'], { stdio: ['pipe', 'pipe', 'ignore'] })
    child.once('exit', () => {
      exited = true
    })
    child.once('error', () => {
      exited = true
    })

    let resolveReady
    let rejectReady
    const readyPromise = new Promise((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      buffer += chunk
      let nl
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line) continue
        try {
          const msg = JSON.parse(line)
          if (msg.event === 'ready') resolveReady()
          else if (msg.event === 'cookies' && Array.isArray(msg.cookies)) latestCookies = msg.cookies
          else if (msg.event === 'closed') exited = true
        } catch {
          /* ignore non-JSON lines */
        }
      }
    })
    child.once('exit', () => rejectReady(new Error('WebKit 登录窗口已关闭。 · The WebKit sign-in window closed.')))
    child.once('error', (err) => rejectReady(err))

    if (signal && signal.aborted) {
      const e = new Error('登录已取消。 · Sign-in was cancelled.')
      e.cancelled = true
      throw e
    }

    child.stdin.end(buildMacWebKitScript(LOGIN_PAGE_URL, POLL_MS / 1000))
    if (typeof log === 'function') log('正在打开 macOS 原生 WebKit 登录窗口… 请在窗口中登录 maas.antdigital.com 控制台。')

    await Promise.race([
      readyPromise,
      sleep(Math.min(15000, Math.max(1000, deadline - Date.now()))).then(() => {
        throw new Error('启动 macOS 原生 WebKit 登录窗口超时。 · Timed out starting macOS WebKit sign-in window.')
      }),
    ])

    return {
      child,
      engine: 'webkit',
      getCookies: async () => latestCookies,
      close,
      isClosed: () => exited,
    }
  } catch (e) {
    await close()
    throw e
  }
}

/**
 * Launch a Firefox-family browser with a throw-away profile and connect via W3C WebDriver BiDi.
 */
export async function openFirefoxBiDiSession({
  browserPath,
  headless = false,
  timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
  signal,
  log,
} = {}) {
  const exe = browserPath || findBrowser()
  await sweepStaleProfiles().catch(() => {})
  const port = await findFreePort()
  const profileDir = mkdtempSync(join(tmpdir(), 'maas-antdigital-ff-login-'))
  const args = ['--no-remote', '-profile', profileDir, '--remote-debugging-port', String(port)]
  if (headless) args.push('--headless')
  args.push(LOGIN_PAGE_URL)

  let child = null
  let exited = false
  let rpc = null
  let windowTracker = null
  const deadline = Date.now() + timeoutMs
  const close = makeChildCloser(() => child, () => exited, () => rpc, 'browser.close', makeProfileCleanup(profileDir))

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
    if (typeof log === 'function') log('正在打开 Firefox 系默认浏览器窗口… 请在窗口中登录 maas.antdigital.com 控制台。')
    rpc = await waitBiDiConnect(port, deadline, () => exited)
    windowTracker = makeWindowCloseTracker({ graceMs: 8000, startedAt: Date.now(), requiredMisses: 2 })
    return {
      child,
      engine: 'bidi',
      profileDir,
      exe,
      port,
      getCookies: async () => {
        const res = await rpc.send('storage.getCookies', {})
        return res && Array.isArray(res.cookies) ? res.cookies : []
      },
      close,
      isClosed: () => exited,
      isWindowClosed: async () => {
        if (exited) return true
        if (!rpc || !windowTracker) return false
        let tree
        try {
          tree = await rpc.send('browsingContext.getTree', {})
        } catch {
          return false
        }
        const contexts = Array.isArray(tree && tree.contexts) ? tree.contexts : []
        return windowTracker.observe(contexts.length)
      },
    }
  } catch (e) {
    await close()
    throw e
  }
}

/**
 * Launch a browser session matching the chosen engine ('cdp' | 'bidi' | 'webkit').
 * Returns a session object with getCookies(), close(), and isClosed().
 */
export async function openBrowserSession({
  browserPath,
  engine = 'cdp',
  headless = false,
  timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
  signal,
  log,
} = {}) {
  if (engine === 'webkit') {
    return openMacWebKitSession({ timeoutMs, signal, log })
  }
  if (engine === 'bidi') {
    return openFirefoxBiDiSession({ browserPath, headless, timeoutMs, signal, log })
  }

  const exe = browserPath || findBrowser()
  await sweepStaleProfiles().catch(() => {})
  const profileDir = mkdtempSync(join(tmpdir(), 'maas-antdigital-login-'))
  const args = buildChromiumCdpArgs({ exe, profileDir, headless })
  let child = null
  let exited = false
  let cdp = null
  let targetsObserved = false
  const deadline = Date.now() + timeoutMs
  const windowTracker = makeWindowCloseTracker({ requiredMisses: 2 })
  const close = makeChildCloser(() => child, () => exited, () => cdp, 'Browser.close', makeProfileCleanup(profileDir))

  try {
    child = spawn(exe, args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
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
    cdp = pipeJsonRpcConnect(child, deadline)
    const ready = await Promise.race([
      cdp.send('Browser.getVersion').then(() => true),
      sleep(Math.max(1000, Math.min(10000, deadline - Date.now()))).then(() => false),
    ])
    if (!ready) {
      const e = new Error('浏览器没有通过 CDP pipe 就绪。 · The browser did not become ready over the CDP pipe.')
      e.timeout = true
      throw e
    }
    // Some Chromium forks (e.g. ego lite) open the CDP pipe on a fresh --user-data-dir
    // without creating an initial page target for the CLI URL argument; open one via CDP.
    try {
      await sleep(500)
      const targets = await cdp.send('Target.getTargets')
      targetsObserved = true
      windowTracker.markSeen()
      const pages = Array.isArray(targets && targets.targetInfos)
        ? targets.targetInfos.filter((t) => t && t.type === 'page')
        : []
      const hasLoginTab = pages.some((t) => /antdigital\.com|alipay\.com/i.test(String(t.url || '')))
      if (pages.length === 0 || (!hasLoginTab && pages.every((t) => !t.url || /^(about:blank|chrome:\/\/newtab)/i.test(t.url)))) {
        await cdp.send('Target.createTarget', { url: LOGIN_PAGE_URL })
        windowTracker.markSeen()
      }
    } catch {
      /* ignore target check failures */
    }
    return {
      child,
      cdp,
      engine: 'cdp',
      profileDir,
      exe,
      getCookies: async () => {
        const out = await cdp.send('Storage.getCookies')
        return out && Array.isArray(out.cookies) ? out.cookies : []
      },
      close,
      isClosed: () => exited,
      isWindowClosed: async () => {
        if (exited) return true
        let targets
        try {
          targets = await cdp.send('Target.getTargets')
        } catch {
          return false
        }
        if (!targetsObserved) {
          targetsObserved = true
          windowTracker.markSeen()
          return false
        }
        const pages = Array.isArray(targets && targets.targetInfos)
          ? targets.targetInfos.filter((t) => t && t.type === 'page')
          : []
        return windowTracker.observe(pages.length)
      },
    }
  } catch (e) {
    await close()
    throw e
  }
}

/**
 * Wait until `validate(cookieHeader)` accepts the cookies captured from the
 * browser session (CDP, Firefox WebDriver BiDi, or macOS native WKWebView).
 * Resolves with { ok, cookie, meta } or throws on cancel, window close, or timeout.
 * Always closes the window and removes any temporary profile.
 */
export async function signInWithBrowser({
  validate,
  signal,
  timeoutMs = DEFAULT_LOGIN_TIMEOUT_MS,
  browserPath,
  engine = 'cdp',
  headless = false,
  log,
  openSession,
} = {}) {
  if (typeof validate !== 'function') throw new Error('validate callback is required')
  const deadline = Date.now() + timeoutMs
  const session = await (openSession || openBrowserSession)({ browserPath, engine, headless, timeoutMs, signal, log })
  let last = ''
  const windowClosedError = () => {
    const e = new Error('浏览器窗口被关闭了。 · The browser window was closed.')
    e.cancelled = true
    return e
  }
  try {
    while (Date.now() < deadline) {
      if (signal && signal.aborted) {
        const e = new Error('登录已取消。 · Sign-in was cancelled.')
        e.cancelled = true
        throw e
      }
      if (session.isClosed && session.isClosed()) throw windowClosedError()
      if (typeof session.isWindowClosed === 'function') {
        let closed = false
        try {
          closed = await session.isWindowClosed()
        } catch {
          closed = false
        }
        if (closed) throw windowClosedError()
      }
      let cookies = null
      try {
        if (typeof session.getCookies === 'function') {
          cookies = await session.getCookies()
        } else if (session.cdp && typeof session.cdp.send === 'function') {
          const out = await session.cdp.send('Storage.getCookies')
          cookies = out && out.cookies
        }
      } catch {
        cookies = null
      }
      const header = cookieHeaderFrom(cookies)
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
