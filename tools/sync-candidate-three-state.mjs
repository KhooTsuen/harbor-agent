import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, open, readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { info, plainDir, validatePaths } from './sync-candidate-three-paths.mjs'

const transactionName = /^program-backup-[\w-]+$/
const attemptName = /^stage-[\w-]+$/
const hex = /^[a-f0-9]{64}$/

export async function writeState(dir, name, value) {
  await plainDir(dir)
  const temp = join(dir, `.writing-${randomUUID()}`)
  const file = await open(temp, 'wx')
  try {
    await file.writeFile(JSON.stringify(value))
    await file.sync()
  } finally {
    await file.close()
  }
  // Publish without replacing a previous decision. An interrupted temp file is never read.
  await link(temp, join(dir, name))
  await unlink(temp)
}

export async function readState(dir, name) {
  const path = join(dir, name)
  const stat = await info(path)
  if (!stat) return null
  assert.ok(stat.isFile(), `拒绝读取异常事务文件：${path}`)
  const value = JSON.parse(await readFile(path, 'utf8'))
  assert.ok(value && typeof value === 'object' && !Array.isArray(value), `事务文件格式异常：${path}`)
  return value
}

export async function findPending(base) {
  if (!await info(base)) return null
  await plainDir(base)
  const pending = []
  for (const name of await readdir(base)) {
    assert.match(name, transactionName, `异常事务目录名：${name}`)
    const dir = join(base, name)
    await plainDir(dir)
    const terminal = await readState(dir, 'finished.json')
    if (terminal) {
      assert.ok(terminal.status === 'committed' || terminal.status === 'rolled-back', `异常事务结束状态：${dir}`)
    } else {
      pending.push(dir)
    }
  }
  assert.ok(pending.length <= 1, `存在多个待恢复事务，请人工检查：${pending.join('、')}`)
  return pending[0] ?? null
}

export async function begin(base, source, targets) {
  if (!await info(base)) await mkdir(base)
  await plainDir(base)
  const dir = await mkdtemp(join(base, 'program-backup-'))
  await writeState(dir, 'intent.json', { version: 1, source, targets })
  return dir
}

export function record(observed) {
  if (!observed) return null
  const { digest, files, stat } = observed
  return { digest, files, dev: String(stat.dev), ino: String(stat.ino) }
}

function validRecord(value) {
  return value && typeof value.digest === 'string' && hex.test(value.digest) &&
    Number.isSafeInteger(value.files) && value.files >= 0 && typeof value.dev === 'string' && /^\d+$/.test(value.dev) &&
    typeof value.ino === 'string' && /^[1-9]\d*$/.test(value.ino)
}

export function readPlan(plan, targets) {
  assert.equal(plan.version, 1, '事务版本不受支持')
  assert.equal(typeof plan.attempt, 'string', '暂存标识无效')
  assert.match(plan.attempt, attemptName, '暂存标识无效')
  validatePaths(plan.paths)
  assert.ok(Array.isArray(plan.batches), '清单批次无效')
  assert.deepEqual(plan.batches.map(({ target }) => target), targets, '清单安装路径与当前配置不一致')
  for (const { old, next } of plan.batches) {
    assert.ok(Array.isArray(old) && Array.isArray(next) && old.length === plan.paths.length && next.length === plan.paths.length, '清单快照不完整')
    assert.ok(old.every((item) => item === null || validRecord(item)) && next.every(validRecord), '清单文件指纹无效')
  }
  return plan
}
