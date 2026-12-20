// 静态卫生、隐私扫描、交付物元数据、_internal 契约完整性测试
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { _internal } from '../index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const source = (f) => readFileSync(join(ROOT, f), 'utf8')

test('AC-29: 源码卫生与隐私检查（index.mjs / opencode.mjs / browser-login.mjs / icon.mjs）', () => {
  for (const f of ['index.mjs', 'opencode.mjs', 'browser-login.mjs', 'icon.mjs']) {
    const src = source(f)
    assert.ok(!/console\./.test(src), f + ' 含 console.*')
    assert.ok(!/process\.env/.test(src), f + ' 含 process.env')
    assert.ok(!/\/Users\/|\/home\//.test(src), f + ' 含本机用户路径')
    assert.ok(!/insecureTLS|rejectUnauthorized\s*:\s*false/.test(src), f + ' 含 TLS 旁路')
    assert.ok(!/1[3-9]\d{9}/.test(src), f + ' 疑似真实手机号')
  }
  for (const f of ['index.mjs', 'opencode.mjs']) {
    const src = source(f)
    assert.ok(!/[A-Za-z]:\\/.test(src), f + ' 含本机盘符路径')
    const urls = src.match(/https?:\/\/[^\s'"`\\)]+/g) || []
    if (f === 'index.mjs') assert.ok(urls.length > 0, 'index.mjs 应含厂商端点常量')
    for (const u of urls) {
      assert.ok(
        u.startsWith('https://maas.antdigital.com') || u.startsWith('https://maas-api.antdigital.com'),
        f + ' 出现非白名单 URL: ' + u,
      )
    }
  }
})

test('AC-30: package.json 元数据', () => {
  const pkg = JSON.parse(source('package.json'))
  assert.strictEqual(pkg.name, 'maas-antdigital')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.strictEqual(pkg.type, 'module')
  assert.strictEqual(pkg.main, './opencode.mjs')
  for (const f of ['index.mjs', 'opencode.mjs', 'browser-login.mjs', 'icon.mjs', 'README.md', 'LICENSE']) {
    assert.ok(pkg.files.includes(f), 'files 缺 ' + f)
  }
  for (const k of ['opencode', 'opencode-plugin', 'magpie', 'magpie-plugin', 'antdigital', 'maas']) {
    assert.ok(pkg.keywords.includes(k), 'keywords 缺 ' + k)
  }
  assert.strictEqual(pkg.license, 'MIT')
  assert.ok(!pkg.dependencies || Object.keys(pkg.dependencies).length === 0, '不得有运行时依赖')
  assert.ok(!pkg.devDependencies || Object.keys(pkg.devDependencies).length === 0, '不得有构建依赖')
  assert.strictEqual(pkg.magpie && pkg.magpie.name, 'Maas AntDigital')
  assert.strictEqual(pkg.author, 'xiyingruyi')
  assert.ok(Array.isArray(pkg.contributors) && pkg.contributors.some((c) => /SnarkyGhost/.test(c)))
  assert.strictEqual(pkg.repository && pkg.repository.url, 'git+https://github.com/xiyingruyi/magpie-maas-antdigital.git')
  assert.ok(typeof pkg.description === 'string' && pkg.description.length > 0)
  assert.ok(!('./src' in pkg) && !pkg.bin, '不应有构建产物/二进制入口')
})

test('AC-30: LICENSE 为标准 MIT 正文并保留原作者版权', () => {
  const lic = source('LICENSE')
  assert.ok(/MIT License/.test(lic), 'LICENSE 应含 MIT License 标题')
  assert.ok(/Permission is hereby granted, free of charge/.test(lic))
  assert.ok(/THE SOFTWARE IS PROVIDED "AS IS"/.test(lic))
  assert.ok(/Copyright \(c\) 2026 SnarkyGhost/.test(lic))
  assert.ok(/Copyright \(c\) 2026 xiyingruyi/.test(lic))
})

test('AC-30: README 锚点串、小节覆盖与占位符纪律', () => {
  const readme = source('README.md')
  for (const s of ['maas.antdigital.com', 'Cookie', 'plugin-auth.json', 'maas-api-antdigital', 'maas-antdigital']) {
    assert.ok(readme.includes(s), 'README 缺 ' + s)
  }
  assert.ok(!/hmac%20[A-Za-z0-9%]{20,}/.test(readme), 'README 疑似携带真实 cookie')
  assert.ok(!/1[3-9]\d{9}/.test(readme), 'README 疑似真实手机号')
  assert.ok(!/[A-Za-z]:\\/.test(readme), 'README 含本机盘符路径')
  assert.ok(!/\/Users\/|\/home\//.test(readme), 'README 含本机用户路径')
  for (const p of ['<apiKey>', '<cookie>', '<model>']) assert.ok(readme.includes(p), 'README 缺占位符 ' + p)
  const headings = readme
    .split(/\r?\n/)
    .filter((l) => /^#{1,3}\s/.test(l))
    .join('\n')
  for (const topic of ['功能', '安装', '登录', '隐私', '额度', '模型', '故障排查', '迁移', '兼容性', '许可证']) {
    assert.ok(headings.includes(topic), 'README 标题缺少小节主题：' + topic)
  }
})

test('§9.2 _internal 契约完整性', () => {
  const names = [
    'ID',
    'DISPLAY_NAME',
    'NPM',
    'CHAT_BASE',
    'CONSOLE_BASE',
    'MODELS_URL',
    'DEFAULT_CONTEXT',
    'DEFAULT_OUTPUT',
    'normalizeApiKey',
    'normalizeCookie',
    'scrub',
    'isExpired',
    'findTenantId',
    'maskedUserLabel',
    'formatMoney',
    'isNonChatModel',
    'isVisionModel',
    'modelFromRow',
    'modelsFromList',
    'buildUsage',
  ]
  for (const k of names) assert.ok(k in _internal, '_internal 缺少 ' + k)
  assert.strictEqual(_internal.DISPLAY_NAME, 'Maas AntDigital')
  assert.strictEqual(_internal.NPM, '@ai-sdk/openai-compatible')
  assert.strictEqual(_internal.CHAT_BASE, 'https://maas-api.antdigital.com/v1')
  assert.strictEqual(_internal.CONSOLE_BASE, 'https://maas.antdigital.com')
  assert.strictEqual(_internal.MODELS_URL, 'https://maas-api.antdigital.com/v1/models?limit=100')
  assert.strictEqual(_internal.DEFAULT_CONTEXT, 128000)
  assert.strictEqual(_internal.DEFAULT_OUTPUT, 32000)
  for (const fn of ['normalizeApiKey', 'normalizeCookie', 'scrub', 'isExpired', 'findTenantId', 'maskedUserLabel', 'formatMoney', 'isNonChatModel', 'isVisionModel', 'modelFromRow', 'modelsFromList', 'buildUsage']) {
    assert.strictEqual(typeof _internal[fn], 'function', '_internal.' + fn + ' 应为函数')
  }
})
