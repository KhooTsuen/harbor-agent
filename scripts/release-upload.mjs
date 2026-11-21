/**
 * 把发布包传到 GitHub Release（建 Release + 传 zip）
 *
 *   npm run release:upload            # 正式版（prerelease: false）
 *   npm run release:upload -- --beta  # Pre-release（prerelease: true）
 *   npm run release:upload -- --dry   # 只打印打算做什么，不发请求
 *   npm run release:upload -- --no-proxy  # 上传时不经本地代理（直连 uploads.github.com）
 *
 * ── 为什么放在 `scripts/` 而不是 `tmp/`（2026-10-06）──
 * 这套流程原来靠 `tmp/gh-release-beta3.cjs` 这类**一次性脚本**，而 `tmp/` 有自己的
 * 卫生检查（条数 / 体积超限会被清）——结果就是 `docs/发布检查.md` 里那一串命令
 * 全部指向**已经不存在的文件**，照文档发版第一步就报「找不到文件」。
 * 发版是**反复要跑**的事，所以它进仓库、有名字、有 npm script。
 *
 * ── 凭据 ──
 * 不读环境变量、不落盘：走 `git credential fill`（和 `git push` 同一份凭据）。
 * token 只进内存，**任何情况下都不打印**。
 *
 * ── 幂等 ──
 * Release 已存在就用它；同名资产只有哈希一致才跳过上传。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
/* 认仓库 / 拿凭据 / 发请求只有一份实现（清理脚本用的是同一份） */
import { ghApi, readToken, repoOf } from './lib/github-release.mjs'
/* 上传资产（流式 + 实时进度）单独一份 —— 它只管把大文件发出去 */
import { uploadAssetWithCurl } from './lib/release/upload-asset.mjs'
import { assertMatchingReleaseAsset, assertRemoteReleaseSource, releaseSource, verifyReleaseZip } from './portable-build-info.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const IS_BETA = argv.includes('--beta')
const DRY = argv.includes('--dry')
/* `--no-proxy`：上传时不走本地代理（curl 会继承本文件顶层翻出来的 HTTPS_PROXY）。
 * 236MB 过一遍代理常常只有一两百 KB/s，而 uploads.github.com 直连是通的 ——
 * 实测这台机器直连 0.64 秒握手成功（2026-11-03）。默认不动，慢的时候才加这个开关。 */
const NO_PROXY = argv.includes('--no-proxy')

function fail(message) {
  console.error(`发布失败：${message}`)
  process.exit(1)
}

const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version
const tag = `v${version}`

const zipName = `harbor-${version}-win-x64.zip`
const zipPath = join(ROOT, 'dist-portable', zipName)
if (argv.includes('--tag')) fail('不再代建标签：请先明确创建并推送与构建提交一致的标签')
if (!existsSync(zipPath)) fail(`${zipName} 不存在：请先生成受控发布构建，再传入目录压包`)
try {
  const source = releaseSource(ROOT, version)
  const count = verifyReleaseZip(zipPath, source)
  if (!DRY) {
    const refs = spawnSync('git', ['ls-remote', '--tags', 'origin', source.ref, `${source.ref}^{}`], {
      cwd: ROOT, encoding: 'utf8', timeout: 30000,
    })
    if (refs.status !== 0) throw new Error('无法核对远端标签，取消发布')
    assertRemoteReleaseSource(source, refs.stdout)
  }
  console.log(`已核对 ${count} 个 ZIP 文件及${DRY ? '本地' : '本地和远端'}标签 ${tag}`)
} catch (error) {
  fail(error.message)
}
const sizeMb = Math.round(statSync(zipPath).size / 1048576)

/* origin 推 owner/repo —— 两种写法都认（实现见 lib/github-release.mjs） */
let owner = ''
let repo = ''
try {
  ;({ owner, repo } = repoOf())
} catch (error) {
  fail(error instanceof Error ? error.message : String(error))
}

/** 发布正文的取材处：主文件（`[未发布]` + 当前发布周期）+ 归档文件（更早的版本） */
const CHANGELOG_FILES = ['CHANGELOG.md', join('docs', 'CHANGELOG-归档.md')]

/** 从某份 CHANGELOG 文本里切出这一版那一节（找不到返回 null） */
function sectionOf(text, ver) {
  const at = text.indexOf(`## [${ver}]`)
  if (at < 0) return null
  const rest = text.slice(at)
  const next = rest.indexOf('\n## [', 1)
  return (next > 0 ? rest.slice(0, next) : rest).trim()
}

/** Release 正文直接取 CHANGELOG 里这一节 —— 正文只写一份，别在这儿再抄一遍。
 *  两份都翻：更早的版本归档在 `docs/CHANGELOG-归档.md`，重发老版本时也能取到正文。 */
function releaseBody() {
  for (const rel of CHANGELOG_FILES) {
    try {
      const body = sectionOf(readFileSync(join(ROOT, rel), 'utf8'), version)
      if (body) return body
    } catch {
      /* 这份没了就翻下一份 */
    }
  }
  return `Harbor ${version}`
}

let key = ''
if (!DRY) {
  try {
    key = readToken()
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}

/** 只在 tool 里包一层：把 token 补上（真正的实现在 lib/github-release.mjs） */
const api = (path, options = {}) => ghApi(path, { token: key, ...options })

console.log(`准备发布 ${tag}（${IS_BETA ? 'Pre-release' : '正式版'}）`)
console.log(`  仓库：${owner}/${repo}`)
console.log(`  资产：${zipName}（${sizeMb}MB）`)

if (DRY) {
  console.log('  --dry：到此为止，没有发任何请求')
  process.exit(0)
}

/* ① Release：有就用，没有就建 */
let release = await api(`/repos/${owner}/${repo}/releases/tags/${tag}`)
if (release.status === 404) {
  release = await api(`/repos/${owner}/${repo}/releases`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      tag_name: tag,
      name: `Harbor ${version}`,
      body: releaseBody(),
      prerelease: IS_BETA,
      draft: false,
    }),
  })
  if (!release.ok) fail(`建 Release 失败（${release.status}）：${release.text.slice(0, 400)}`)
  console.log(`① 建好 Release：${release.json.html_url}`)
} else if (release.ok) {
  console.log(`① Release 已存在，直接用：${release.json.html_url}`)
} else {
  fail(`查 Release 失败（${release.status}）：${release.text.slice(0, 400)}`)
}

/* ② 同名不是同一份产物，必须核对摘要。 */
const assets = await api(`/repos/${owner}/${repo}/releases/${release.json.id}/assets`)
if (!assets.ok || !Array.isArray(assets.json)) fail('无法读取远端资产列表，取消上传')
const already = assets.json.find((item) => item.name === zipName)
if (already) {
  try {
    assertMatchingReleaseAsset(already, zipPath)
  } catch (error) {
    fail(error.message)
  }
  console.log('② 同名远端资产的 SHA-256 一致，跳过上传')
} else {
  const totalBytes = statSync(zipPath).size
  console.log(`② 正在上传 zip（${sizeMb}MB）→ 每 10 秒一行真实进度（不是"还在传"的安慰话）`)
  if (NO_PROXY) console.log('   （--no-proxy：不经过本地代理，直连 uploads.github.com）')
  else if (process.env.HTTPS_PROXY) console.log(`   （经代理 ${process.env.HTTPS_PROXY}；传大文件慢就加 --no-proxy）`)
  const started = Date.now()
  /* 优先 curl（流式 + 有进度）；没有 curl 才回落到一次性 fetch（无进度，但能传） */
  let uploaded = await uploadAssetWithCurl({
    token: key,
    owner,
    repo,
    releaseId: release.json.id,
    name: zipName,
    filePath: zipPath,
    totalBytes,
    noProxy: NO_PROXY,
  })
  if (uploaded === null) {
    console.log('  （没找到 curl.exe，回落到 fetch —— 过程中不会有进度输出，慢是正常的）')
    uploaded = await api(
      `UPLOAD/repos/${owner}/${repo}/releases/${release.json.id}/assets?name=${encodeURIComponent(zipName)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/zip', 'Content-Length': String(statSync(zipPath).size) },
        body: readFileSync(zipPath),
      },
    )
  }
  const secs = uploaded.elapsedSec || Math.round((Date.now() - started) / 1000)
  const kbps = secs > 0 ? Math.round((statSync(zipPath).size / 1024 / secs) * 10) / 10 : 0
  if (!uploaded.ok) {
    fail(`上传失败（${uploaded.status || '无状态码'}，用了 ${secs} 秒）：${uploaded.text.slice(0, 400)}`)
  }
  console.log(`② 上传完成（${secs} 秒，平均 ${kbps} KB/s）：${uploaded.json.browser_download_url}`)
}

console.log(`完成：${release.json.html_url}`)
