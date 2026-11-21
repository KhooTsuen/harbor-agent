/**
 * 打发布包（便携版 zip）
 *
 *   node scripts/release-zip.mjs <独立发布构建目录>
 *
 * 产物：`dist-portable/harbor-<版本>-win-x64.zip`（和往期 Release 的资产名一致）
 *
 * ★ 两条必须守住的：
 *
 * ① **绝不能把 `data/` 打进包**。
 *    它是**用户数据**：会话、任务台账、日志，还有 `credentials.json`（API Key）。
 *    开发机上那份就有 30 多 MB 的测试残留 + 一把真的 key —— 曾经差点直接发出去。
 *    用户在首次启动时自己会建 data/（`ensureDirs()`）。
 *
 * ② **包内版本要和 package.json 一致**。
 *    否则用户装完看到的版本号和 Release 对不上（打包前忘了 build 就会这样）。
 *
 * 用 Windows 自带的 bsdtar（`C:\Windows\System32\tar.exe`）—— 它能做 zip，
 * 而 git-bash 里那个 GNU tar 不能。不引任何 npm 依赖。
 */

import { existsSync, mkdtempSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { releaseSource, verifyReleaseDirectory, verifyReleaseZip } from './portable-build-info.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
function fail(message) {
  console.error(`打包失败：${message}`)
  process.exit(1)
}

const argsIn = process.argv.slice(2)
if (argsIn.length !== 1) fail('先运行 node scripts/build-portable.mjs --release，再将输出目录传给 npm run release:zip -- <目录>')
const APP_DIR = resolve(argsIn[0])
if (!existsSync(APP_DIR)) fail('独立发布构建目录不存在')

const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
const packaged = join(APP_DIR, 'resources', 'app', 'package.json')
if (!existsSync(packaged)) fail('包内没有 resources/app/package.json')
const packagedVersion = JSON.parse(readFileSync(packaged, 'utf8')).version
if (packagedVersion !== version) {
  fail(`包内版本 ${packagedVersion} 和 package.json 的 ${version} 不一致 —— 先 npm run package`)
}

const out = join(ROOT, 'dist-portable', `harbor-${version}-win-x64.zip`)
let source
try {
  source = releaseSource(ROOT, version)
  verifyReleaseDirectory(APP_DIR, source)
} catch (error) {
  fail(error.message)
}

/** Windows 自带的 bsdtar；找不到就退回 PATH 上的 tar（并要求它是 bsdtar） */
function tarBin() {
  const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  return existsSync(system32) ? system32 : 'tar'
}

const bin = tarBin()
const stage = mkdtempSync(join(dirname(out), '.release-zip-'))
const stagedZip = join(stage, 'verified.zip')
const args = [
  '-a',
  '-c',
  '-f',
  stagedZip,
  /* ★ data/ 是用户数据（含密钥），发布包里绝不能有 */
  '--exclude=data',
  '--exclude=data/*',
  '--exclude=data-location.json',
  '--exclude=data-location.json.*',
  '-C',
  APP_DIR,
  '.',
]
try {
  console.log(`打包 ${version} → ${out}`)
  const res = spawnSync(bin, args, { stdio: 'inherit' })
  if (res.status !== 0) throw res.error ?? new Error(`tar 退出码 ${res.status}`)
  const count = verifyReleaseZip(stagedZip, source)
  renameSync(stagedZip, out)
  const mb = statSync(out).size / 1048576
  console.log(`完成：${mb.toFixed(0)}MB，校验 ${count} 个文件的 SHA-256，与 ${source.ref} 一致`)
} catch (error) {
  console.error(`打包失败：${error.message}`)
  process.exitCode = 1
} finally {
  if (existsSync(stagedZip)) unlinkSync(stagedZip)
  rmdirSync(stage)
}
