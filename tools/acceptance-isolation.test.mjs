import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { makeRunDir, runFixtures } from './acceptance-fixtures.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const ENTRY = join(import.meta.dirname, 'acceptance.mjs')

// Do not give the rejected entry permission to start a child, or access any data.
function runRejected(args) {
  return spawnSync(process.execPath, ['--permission', `--allow-fs-read=${ENTRY}`, ENTRY, ...args], {
    encoding: 'utf8', cwd: ROOT, timeout: 5000,
  })
}

test('旧入口默认拒绝；拒绝路径无需文件读写或子进程权限', () => {
  const result = runRejected([])
  assert.ifError(result.error)
  assert.equal(result.status, 2, result.stderr)
  assert.match(result.stderr, /NOT_RUN/)
  assert.doesNotMatch(result.stderr, /ERR_ACCESS_DENIED/)
})

test('带旧参数、混合夹具参数都不访问应用或更改假配置和凭证', () => {
  const dir = makeRunDir(ROOT)
  const data = join(dir, 'data')
  try {
    mkdirSync(data)
    const markers = { 'config.json': 'fixture configuration', 'credentials.json': 'fixture credential marker' }
    for (const [file, text] of Object.entries(markers)) writeFileSync(join(data, file), text)
    for (const args of [[`--app=${dir}`, '--port=9338', '--inspect'], ['--fixtures', `--app=${dir}`]]) {
      const result = runRejected(args)
      assert.ifError(result.error)
      assert.equal(result.status, 2, result.stderr)
      assert.match(result.stderr, /NOT_RUN/)
      assert.doesNotMatch(result.stderr, /ERR_ACCESS_DENIED|fixture credential marker/)
    }
    assert.deepEqual(readdirSync(dir), ['data'])
    assert.deepEqual(readdirSync(data).sort(), Object.keys(markers).sort())
    for (const [file, text] of Object.entries(markers)) assert.equal(readFileSync(join(data, file), 'utf8'), text)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Windows 验收拒绝重定向到日用目录的 junction', { skip: process.platform !== 'win32' }, () => {
  const dir = makeRunDir(ROOT)
  try {
    const repo = join(dir, 'repo')
    const privateData = join(dir, 'daily-fixture')
    mkdirSync(repo)
    mkdirSync(privateData)
    symlinkSync(privateData, join(repo, 'data'), 'junction')
    assert.throws(() => runFixtures(repo), /拒绝使用非普通验收目录/)
    assert.deepEqual(readdirSync(privateData), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('显式 Windows 夹具实跑两种适配器并清理独占运行目录', { skip: process.platform !== 'win32' }, () => {
  const sentinel = makeRunDir(ROOT)
  try {
    const result = spawnSync(process.execPath, [ENTRY, '--fixtures'], {
      encoding: 'utf8', cwd: ROOT, timeout: 40_000,
      env: { ...process.env, CODEX_HOME: sentinel, OPENAI_API_KEY: 'fixture-marker',
        HARBOR_E2E_API_KEY: 'fixture-marker', HARBOR_E2E_EPHEMERAL_CREDENTIALS: 'fixture-marker',
        HARBOR_UNIT_TEST_DATA_DIR: sentinel, HTTPS_PROXY: 'https://proxy.invalid' },
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /FIXTURE_PASS API SSE/)
    assert.match(result.stdout, /FIXTURE_PASS Codex CLI JSONL/)
    assert.deepEqual(readdirSync(sentinel), [])
    assert.equal(readdirSync(dirname(sentinel)).some((name) => name.startsWith(`acceptance-${result.pid}-`)), false)
  } finally {
    rmSync(sentinel, { recursive: true, force: true })
  }
})
