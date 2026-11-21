import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { desktopIsolationArgs, runDesktopSelfTest } from './acceptance-desktop-launch.mjs'

const options = {
  exe: 'D:/isolated/app/Harbor.exe', cwd: 'D:/isolated/app', data: 'D:/isolated/app/data', proxy: 43122,
  env: { LOCALAPPDATA: 'D:/isolated/local', TEMP: 'D:/isolated/temp' },
}
const report = {
  dataDir: options.data, channelsOk: true, channelsExpected: 1, channelsMissing: [],
  renderer: { hasBridge: true, rootChildren: 1 }, sessionWriteWorks: true, fsReadable: true,
  shellWorks: true, ptyWorks: true, audits: [{ ok: true }],
}

function fakeLaunch(output, status = 0) {
  return (exe, args, spawnOptions) => {
    assert.equal(exe, options.exe)
    assert.deepEqual(args, ['--self-test', ...desktopIsolationArgs(options.proxy)])
    assert.deepEqual(spawnOptions, {
      cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    queueMicrotask(() => {
      child.stdout.end(output)
      child.stderr.end()
      child.emit('close', status)
    })
    return child
  }
}

const json = (value) => `HARBOR_SELF_TEST_JSON ${JSON.stringify(value)}\n`

test('候选自检采用副本绝对路径与隔离参数，完整报告才通过', async () => {
  const args = desktopIsolationArgs(options.proxy)
  assert.ok(args.includes('--proxy-server=http://127.0.0.1:43122'))
  assert.ok(args.includes('--disable-background-networking'))
  assert.ok(!args.some((arg) => arg.startsWith('--remote-debugging')))
  assert.throws(() => desktopIsolationArgs('43122'))
  const result = await runDesktopSelfTest(options, fakeLaunch(json(report)))
  assert.equal(result.dataDir, options.data)
  assert.equal(result.status, 0)
})

test('候选自检退出 0 但无报告、路径不符或关键检查失败，仍拒绝', async () => {
  for (const output of ['', json({ ...report, dataDir: 'E:/Harbor/data' }), json({ ...report, ptyWorks: false })]) {
    await assert.rejects(runDesktopSelfTest(options, fakeLaunch(output)), /Packaged self-test failed/)
  }
  await assert.rejects(runDesktopSelfTest(options, fakeLaunch(json(report), 1)), /exit=1/)
})
