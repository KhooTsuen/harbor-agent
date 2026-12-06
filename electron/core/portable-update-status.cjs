// 只读取指定安装的构建清单与同步事务标记。不启动同步脚本，不读取用户数据。
const fs = require('node:fs/promises')
const path = require('node:path')
const { createHash } = require('node:crypto')

const REPO = 'E:\\CodexWorkbench'
const BACKUP_NAME = /^program-backup-[\w-]+$/
const MARKER_LIMIT = 64 * 1024
const MANIFEST_LIMIT = 4 * 1024 * 1024
const MAX_TRANSACTIONS = 256

function samePath(a, b) { return path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() }

async function readJson(file, maxBytes = MARKER_LIMIT) {
  let stat
  try { stat = await fs.lstat(file) } catch (e) { if (e.code === 'ENOENT') return null; throw e }
  if (!stat.isFile() || stat.size > maxBytes || !samePath(await fs.realpath(file), file)) throw Error('不安全的状态文件')
  const fd = await fs.open(file, 'r')
  try {
    const opened = await fd.stat()
    if (stat.ino !== opened.ino || stat.dev !== opened.dev || opened.size !== stat.size) throw Error('状态文件已变化')
    const buffer = Buffer.alloc(stat.size + 1)
    const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0)
    if (bytesRead !== stat.size) throw Error('状态文件已变化')
    const raw = buffer.subarray(0, bytesRead)
    const value = JSON.parse(raw.toString('utf8'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw Error('状态文件格式异常')
    return { value, raw }
  } finally { await fd.close() }
}

async function buildOf(appDir) {
  try {
    const result = await readJson(path.join(appDir, 'build-info.json'), MANIFEST_LIMIT)
    if (!result) return null
    const { value, raw } = result
    const { version, buildTime, gitCommit, channel, gitDirty } = value
    return {
      version: typeof version === 'string' && /^[\w.+-]{1,80}$/.test(version) ? version : null,
      buildTime: typeof buildTime === 'string' && buildTime.length <= 40 && Number.isFinite(Date.parse(buildTime)) ? buildTime : null,
      gitCommit: typeof gitCommit === 'string' && /^[a-f0-9]{40,64}$/i.test(gitCommit) ? gitCommit : null,
      channel: channel === 'candidate' || channel === 'release' ? channel : null,
      gitDirty: typeof gitDirty === 'boolean' ? gitDirty : null,
      manifestHash: createHash('sha256').update(raw).digest('hex'),
    }
  } catch { return null }
}

async function plainDirectory(dir) {
  const stat = await fs.lstat(dir)
  if (!stat.isDirectory() || !samePath(await fs.realpath(dir), dir)) throw Error('事务路径不安全')
  return stat
}

async function scanSync(base, repository) {
  // 保守处理：不存在仓库时不能说「无待恢复事务」。
  await plainDirectory(path.join(repository, 'dist-portable'))
  try { await plainDirectory(base) } catch (e) {
    if (e.code === 'ENOENT') return { state: 'clean', directory: base }
    throw e
  }
  const pending = []
  let backup = null
  let last = -1
  const names = await fs.readdir(base)
  if (names.length > MAX_TRANSACTIONS) throw Error('事务数量超出检查范围')
  for (const name of names) {
    if (!BACKUP_NAME.test(name)) throw Error('发现异常事务目录')
    const dir = path.join(base, name)
    const stat = await plainDirectory(dir)
    const terminal = await readJson(path.join(dir, 'finished.json'))
    if (!terminal) { pending.push(dir); continue }
    if (!['committed', 'rolled-back'].includes(terminal.value.status)) throw Error('事务状态无法识别')
    if (terminal.value.status === 'committed' && stat.mtimeMs >= last) {
      last = stat.mtimeMs
      backup = dir
    }
  }
  if (pending.length > 1) return { state: 'unknown', directory: base }
  if (!pending.length) return { state: 'clean', directory: base, backup }
  const dir = pending[0]
  const rollback = await readJson(path.join(dir, 'rollback.json'))
  const intent = await readJson(path.join(dir, 'intent.json'))
  // 计划只读头部元数据；支持完整清单，同步脚本才负责校验该清单。
  const plan = await readJson(path.join(dir, 'plan.json'), MANIFEST_LIMIT)
  if (rollback && rollback.value.status !== 'rolling-back') throw Error('回滚状态无法识别')
  if (intent && intent.value.version !== 1 || plan && (!intent || plan.value.version !== 1)) throw Error('事务版本无法识别')
  return {
    state: rollback ? 'rolling-back' : plan ? 'pending' : 'preparing',
    directory: base, transaction: dir, backup,
    actions: rollback || !intent ? ['--rollback'] : ['--resume', '--rollback'],
  }
}

async function portableUpdateStatus({ appDir, execPath, packaged, platform = process.platform, repository = REPO }) {
  const install = path.dirname(execPath)
  const build = packaged ? await buildOf(appDir) : null
  const managed = platform === 'win32' && packaged && [
    path.join(repository, 'dist-portable', 'Harbor'), 'E:\\Harbor-Dev\\dist-portable\\Harbor', 'E:\\Harbor',
  ].some((item) => samePath(item, install))
  if (!managed) return { build, sync: { state: 'unmanaged' } }
  const directory = path.join(repository, 'dist-portable', '.sync-candidate-three')
  try {
    const sync = await scanSync(directory, repository)
    return { build, repository, sync: { ...sync, legacyBackupDirectory: path.dirname(directory) } }
  } catch {
    return { build, repository, sync: { state: 'unknown', directory } }
  }
}

module.exports = { portableUpdateStatus }
