import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rename } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { verifyCandidate } from '../scripts/portable-build-info.mjs'

const root = resolve(import.meta.dirname, '..')
const candidates = join(root, 'dist-portable', 'candidates')
const targets = [join(root, 'dist-portable', 'Harbor'), 'E:\\Harbor-Dev\\dist-portable\\Harbor', 'E:\\Harbor']
const norm = (path) => path.toLowerCase()
const info = (path) => lstat(path).catch((error) => {
  if (error.code === 'ENOENT') return null
  throw error
})

async function plainDir(path) {
  assert.ok((await lstat(path)).isDirectory(), `不是普通目录：${path}`)
  assert.equal(norm(await realpath(path)), norm(path), `目录发生重定向：${path}`)
}

function stopIfRunning(stopHost = false) {
  if (stopHost) {
    const command = `$ErrorActionPreference = 'Stop'
      foreach ($hostProcess in @(Get-CimInstance Win32_Process -Filter "Name='Harbor.exe'")) {
        if ($hostProcess.ExecutablePath -ine 'E:\\Harbor\\Harbor.exe' -or $hostProcess.CommandLine -notmatch '(?i)native-host\\.cjs(?:"|\\s|$)') { continue }
        $current = Get-CimInstance Win32_Process -Filter "ProcessId=$($hostProcess.ProcessId)"
        if ($current -and $current.CreationDate -eq $hostProcess.CreationDate -and $current.ExecutablePath -ieq 'E:\\Harbor\\Harbor.exe' -and $current.CommandLine -match '(?i)native-host\\.cjs(?:"|\\s|$)') {
          $owned = Get-Process -Id $current.ProcessId -ErrorAction SilentlyContinue
          if ($owned -and $owned.Path -ieq 'E:\\Harbor\\Harbor.exe') {
            $owned | Stop-Process -Force
            if (-not $owned.WaitForExit(4000)) { throw 'Harbor extension host did not exit' }
          }
        }
      }`
    const stopped = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true, timeout: 20000 })
    if (stopped.error) throw stopped.error
    assert.equal(stopped.status, 0, stopped.stderr)
  }
  const result = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq Harbor.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
  if (result.error) throw result.error
  assert.equal(result.status, 0, '无法确认 Harbor 进程状态')
  assert.doesNotMatch(result.stdout, /^"Harbor\.exe",/im, '请先从系统托盘完全退出 Harbor，再同步')
}

async function fingerprint(base, paths) {
  const files = new Map()
  async function add(rel) {
    const file = join(base, rel)
    const stat = await lstat(file)
    if (stat.isDirectory()) {
      for (const name of (await readdir(file)).sort()) await add(`${rel}/${name}`)
    } else {
      assert.ok(stat.isFile(), `拒绝处理链接或特殊文件：${file}`)
      const sha = createHash('sha256')
      for await (const bytes of createReadStream(file)) sha.update(bytes)
      files.set(rel, sha.digest('hex'))
    }
  }
  for (const rel of paths) await add(rel)
  return files
}

async function main() {
  const [sourceArg, mode, ...rest] = process.argv.slice(2)
  const stopHost = mode === '--apply' && rest.length === 1 && rest[0] === '--stop-edge-host'
  assert.ok(sourceArg && ['--check', '--apply'].includes(mode) && (!rest.length || stopHost), '用法：node tools/sync-candidate-three.mjs <候选目录> --check|--apply [--stop-edge-host]')
  const source = resolve(sourceArg)
  assert.equal(norm(dirname(source)), norm(candidates))
  assert.match(basename(source), /^Harbor-/)
  await plainDir(source)
  const top = await readdir(source)
  assert.ok(top.includes('resources') && top.includes('locales'))
  assert.ok(top.every((name) => !/^data(?:$|-location\.)/i.test(name)), '候选包不应含运行数据')
  assert.deepEqual(await readdir(join(source, 'resources')), ['app'])
  const paths = [...top.filter((name) => name !== 'resources'), 'resources/app'].sort()
  verifyCandidate(source)
  const expected = await fingerprint(source, paths)
  for (const target of targets) {
    for (const folder of [target, join(target, 'resources'), join(target, 'resources', 'app')]) await plainDir(folder)
    for (const local of ['data', 'data-location.json']) {
      assert.equal(await info(join(target, 'resources', 'app', local)), null, '应用程序子目录内有本地数据，请先人工核对')
    }
    for (const path of paths) {
      const existing = await info(join(target, path))
      assert.ok(!existing?.isSymbolicLink(), `拒绝替换链接：${join(target, path)}`)
    }
  }
  if (mode === '--check') return console.log(`同步预检通过：${expected.size} 个程序文件，${targets.length} 个目标；未修改安装目录`)
  if (!stopHost) stopIfRunning()
  const stage = await mkdtemp(join(root, 'dist-portable', 'program-backup-'))
  console.log(`备份及暂存目录：${stage}`)
  const batches = []
  for (const [index, target] of targets.entries()) {
    const incoming = join(stage, `${index}-incoming`)
    const backup = join(stage, `${index}-backup`)
    await mkdir(join(incoming, 'resources'), { recursive: true })
    await mkdir(join(backup, 'resources'), { recursive: true })
    for (const rel of paths) await cp(join(source, rel), join(incoming, rel), { recursive: true, errorOnExist: true, force: false })
    assert.deepEqual(await fingerprint(incoming, paths), expected)
    batches.push({ target, incoming, backup })
  }
  const undo = []
  try {
    for (const { target, incoming, backup } of batches) {
      stopIfRunning(stopHost)
      // 先移走入口，避免 Edge 在程序文件替换期间重新启动宿主。
      const backupOrder = ['Harbor.exe', ...paths.filter((rel) => rel !== 'Harbor.exe')]
      for (const rel of backupOrder) {
        const dest = join(target, rel)
        const old = join(backup, rel)
        if (await info(dest)) {
          assert.equal(norm(await realpath(dest)), norm(dest), `程序路径发生重定向：${dest}`)
          await rename(dest, old)
          undo.push([old, dest])
        }
      }
      for (const rel of [...backupOrder.slice(1), 'Harbor.exe']) {
        const dest = join(target, rel)
        const next = join(incoming, rel)
        await rename(next, dest)
        undo.push([dest, next])
      }
      assert.deepEqual(await fingerprint(target, paths), expected)
      verifyCandidate(target)
      console.log(`已校验：${target}`)
    }
  } catch (error) {
    const failures = []
    for (const [from, to] of undo.reverse()) {
      try { await rename(from, to) } catch (failure) { failures.push(`${from}: ${failure.message}`) }
    }
    if (failures.length) throw new AggregateError([error, ...failures], `同步失败，部分回滚失败；保留目录 ${stage}`)
    throw error
  }
  console.log(`三套程序一致：每套 ${expected.size} 个文件；原程序备份保留在 ${stage}`)
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
