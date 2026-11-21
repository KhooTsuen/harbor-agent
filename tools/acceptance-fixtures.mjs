import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const ROOT = fileURLToPath(new URL('../', import.meta.url))
const PROMPT = 'Reply with the fixture token.'
const ANSWER = 'WINDOWS_ACCEPTANCE_FIXTURE'
const BASE_URL = 'https://acceptance.invalid/v1'

export function makeRunDir(root) {
  let base = realpathSync(root)
  for (const part of ['data', 'harbor-test', 'runs']) {
    base = join(base, part)
    try {
      mkdirSync(base)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    if (!lstatSync(base).isDirectory() || realpathSync(base).toLowerCase() !== base.toLowerCase()) {
      throw new Error(`拒绝使用非普通验收目录：${base}`)
    }
  }
  return mkdtempSync(join(base, `acceptance-${process.pid}-`))
}

function fixtureEnv(dir) {
  const systemRoot = process.env.SystemRoot
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error('Windows SystemRoot 无效')
  const home = join(dir, 'home')
  const temp = join(dir, 'temp')
  const local = join(home, 'local')
  const roaming = join(home, 'roaming')
  const codex = join(home, 'codex')
  for (const path of [temp, local, roaming, codex]) mkdirSync(path, { recursive: true })
  return {
    SystemRoot: systemRoot,
    ComSpec: join(systemRoot, 'System32', 'cmd.exe'),
    PATH: join(systemRoot, 'System32'),
    USERPROFILE: home,
    HOME: home,
    APPDATA: roaming,
    LOCALAPPDATA: local,
    TEMP: temp,
    TMP: temp,
    CODEX_HOME: codex,
    HARBOR_UNIT_TEST: '1',
    HARBOR_UNIT_TEST_DATA_DIR: dir,
    HARBOR_FIXTURE_NODE: process.execPath,
    HARBOR_FIXTURE_PARENT: String(process.pid),
  }
}

export function runFixtures(root) {
  const dir = makeRunDir(root)
  try {
    const env = fixtureEnv(dir)
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--worker'], {
      cwd: dir, env, stdio: 'inherit', windowsHide: true, timeout: 30_000,
    })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`夹具子进程退出：${result.status ?? result.signal}`)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}

async function checkApi() {
  const original = globalThis.fetch
  let requests = 0
  globalThis.fetch = async (url, request) => {
    requests += 1
    assert.equal(url, `${BASE_URL}/chat/completions`)
    assert.equal(request.method, 'POST')
    assert.equal(request.headers.Authorization, 'Bearer acceptance-fixture')
    const body = JSON.parse(request.body)
    assert.equal(body.model, 'deepseek-chat')
    assert.equal(body.messages.at(-1).content, PROMPT)
    assert.equal(body.stream, true)
    return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: ANSWER }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
  }
  try {
    const llm = require('../electron/core/llm.cjs')
    const result = await llm.chatStream({
      baseUrl: BASE_URL, apiKey: 'acceptance-fixture', model: 'deepseek-chat',
      messages: [{ role: 'user', content: PROMPT }], signal: AbortSignal.timeout(5000),
    })
    assert.equal(requests, 1)
    assert.equal(result.content, ANSWER)
    assert.equal(result.sawDone, true)
  } finally {
    globalThis.fetch = original
  }
}

async function checkCodex(dir) {
  // cmd expands %...% even inside quotes; reject such fixture launcher paths.
  assert.doesNotMatch(dir, /[%!]/, '验收路径包含 cmd 特殊字符')
  const launcher = join(dir, 'fixture.cmd')
  writeFileSync(launcher, '@echo off\r\n"%HARBOR_FIXTURE_NODE%" "%~dp0fixture.mjs" %*\r\n', { flag: 'wx' })
  writeFileSync(join(dir, 'fixture.mjs'), `
import assert from 'node:assert/strict'
import { join } from 'node:path'
assert.deepEqual(process.argv.slice(2), ['exec', '--json', '-s', 'read-only', '--skip-git-repo-check', '-'])
assert.equal(process.env.CODEX_HOME, join(process.cwd(), 'home', 'codex'))
assert.equal(process.env.USERPROFILE, join(process.cwd(), 'home'))
assert.equal(process.env.OPENAI_API_KEY, undefined)
assert.equal(process.env.HARBOR_E2E_API_KEY, undefined)
assert.equal(process.env.HARBOR_E2E_EPHEMERAL_CREDENTIALS, undefined)
assert.equal(process.env.HTTPS_PROXY, undefined)
let prompt = ''
process.stdin.setEncoding('utf8')
for await (const chunk of process.stdin) prompt += chunk
assert.ok(prompt.includes(${JSON.stringify(PROMPT)}))
for (const event of ${JSON.stringify([
    { type: 'thread.started', thread_id: 'fixture-thread' },
    { type: 'item.completed', item: { type: 'agent_message', text: ANSWER } },
    { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
  ])}) console.log(JSON.stringify(event))
`, { flag: 'wx' })
  const codex = require('../electron/core/codex-cli.cjs')
  const result = await codex.chatStream({
    provider: { codexPath: launcher, codexHome: process.env.CODEX_HOME }, model: 'codex-cli',
    messages: [{ role: 'user', content: PROMPT }], cwd: dir, disableHarborMcp: true,
    signal: AbortSignal.timeout(5000),
  })
  assert.equal(result.content, ANSWER)
  assert.equal(result.threadId, 'fixture-thread')
  assert.equal(result.sawDone, true)
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const dir = process.cwd()
  assert.deepEqual(process.argv.slice(2), ['--worker'])
  assert.equal(process.env.HARBOR_FIXTURE_PARENT, String(process.ppid))
  assert.match(basename(dir), new RegExp(`^acceptance-${process.ppid}-[a-zA-Z0-9]+$`))
  assert.equal(dirname(dir).toLowerCase(), join(realpathSync(ROOT), 'data', 'harbor-test', 'runs').toLowerCase())
  assert.equal(realpathSync(dir).toLowerCase(), dir.toLowerCase())
  assert.equal(process.env.HARBOR_UNIT_TEST, '1')
  const paths = require('../electron/core/paths.cjs')
  assert.equal(process.env.HARBOR_UNIT_TEST_DATA_DIR, dir)
  assert.equal(paths.DIRS.data, dir)
  await checkApi()
  console.log('FIXTURE_PASS API SSE（进程内响应）')
  await checkCodex(dir)
  console.log('FIXTURE_PASS Codex CLI JSONL（Windows 命令夹具，非真实 Codex）')
}
