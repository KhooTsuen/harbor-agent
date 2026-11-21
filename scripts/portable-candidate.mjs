import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sourceRevision, verifyCandidate } from './portable-build-info.mjs'

export function reserveCandidate(root) {
  let dir = realpathSync(root)
  for (const part of ['dist-portable', 'candidates']) {
    dir = join(dir, part)
    try {
      mkdirSync(dir)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
    if (!lstatSync(dir).isDirectory()) throw new Error(`候选包路径必须是普通目录：${dir}`)
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return mkdtempSync(join(dir, `Harbor-${stamp}-`))
}

export async function buildCandidateFrontend(root, appOut) {
  const revision = sourceRevision(root)
  if (!revision.gitCommit || revision.gitDirty === null) throw new Error('无法确认候选构建的源码 Git 状态')
  const result = spawnSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit'], {
    cwd: root,
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`候选版类型检查失败（${result.status ?? result.signal}）`)

  const { build } = await import('vite')
  await build({
    configFile: join(root, 'vite.config.ts'),
    envDir: false,
    build: { outDir: join(appOut, 'dist'), emptyOutDir: false },
  })
  await build({
    configFile: join(root, 'harbor-edge', 'vite.config.ext.ts'),
    envDir: false,
    build: { outDir: join(appOut, 'harbor-edge', 'dist', 'sidepanel'), emptyOutDir: false },
  })
  return revision
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  try {
    if (args.length !== 1) throw new Error('用法：npm run package:candidate:verify -- <候选包目录>')
    console.log(`候选包校验通过：${verifyCandidate(resolve(args[0]))} 个关键文件的 SHA-256 一致`)
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
