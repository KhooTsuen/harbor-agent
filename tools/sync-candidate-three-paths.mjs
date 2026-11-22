import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, lstat, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'

export const entry = 'Harbor.exe'
export const app = 'resources/app'
export const runtimeFiles = [
  entry, 'README.md', 'LICENSE', 'LICENSES.chromium.html', 'version',
  'chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll',
  'dxcompiler.dll', 'dxil.dll', 'ffmpeg.dll', 'icudtl.dat', 'resources.pak',
  'snapshot_blob.bin', 'v8_context_snapshot.bin', 'vk_swiftshader.dll',
  'vk_swiftshader_icd.json', 'vulkan-1.dll',
]
const directories = ['locales', app]
const allowed = new Set([...runtimeFiles, ...directories])
export const norm = (path) => path.toLowerCase()
export const isWithin = (base, path) => norm(path).startsWith(`${norm(base)}${sep}`)
export const missing = (error) => error.code === 'ENOENT'
export const info = (path) => lstat(path, { bigint: true }).catch((error) => {
  if (missing(error)) return null
  throw error
})

export async function plainDir(path) {
  assert.ok((await info(path))?.isDirectory(), `不是普通目录：${path}`)
  assert.equal(norm(await realpath(path)), norm(path), `目录发生重定向：${path}`)
}

export function validatePaths(paths) {
  assert.ok(Array.isArray(paths) && paths.every((rel) => allowed.has(rel)), '清单包含非程序白名单路径')
  assert.deepEqual(paths, [...new Set(paths)].sort(), '程序路径清单重复或未排序')
  assert.ok([entry, ...directories].every((rel) => paths.includes(rel)), '程序路径清单不完整')
}

export async function installation(base) {
  await plainDir(base)
  await plainDir(join(base, 'resources'))
  const appDir = join(base, app)
  if (await info(appDir)) {
    await plainDir(appDir)
    for (const name of await readdir(appDir)) {
      assert.ok(!/^data(?:$|-location\.)/i.test(name), `应用程序子目录内有本地数据：${join(appDir, name)}`)
    }
  }
}

export async function candidatePaths(source) {
  await installation(source)
  assert.deepEqual(await readdir(join(source, 'resources')), ['app'], '候选包 resources 只能包含 app')
  const paths = [...(await readdir(source)).filter((name) => name !== 'resources'), app].sort()
  validatePaths(paths)
  return paths
}

// Includes directory names and types, so empty directories and unknown additions are observable.
export async function inspect(base, rel) {
  const path = join(base, rel)
  const top = await info(path)
  if (!top) return null
  assert.equal(top.isDirectory(), directories.includes(rel), `程序路径类型异常：${path}`)
  assert.equal(norm(await realpath(path)), norm(path), `程序路径发生重定向：${path}`)
  const hash = createHash('sha256')
  let files = 0
  async function add(file, relative, stat) {
    if (stat?.isDirectory()) {
      hash.update(`${JSON.stringify(['directory', relative])}\n`)
      for (const name of (await readdir(file)).sort()) {
        const child = join(file, name)
        await add(child, `${relative}/${name}`, await info(child))
      }
      return
    }
    assert.ok(stat?.isFile(), `拒绝处理链接、特殊文件或并发缺失：${file}`)
    const content = createHash('sha256')
    for await (const bytes of createReadStream(file)) content.update(bytes)
    assert.ok(sameStamp(stat, await info(file)), `读取期间文件发生变化：${file}`)
    hash.update(`${JSON.stringify(['file', relative, content.digest('hex')])}\n`)
    files++
  }
  await add(path, '', top)
  assert.ok(sameStamp(top, await info(path)), `读取期间程序路径发生变化：${path}`)
  return { digest: hash.digest('hex'), stat: top, files }
}

export function validateRoots(base, targets) {
  const all = [base, ...targets]
  for (const path of all) assert.equal(resolve(path), path, `路径必须为规范的绝对路径：${path}`)
  for (const [index, path] of all.entries()) {
    assert.ok(all.slice(index + 1).every((other) =>
      norm(path) !== norm(other) && !isWithin(path, other) && !isWithin(other, path)), `安装与事务目录不得重叠：${path}`)
  }
}

export function sameNode(a, b) {
  return !!a && !!b && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev
}

function sameStamp(a, b) {
  return sameNode(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

// Windows rename cannot replace a directory. File moves use an exclusive hard link
// followed by unlink. Recovery recognizes the interposed state by file identity.
export async function moveKnown(from, to, expected, onLinked) {
  await plainDir(dirname(from))
  await plainDir(dirname(to))
  const observed = await info(from)
  assert.ok(sameNode(expected.stat, observed) && expected.stat.size === observed.size &&
    expected.stat.mtimeNs === observed.mtimeNs, `待移动文件发生变化：${from}`)
  assert.equal(await info(to), null, `目标已存在，拒绝覆盖：${to}`)
  if (observed.isDirectory()) {
    assert.equal(process.platform, 'win32', '目录无覆盖移动仅支持 Windows')
    await rename(from, to)
    return
  }
  await link(from, to)
  await onLinked()
  await unlinkDuplicate(from, to, observed)
}

export async function unlinkDuplicate(path, keep, expected) {
  await plainDir(dirname(path))
  await plainDir(dirname(keep))
  const original = await info(path)
  assert.ok(original?.isFile() && sameNode(expected, original) && sameNode(original, await info(keep)), `无法确认相同文件的两个链接：${path}`)
  await unlink(path)
}
