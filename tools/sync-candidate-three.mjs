import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'
import { verifyCandidate } from '../scripts/portable-build-info.mjs'
import { runSync } from './sync-candidate-three-run.mjs'

const dist = resolve(import.meta.dirname, '..', 'dist-portable')

function stopIfRunning(stopHost) {
  if (stopHost) {
    const command = String.raw`$ErrorActionPreference = 'Stop'
      foreach ($hostProcess in @(Get-CimInstance Win32_Process -Filter "Name='Harbor.exe'")) {
        if ($hostProcess.ExecutablePath -ine 'E:\Harbor\Harbor.exe' -or $hostProcess.CommandLine -notmatch '(?i)native-host\.cjs(?:"|\s|$)') { continue }
        $current = Get-CimInstance Win32_Process -Filter "ProcessId=$($hostProcess.ProcessId)"
        if ($current -and $current.CreationDate -eq $hostProcess.CreationDate -and $current.ExecutablePath -ieq 'E:\Harbor\Harbor.exe' -and $current.CommandLine -match '(?i)native-host\.cjs(?:"|\s|$)') {
          $owned = Get-Process -Id $current.ProcessId -ErrorAction SilentlyContinue
          if ($owned -and $owned.Path -ieq 'E:\Harbor\Harbor.exe') {
            $owned | Stop-Process -Force
            if (-not $owned.WaitForExit(4000)) { throw 'Harbor extension host did not exit' }
          }
        }
      }`
    const stopped = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', windowsHide: true, timeout: 20000 })
    if (stopped.error) throw stopped.error
    assert.equal(stopped.status, 0, stopped.stderr)
  }
  const result = spawnSync('tasklist.exe', ['/FI', 'IMAGENAME eq Harbor.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 20000 })
  if (result.error) throw result.error
  assert.equal(result.status, 0, '无法确认 Harbor 进程状态')
  assert.doesNotMatch(result.stdout, /^"Harbor\.exe",/im, '请先从系统托盘完全退出 Harbor，再同步')
}

runSync(process.argv.slice(2), {
  base: join(dist, '.sync-candidate-three'),
  candidates: join(dist, 'candidates'),
  targets: [join(dist, 'Harbor'), 'E:\\Harbor-Dev\\dist-portable\\Harbor', 'E:\\Harbor'],
  lock: '\\\\.\\pipe\\harbor-sync-candidate-three-v1',
  verify: verifyCandidate,
  guard: stopIfRunning,
}).catch((error) => {
  console.error(error)
  process.exitCode = 1
})
