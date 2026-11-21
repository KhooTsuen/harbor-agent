import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import test from 'node:test'

const root = resolve(import.meta.dirname, '..')

test('未隔离加载自检模块时主动拒绝，不依赖写盘权限', () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(HARBOR_UNIT_TEST(_DATA_DIR)?|NODE_OPTIONS)$/i.test(key)))
  const run = spawnSync(process.execPath, [
    '--permission', `--allow-fs-read=${root}`, '--input-type=module', '-e',
    'await import("./scripts/selftest/env.mjs")',
  ], { cwd: root, env, encoding: 'utf8', timeout: 10000 })
  assert.ifError(run.error)
  assert.equal(run.status, 1)
  assert.match(run.stderr, /Error: 拒绝自检：必须从官方入口启动/)
  assert.doesNotMatch(run.stderr, /ERR_ACCESS_DENIED/)
})
