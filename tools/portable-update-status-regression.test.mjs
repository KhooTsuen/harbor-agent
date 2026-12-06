import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import test from 'node:test'
import status from '../electron/core/portable-update-status.cjs'

async function fixture(t) {
  const repository = await mkdtemp(join(tmpdir(), 'harbor-status-test-'))
  t.after(() => rm(repository, { recursive: true, force: true }))
  const install = join(repository, 'dist-portable', 'Harbor')
  const appDir = join(install, 'resources', 'app')
  const base = join(repository, 'dist-portable', '.sync-candidate-three')
  const transaction = join(base, 'program-backup-fixture')
  await mkdir(appDir, { recursive: true })
  const write = (dir, file, value) => writeFile(join(dir, file), JSON.stringify(value))
  const read = (extra) => status.portableUpdateStatus({ appDir, execPath: join(install, 'Harbor.exe'), packaged: true, platform: 'win32', repository, ...extra })
  return { repository, appDir, base, transaction, write, read }
}

test('读取真实清单投影，不把完整清单、任意字段或密钥返回给界面', async (t) => {
  const f = await fixture(t)
  const info = { version: '1.2.3-beta.1', channel: 'candidate', gitCommit: 'a'.repeat(40), gitDirty: true, buildTime: '2026-11-23T01:00:00Z', sha256: { file: 'private' } }
  await f.write(f.appDir, 'build-info.json', info)
  const result = await f.read()
  assert.equal(result.build.version, info.version)
  assert.equal(result.build.manifestHash, createHash('sha256').update(JSON.stringify(info)).digest('hex'))
  assert.equal(result.build.sha256, undefined)
  assert.equal(result.sync.state, 'clean')
  assert.equal((await f.read({ packaged: false })).sync.state, 'unmanaged')
  assert.equal((await f.read({ execPath: join(f.repository, 'Harbor.exe') })).sync.state, 'unmanaged')
})

test('准备中断、待恢复、回滚中、完成分别显示正确的下一步', async (t) => {
  const f = await fixture(t)
  await mkdir(f.transaction, { recursive: true })
  assert.deepEqual((await f.read()).sync.actions, ['--rollback'])
  await f.write(f.transaction, 'intent.json', { version: 1 })
  assert.deepEqual((await f.read()).sync.actions, ['--resume', '--rollback'])
  await f.write(f.transaction, 'plan.json', { version: 1 })
  assert.equal((await f.read()).sync.state, 'pending')
  await f.write(f.transaction, 'rollback.json', { status: 'rolling-back' })
  const rollback = (await f.read()).sync
  assert.equal(rollback.state, 'rolling-back')
  assert.deepEqual(rollback.actions, ['--rollback'])
  await f.write(f.transaction, 'finished.json', { status: 'committed' })
  const done = (await f.read()).sync
  assert.equal(done.state, 'clean')
  assert.equal(done.backup, f.transaction)
  assert.equal(done.actions, undefined)
})

test('异常清单、重复事务或重定向目录不会显示成可恢复', async (t) => {
  const f = await fixture(t)
  await mkdir(f.transaction, { recursive: true })
  await mkdir(join(f.base, 'program-backup-duplicate'))
  assert.equal((await f.read()).sync.state, 'unknown')
  await f.write(f.transaction, 'finished.json', { status: 'unknown' })
  assert.equal((await f.read()).sync.state, 'unknown')
  await symlink(f.appDir, join(f.base, 'program-backup-link'), 'junction')
  await f.write(f.transaction, 'finished.json', { status: 'committed' })
  await f.write(join(f.base, 'program-backup-duplicate'), 'finished.json', { status: 'committed' })
  assert.equal((await f.read()).sync.state, 'unknown')
})
