import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/* ══════════════════════════════════════════════════════════════
   诊断包默认只导出日志计数，不导出原文；仍允许导出的配置摘要必须经全局脱敏。
   ══════════════════════════════════════════════════════════════ */

const ROOT = join(__dirname, '..', '..', '..')
const require_ = createRequire(import.meta.url)

const diagnostics = require_(join(ROOT, 'electron/core/diagnostics.cjs')) as {
  build: () => { text: string; file: string; logLines: number; errorCount: number }
}
const redact = require_(join(ROOT, 'electron/core/redact.cjs')) as {
  remember: (value: string, label?: string) => void
  forget: (value: string) => void
}
const paths = require_(join(ROOT, 'electron/core/paths.cjs')) as {
  DIRS: { logs: string }
  configFile: () => string
}
const logCore = require_(join(ROOT, 'electron/core/log.cjs')) as { dayStamp: () => string }

/** 假密钥一律**运行时拼串**：整串写在文件里会被 GitHub secret scanning 挡住 push */
const fake = (...parts: string[]) => parts.join('')

const PATTERN_SECRET = fake('github', '_pat_', 'F'.repeat(22)) // 老窄正则认不出这一类
const NAMED_SECRET = '诊断测试值.9f2c7a41' // 不匹配模式，只能靠登记识别
const LOG_SECRET = fake('github', '_pat_', 'G'.repeat(22))
const LOG_MESSAGES = ['诊断夹具：普通日志', `诊断夹具：警告 ${LOG_SECRET}`, '诊断夹具：错误明细']
let dataDir: string | undefined

beforeAll(() => {
  const runsDir = join(ROOT, 'data', 'harbor-test', 'runs')
  mkdirSync(runsDir, { recursive: true })
  dataDir = mkdtempSync(join(runsDir, 'diagnostics-redaction-'))
  vi.stubEnv('HARBOR_UNIT_TEST_DATA_DIR', dataDir)
  expect(paths.configFile()).toBe(join(dataDir, 'config.json'))

  writeFileSync(
    paths.configFile(),
    JSON.stringify({ assistant: { name: `诊断助手 ${PATTERN_SECRET} / ${NAMED_SECRET}` } }),
    'utf8',
  )
  redact.remember(NAMED_SECRET, '测试Key')
})

afterAll(() => {
  redact.forget(NAMED_SECRET)
  vi.unstubAllEnvs()
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

function buildReport() {
  const result = diagnostics.build()
  expect(readFileSync(result.file, 'utf8')).toBe(result.text)
  return result
}

describe('诊断包 / 默认不导出日志原文', () => {
  it('只导出计数，普通日志、警告和错误的正文都不出包', () => {
    /* 使用内核的目录与日期口径，直接写入以模拟未预先脱敏的旧日志。 */
    mkdirSync(paths.DIRS.logs, { recursive: true })
    writeFileSync(
      join(paths.DIRS.logs, `${logCore.dayStamp()}.log`),
      LOG_MESSAGES.map((message, i) => `[${['INFO', 'WARN', 'ERROR'][i]}] ${message}\n`).join(''),
      'utf8',
    )

    const { text, logLines, errorCount } = buildReport()
    expect({ logLines, errorCount }).toEqual({ logLines: 3, errorCount: 2 })
    expect(text).toContain('## 日志摘要（最近 3 行，不含原文）\n- ERROR/WARN: 2 条')
    expect(text).not.toContain('诊断夹具：') // 连脱敏后的日志正文也不能出包
    expect(text).not.toContain(LOG_SECRET)
  })
})

describe('诊断包 / 仍导出的内容必须脱敏', () => {
  it('保留显式配置的助手名字，按模式和记名分别打码', () => {
    const { text } = buildReport()
    expect(text).toContain('- 名字: 诊断助手 ***已隐藏*** / ***测试Key***')
    expect(text).not.toContain(PATTERN_SECRET)
    expect(text).not.toContain(NAMED_SECRET)
  })
})

describe('诊断包 / 判据只有一处', () => {
  const src = () => readFileSync(join(ROOT, 'electron/core/diagnostics.cjs'), 'utf8')

  it('★ 调的是 redact 主入口，不是自己写的正则', () => {
    const text = src()
    expect(text).toContain("require('./redact.cjs')")
    expect(text).toContain('redact.redact(')
  })

  it('★ 老那份窄正则已经没了（sk- / Bearer / api_key= 三条）', () => {
    const text = src()
    expect(text).not.toContain('(sk-|Bearer')
    expect(text).not.toContain('api[_-]?key"?')
  })

  it('★ 零调用的 mask() 已删除，导出里也没有它', () => {
    const text = src()
    expect(text).not.toContain('function mask')
    expect(text).not.toContain('module.exports = { build, mask }')
    expect(text).toContain('module.exports = { build }')
  })
})
