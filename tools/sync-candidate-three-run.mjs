import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { dirname, resolve } from 'node:path'
import { plainDir, validateRoots } from './sync-candidate-three-paths.mjs'
import { begin, findPending, readPlan, readState, writeState } from './sync-candidate-three-state.mjs'
import { execute, preflight, prepare } from './sync-candidate-three-transaction.mjs'

const usage = '用法：node tools/sync-candidate-three.mjs <候选目录> --check|--apply [--stop-edge-host]\n' +
  '      node tools/sync-candidate-three.mjs --resume|--rollback [--stop-edge-host]'

export function parseArgs(args) {
  const [arg, ...tail] = args
  const recovering = arg === '--resume' || arg === '--rollback'
  const [mode, ...rest] = recovering ? args : tail
  const stopHost = rest.length === 1 && rest[0] === '--stop-edge-host' && mode !== '--check'
  assert.ok((recovering || (arg && !arg.startsWith('--') && ['--check', '--apply'].includes(mode))) &&
    (rest.length === 0 || stopHost), usage)
  return { source: recovering ? null : resolve(arg), mode, stopHost }
}

async function withLock(name, run) {
  // Windows releases the named pipe when a holder is killed. No stale PID or lockfile to claim.
  const server = createServer((socket) => socket.destroy())
  try {
    await new Promise((ready, reject) => {
      server.once('error', reject)
      server.listen(name, ready)
    })
  } catch (error) {
    if (error.code === 'EADDRINUSE' || error.code === 'EACCES') throw new Error('另一个同步进程正在运行，或无法独占同步锁', { cause: error })
    throw error
  }
  try {
    return await run()
  } finally {
    await new Promise((done) => server.close(done))
  }
}

async function dispatch(config, { source, mode, stopHost }) {
  await plainDir(dirname(config.base))
  const pending = await findPending(config.base)
  if (source) {
    if (pending) {
      const status = await readState(pending, 'rollback.json') ? '正在回滚' :
        await readState(pending, 'plan.json') ? '等待恢复' : '准备阶段中断'
      throw new Error(`存在待处理同步事务（${status}）：${pending}\n${status === '正在回滚' ? '请运行 --rollback。' : '请运行 --resume 或 --rollback。'}`)
    }
    const preview = await preflight(config, source)
    if (mode === '--check') {
      const files = preview.expected.reduce((total, item) => total + item.files, 0)
      console.log(`同步预检通过：${files} 个程序文件，${config.targets.length} 个目标；无待恢复事务，未修改安装目录`)
      return
    }
    if (!stopHost) await config.guard(false)
    const dir = await begin(config.base, source, config.targets)
    console.log(`备份及暂存目录：${dir}`)
    await config.checkpoint('preparing')
    const plan = await prepare(config, dir, source, preview)
    await config.checkpoint('prepared')
    return execute(config, dir, plan, { rollback: false, stopHost })
  }

  assert.ok(pending, '没有待恢复的同步事务')
  const rollback = mode === '--rollback'
  const rollbackState = await readState(pending, 'rollback.json')
  if (rollbackState) {
    assert.equal(rollbackState.status, 'rolling-back', '回滚状态异常')
    assert.ok(rollback, '事务已开始回滚，请再次运行 --rollback')
  }
  const plan = await readState(pending, 'plan.json')
  const intent = await readState(pending, 'intent.json')
  if (intent) {
    assert.equal(intent.version, 1, '事务版本不受支持')
    assert.deepEqual(intent.targets, config.targets, '事务安装目录与当前配置不一致')
  }
  if (plan) {
    assert.ok(intent, '事务缺少启动清单')
    return execute(config, pending, readPlan(plan, config.targets), { rollback, stopHost })
  }
  if (rollback) {
    await writeState(pending, 'finished.json', { status: 'rolled-back' })
    console.log(`已结束尚未移动程序文件的事务：${pending}`)
    return
  }
  assert.ok(typeof intent?.source === 'string', '事务在记录候选目录之前中断，请运行 --rollback')
  const preview = await preflight(config, intent.source)
  const prepared = await prepare(config, pending, intent.source, preview)
  await config.checkpoint('prepared')
  return execute(config, pending, prepared, { rollback: false, stopHost })
}

export async function runSync(args, config) {
  const parsed = parseArgs(args)
  assert.equal(process.platform, 'win32', '三套程序同步仅支持 Windows')
  validateRoots(config.base, config.targets)
  await withLock(config.lock, () => dispatch({ checkpoint: async () => {}, ...config }, parsed))
}
