import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readdirSync, readSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import AdmZip from 'adm-zip'

function readVersion(...parts) {
  try {
    return JSON.parse(readFileSync(join(...parts), 'utf8')).version ?? null
  } catch {
    return null
  }
}

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 10000 })
  return result.status === 0 ? result.stdout.trim() : null
}

export function sourceRevision(root, runGit = git) {
  const commit = runGit(root, ['rev-parse', 'HEAD'])
  const status = runGit(root, ['status', '--porcelain=v1', '--untracked-files=normal'])
  return { gitCommit: /^[a-f0-9]{40,64}$/i.test(commit ?? '') ? commit : null, gitDirty: status === null ? null : status !== '' }
}

const infoPath = (out) => join(out, 'resources', 'app', 'build-info.json')
const infoEntry = 'resources/app/build-info.json'
const packageEntry = 'resources/app/package.json'
export const releasePathExcluded = (rel) => /^(data(?:\/|$)|data-location\.json(?:[.\/]|$))/i.test(rel)
const pathsToHash = [
  'Harbor.exe',
  'resources/app/package.json',
  'resources/app/electron',
  'resources/app/dist',
  'resources/app/harbor-edge/dist/sidepanel',
]

function hashFile(path) {
  const hash = createHash('sha256')
  const block = Buffer.allocUnsafe(1024 * 1024)
  const fd = openSync(path, 'r')
  try {
    for (let n; (n = readSync(fd, block, 0, block.length, null)) > 0;) hash.update(block.subarray(0, n))
  } finally {
    closeSync(fd)
  }
  return hash.digest('hex')
}

function fingerprints(out, release = false) {
  const files = Object.create(null)
  const collect = (rel) => {
    if (release && (rel === infoEntry || releasePathExcluded(rel))) return
    const path = join(out, rel)
    const stat = lstatSync(path)
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) collect(`${rel}/${name}`)
    } else if (stat.isFile()) {
      files[rel] = hashFile(path)
    } else {
      throw new Error(`候选包不应包含链接或特殊文件：${rel}`)
    }
  }
  for (const rel of release ? readdirSync(out).sort() : pathsToHash) collect(rel)
  return files
}

export function writeBuildInfo(root, out, { candidate = null, release = null } = {}) {
  const at = `${process.platform}-${process.arch}`
  const revision = sourceRevision(root)
  const info = {
    version: readVersion(root, 'package.json'),
    platform: process.platform,
    arch: process.arch,
    electronVersion: readVersion(root, 'node_modules', 'electron', 'package.json'),
    nodePtyAbi: existsSync(join(root, 'node_modules', 'node-pty', 'prebuilds', at)) ? 'napi' : null,
    buildTime: new Date().toISOString(),
    gitCommit: revision.gitCommit,
  }
  if (candidate) {
    if (!revision.gitCommit || candidate.gitCommit !== revision.gitCommit || candidate.gitDirty === null || revision.gitDirty === null) {
      throw new Error('候选构建无法确认源码 Git 状态，或构建期间 HEAD 已变化')
    }
    Object.assign(info, { channel: 'candidate', gitDirty: candidate.gitDirty || revision.gitDirty, sha256: fingerprints(out) })
  } else if (release) {
    const finalSource = releaseSource(root, info.version)
    if (release.gitCommit !== finalSource.gitCommit || release.version !== finalSource.version) {
      throw new Error('正式发布构建期间源码提交或版本已变化')
    }
    Object.assign(info, { channel: 'release', gitDirty: revision.gitDirty, sha256: fingerprints(out, true) })
  }
  writeFileSync(infoPath(out), JSON.stringify(info, null, 2), { encoding: 'utf8', flag: candidate || release ? 'wx' : 'w' })
}

export function verifyCandidate(out) {
  const info = JSON.parse(readFileSync(infoPath(out), 'utf8'))
  if (info.channel !== 'candidate' || typeof info.gitDirty !== 'boolean' || !info.sha256) {
    throw new Error('不是带 SHA-256 清单的候选包')
  }
  return verifyHashes(info, fingerprints(out))
}

function verifyHashes(info, actual) {
  const differs = [...new Set([...Object.keys(info.sha256), ...Object.keys(actual)])]
    .filter((rel) => info.sha256[rel] !== actual[rel])
  if (differs.length) throw new Error(`包内容与 SHA-256 清单不一致：\n  ${differs.slice(0, 10).join('\n  ')}`)
  return Object.keys(actual).length
}

export function releaseSource(root, version, runGit = git) {
  const { gitCommit, gitDirty } = sourceRevision(root, runGit)
  const ref = `refs/tags/v${version}`
  if (!gitCommit || gitDirty !== false) throw new Error('正式发布需要干净且可确认的源码工作区')
  if (runGit(root, ['rev-parse', '--verify', `${ref}^{commit}`]) !== gitCommit) {
    throw new Error(`本地标签 ${ref} 不存在或未指向当前 HEAD`)
  }
  return { version, ref, gitCommit }
}

export function assertRemoteReleaseSource(source, refs) {
  const lines = String(refs ?? '').split(/\r?\n/).map((line) => line.split('\t'))
  const remote = lines.find(([, ref]) => ref === `${source.ref}^{}`) ?? lines.find(([, ref]) => ref === source.ref)
  if (remote?.[0] !== source.gitCommit) throw new Error(`远端标签 ${source.ref} 不存在或未指向构建提交`)
}

export function assertMatchingReleaseAsset(asset, file) {
  if (asset.state !== 'uploaded' || asset.digest !== `sha256:${hashFile(file)}`) {
    throw new Error('远端同名资产的 SHA-256 无法确认或与本地不一致；请人工核对，不会覆盖')
  }
}

function assertReleaseInfo(info, source) {
  if (info?.channel !== 'release' || info.version !== source.version || info.gitCommit !== source.gitCommit ||
      info.gitDirty !== false || !info.sha256 || !['Harbor.exe', 'resources/app/package.json', 'resources/app/electron/main.cjs', 'resources/app/electron/preload.cjs', 'resources/app/dist/index.html']
        .every((rel) => /^[0-9a-f]{64}$/.test(info.sha256[rel] ?? ''))) {
    throw new Error('构建清单过期、不完整或与干净标签不匹配；请运行 node scripts/build-portable.mjs --release')
  }
}

export function verifyReleaseDirectory(out, source) {
  const info = JSON.parse(readFileSync(infoPath(out), 'utf8'))
  assertReleaseInfo(info, source)
  if (readVersion(out, packageEntry) !== source.version) throw new Error('包内应用版本与标签不一致')
  return verifyHashes(info, fingerprints(out, true))
}

export function verifyReleaseZip(file, source) {
  const entries = new Map()
  for (const entry of new AdmZip(file).getEntries()) {
    const rel = entry.entryName.replace(/^\.\//, '').replace(/\/$/, '')
    if (rel === '' && entry.isDirectory) continue
    if (releasePathExcluded(rel) || entries.has(rel.toLowerCase()) || /[\\:\0]/.test(rel) ||
       rel.split('/').some((part) => !part || part === '.' || part === '..')) {
      throw new Error(`发布 ZIP 包含不允许的路径：${rel}`)
    }
    entries.set(rel.toLowerCase(), { rel, entry })
  }
  const info = JSON.parse(entries.get(infoEntry)?.entry.getData().toString('utf8') ?? 'null')
  assertReleaseInfo(info, source)
  const pkg = JSON.parse(entries.get(packageEntry)?.entry.getData().toString('utf8') ?? 'null')
  if (pkg?.version !== source.version) throw new Error('ZIP 内应用版本与标签不一致')
  const actual = Object.create(null)
  for (const { rel, entry } of entries.values()) {
    if (rel !== infoEntry && !entry.isDirectory) actual[rel] = createHash('sha256').update(entry.getData()).digest('hex')
  }
  return verifyHashes(info, actual)
}
