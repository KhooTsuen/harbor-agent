const fs = require('node:fs')
const { isInside, sensitiveReason } = require('./capability-rules.cjs')

const MAX_FILE_BYTES = 256 * 1024

function realPath(file) {
  return (fs.realpathSync.native ?? fs.realpathSync)(file)
}

/** Automatic context has no user grant: access outside this root is never implicit. */
function inspect(workdir, file, kind = 'file') {
  if (!workdir) return null
  try {
    const root = realPath(workdir)
    const absolute = realPath(file)
    if (!isInside(absolute, root) || sensitiveReason(file) || sensitiveReason(absolute)) return null
    const stat = fs.lstatSync(absolute)
    if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) return null
    return { file: absolute, stat }
  } catch {
    return null
  }
}

/** Read no more than the limit, and verify the opened file before consuming bytes. */
function readText(workdir, file, maxBytes = MAX_FILE_BYTES) {
  const target = inspect(workdir, file)
  if (!target) throw new Error('项目上下文只读取工作区内的普通文件')
  const overLimit = () => new Error('项目上下文文件超过读取上限')
  if (target.stat.size > maxBytes) throw overLimit()

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0)
  const handle = fs.openSync(target.file, flags)
  try {
    const stat = fs.fstatSync(handle)
    const current = inspect(workdir, target.file)
    if (!stat.isFile() || !current || !sameFile(stat, target.stat) || !sameFile(stat, current.stat)) {
      throw new Error('项目上下文文件在读取前发生变化')
    }
    if (stat.size > maxBytes) throw overLimit()
    const data = Buffer.allocUnsafe(maxBytes + 1)
    let size = 0
    while (size < data.length) {
      const n = fs.readSync(handle, data, size, data.length - size, null)
      if (!n) break
      size += n
    }
    if (size > maxBytes) throw overLimit()
    return { content: data.toString('utf8', 0, size), stat, bytes: size }
  } finally {
    fs.closeSync(handle)
  }
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino
}

module.exports = { inspect, readText, MAX_FILE_BYTES }
