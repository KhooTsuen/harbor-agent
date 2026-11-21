import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import copy from '../electron/core/data-migrate-copy.cjs'
import migration from '../electron/core/data-migrate.cjs'

const tmp = fileURLToPath(new URL('../tmp/', import.meta.url))

function fixture(t) {
  const root = mkdtempSync(join(tmp, 'data-migrate-regression-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const from = join(root, 'from')
  const to = join(root, 'to')
  mkdirSync(from)
  mkdirSync(to)
  return { root, from, to }
}

test('复制进度回调中新增会话：不切指针且保留源和未完成目标', async (t) => {
  const paths = fixture(t)
  const sessions = join(paths.from, 'sessions')
  mkdirSync(sessions)
  for (let i = 0; i < 64; i++) writeFileSync(join(sessions, `session-${i}.jsonl`), '{}\n')
  const late = join(sessions, 'late.jsonl')
  let injected = false
  let switched = false
  const result = await migration.migrate({
    ...paths,
    onProgress() {
      writeFileSync(late, '{"late":true}\n')
      injected = true
    },
    switchPointer() {
      switched = true
      return { ok: true }
    },
  })
  assert.equal(injected, true)
  assert.equal(result.ok, false)
  assert.equal(result.phase, 'verify')
  assert.match(result.error, /迁移期间有 1 个用户文件新增、删除或改动/)
  assert.equal(switched, false)
  assert.equal(result.concurrentChanges.some(({ rel }) => rel === join('sessions', 'late.jsonl')), true)
  assert.equal(readFileSync(late, 'utf8'), '{"late":true}\n')
  assert.equal(JSON.parse(readFileSync(join(paths.to, migration.STATE_NAME), 'utf8')).phase, 'verify_failed')
})

test('空快照也识别新增业务文件；新日志仍可容忍', async (t) => {
  const paths = fixture(t)
  const source = await copy.snapshot(paths.from)
  assert.deepEqual(source, [])
  mkdirSync(join(paths.from, 'logs'))
  writeFileSync(join(paths.from, 'logs', 'runtime.log'), 'diagnostic')
  assert.equal((await migration.verify({ ...paths, source })).ok, true)
  mkdirSync(join(paths.from, 'chat'))
  writeFileSync(join(paths.from, 'chat', 'user.txt'), 'user content')
  const result = await migration.verify({ ...paths, source })
  assert.equal(result.ok, false)
  assert.deepEqual(result.sourceChanges.map(({ rel }) => rel), [join('chat', 'user.txt')])
})

test('最终复查可抓到哈希校验期间新增的用户文件', async (t) => {
  const paths = fixture(t)
  for (let i = 0; i < 64; i++) writeFileSync(join(paths.from, `file-${i}.txt`), 'fixture')
  const source = await copy.snapshot(paths.from)
  await copy.copyTree(paths)
  const result = await migration.verify({
    ...paths,
    source,
    onProgress() { writeFileSync(join(paths.from, 'new-user-file.txt'), 'added during verification') },
  })
  assert.equal(result.ok, false)
  assert.equal(result.checked, 64)
  assert.deepEqual(result.sourceChanges.map(({ rel }) => rel), ['new-user-file.txt'])
})

test('识别同尺寸改写和删除的用户文件', async (t) => {
  const paths = fixture(t)
  const changed = join(paths.from, 'changed.txt')
  const deleted = join(paths.from, 'deleted.txt')
  writeFileSync(changed, 'abc')
  writeFileSync(deleted, 'abc')
  const source = await copy.snapshot(paths.from)
  await copy.copyTree(paths)
  writeFileSync(changed, 'def')
  utimesSync(changed, 1, 1)
  rmSync(deleted)
  const result = await migration.verify({ ...paths, source })
  assert.equal(result.ok, false)
  assert.deepEqual(result.sourceChanges.map(({ rel }) => rel).sort(), ['changed.txt', 'deleted.txt'])
})

test('镜像同步保留装机指针，并排除源的指针和两侧 data', { skip: process.platform !== 'win32' }, (t) => {
  const { from, to } = fixture(t)
  const script = readFileSync(new URL('./update-installed.bat', import.meta.url), 'utf8')
  const flags = script.match(/^robocopy "%REPO_APP%" "%DST%" (.+)$/m)?.[1]
  assert.ok(flags)
  const args = [...flags.matchAll(/"([^"]*)"|([^\s"]+)/g)].map(([, quoted, bare]) =>
    (quoted ?? bare).replace('%REPO_APP%', from).replace('%DST%', to),
  )
  const run = () => {
    const result = spawnSync('robocopy.exe', [from, to, ...args], { encoding: 'utf8' })
    assert.ifError(result.error)
    assert.ok(result.status >= 0 && result.status < 8, result.stdout + result.stderr)
    assert.equal(readFileSync(join(to, 'data-location.json'), 'utf8'), 'installed pointer')
    assert.equal(readFileSync(join(to, 'data', 'fixture.txt'), 'utf8'), 'installed fixture')
    assert.equal(readFileSync(join(to, 'new.txt'), 'utf8'), 'new program')
  }
  mkdirSync(join(from, 'data'))
  mkdirSync(join(to, 'data'))
  writeFileSync(join(from, 'data', 'fixture.txt'), 'source fixture')
  writeFileSync(join(to, 'data', 'fixture.txt'), 'installed fixture')
  writeFileSync(join(to, 'data-location.json'), 'installed pointer')
  writeFileSync(join(from, 'new.txt'), 'new program')
  run()
  writeFileSync(join(from, 'data-location.json'), 'source pointer')
  run()
})
