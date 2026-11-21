import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import AdmZip from 'adm-zip'
import { appSelfTestPassed } from '../scripts/lib/run.mjs'
import { assertMatchingReleaseAsset, assertRemoteReleaseSource, releaseSource, verifyReleaseDirectory, verifyReleaseZip } from '../scripts/portable-build-info.mjs'

const commit = 'a'.repeat(40)
const other = 'b'.repeat(40)
const version = '1.2.3'
const source = { version, ref: `refs/tags/v${version}`, gitCommit: commit }
const dataDir = 'E:/isolated/data'
const report = {
  dataDir, channelsOk: true, channelsExpected: 1, channelsMissing: [],
  renderer: { hasBridge: true, rootChildren: 1 }, sessionWriteWorks: true,
  shellWorks: true, ptyWorks: true, fsReadable: true, audits: [{ ok: true }],
}
const reportLine = (data) => `HARBOR_SELF_TEST_JSON ${JSON.stringify(data)}`

test('应用进程退出 0 也必须提供唯一且通过的隔离报告', () => {
  const good = reportLine(report)
  assert.equal(appSelfTestPassed({ status: 0, stdout: `log\n${good}\n` }, dataDir), true)
  const badOutput = [undefined, '', 'HARBOR_SELF_TEST_JSON {', `${good}\n${good}`, ...[
    { dataDir: 'E:/daily' }, { channelsOk: false }, { channelsMissing: ['chat:send'] },
    { ptyWorks: false }, { sessionWriteWorks: false }, { renderer: { hasBridge: true } },
    { audits: [] }, { audits: [{ ok: false }] },
  ].map((patch) => reportLine({ ...report, ...patch }))]
  for (const stdout of badOutput) assert.equal(appSelfTestPassed({ status: 0, stdout }, dataDir), false)
  assert.equal(appSelfTestPassed({ status: 1, stdout: good }, dataDir), false)
})

test('发布来源要求干净的 HEAD 与标签指向同一个提交', () => {
  const run = (status, tag) => (_root, args) => {
    if (args[0] === 'status') return status
    if (args[1] === 'HEAD') return commit
    assert.deepEqual(args, ['rev-parse', '--verify', `${source.ref}^{commit}`])
    return tag
  }
  assert.deepEqual(releaseSource('fixture', version, run('', commit)), source)
  assert.throws(() => releaseSource('fixture', version, run(' M source', commit)), /干净/)
  assert.throws(() => releaseSource('fixture', version, run(null, commit)), /干净/)
  assert.throws(() => releaseSource('fixture', version, run('', other)), /HEAD/)
  assert.throws(() => releaseSource('fixture', version, run('', null)), /HEAD/)
})

test('远端标签对比实际提交，附注标签优先使用 peeled ref', () => {
  assert.doesNotThrow(() => assertRemoteReleaseSource(source, `${commit}\t${source.ref}\n`))
  assert.doesNotThrow(() => assertRemoteReleaseSource(source, `${other}\t${source.ref}\n${commit}\t${source.ref}^{}\n`))
  assert.throws(() => assertRemoteReleaseSource(source, `${commit}\t${source.ref}\n${other}\t${source.ref}^{}\n`), /远端标签/)
  assert.throws(() => assertRemoteReleaseSource(source, ''), /远端标签/)
})

const buildInfo = 'resources/app/build-info.json'
const files = {
  'Harbor.exe': 'exe',
  'resources/app/package.json': JSON.stringify({ version }),
  'resources/app/electron/main.cjs': 'main',
  'resources/app/electron/preload.cjs': 'preload',
  'resources/app/dist/index.html': 'renderer',
  'resources/app/node_modules/node-pty/pty.node': 'native',
  'ffmpeg.dll': 'runtime',
}
const sha256 = Object.fromEntries(Object.entries(files).map(([rel, body]) => [rel, createHash('sha256').update(body).digest('hex')]))
const info = { ...source, channel: 'release', gitDirty: false, sha256 }

function withFixture(fn) {
  const temp = tmpdir()
  const root = mkdtempSync(join(temp, 'harbor-release-guard-'))
  try {
    fn(root)
  } finally {
    assert.equal(dirname(root), temp)
    rmSync(root, { recursive: true, force: true })
  }
}

test('远端同名资产必须是已上传且摘要完全一致', () => withFixture((root) => {
  const file = join(root, 'asset.zip')
  writeFileSync(file, 'fixture')
  const asset = { state: 'uploaded', digest: `sha256:${createHash('sha256').update('fixture').digest('hex')}` }
  assert.doesNotThrow(() => assertMatchingReleaseAsset(asset, file))
  for (const bad of [{}, { ...asset, state: 'starter' }, { ...asset, digest: `sha256:${'a'.repeat(64)}` }]) {
    assert.throws(() => assertMatchingReleaseAsset(bad, file), /人工核对/)
  }
}))

test('目录哈希核对完整运行时，拒绝旧产物，不读取本地数据', () => withFixture((root) => {
  function put(rel, body) {
    const file = join(root, rel)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, body)
  }
  for (const [rel, body] of Object.entries(files)) put(rel, body)
  put('data/sentinel', 'fixture only')
  put('data-location.json', 'fixture only')
  put(buildInfo, JSON.stringify(info))
  assert.equal(verifyReleaseDirectory(root, source), Object.keys(files).length)
  put('ffmpeg.dll', 'changed')
  assert.throws(() => verifyReleaseDirectory(root, source), /ffmpeg.dll/)
  put(buildInfo, JSON.stringify({ ...info, gitCommit: other }))
  assert.throws(() => verifyReleaseDirectory(root, source), /标签不匹配/)
}))

test('ZIP 验证拒绝错提交、脏包、篡改、缺项和混入的运行数据', () => withFixture((root) => {
  const file = join(root, 'fixture.zip')
  function writeZip(entries, meta = info) {
    const zip = new AdmZip()
    for (const [rel, body] of Object.entries({ ...entries, [buildInfo]: JSON.stringify(meta) })) {
      zip.addFile(rel, Buffer.from(body))
    }
    zip.writeZip(file)
  }
  writeZip(files)
  assert.equal(verifyReleaseZip(file, source), Object.keys(files).length)
  const wrongPackage = JSON.stringify({ version: '9.9.9' })
  writeZip({ ...files, 'resources/app/package.json': wrongPackage }, {
    ...info, sha256: { ...sha256, 'resources/app/package.json': createHash('sha256').update(wrongPackage).digest('hex') },
  })
  assert.throws(() => verifyReleaseZip(file, source), /应用版本与标签不一致/)
  for (const meta of [{ ...info, gitCommit: other }, { ...info, gitDirty: true }, { ...info, channel: 'candidate' }]) {
    writeZip(files, meta)
    assert.throws(() => verifyReleaseZip(file, source), /标签不匹配/)
  }
  writeZip({ ...files, 'ffmpeg.dll': 'changed' })
  assert.throws(() => verifyReleaseZip(file, source), /ffmpeg.dll/)
  const { 'ffmpeg.dll': _, ...missing } = files
  writeZip(missing)
  assert.throws(() => verifyReleaseZip(file, source), /ffmpeg.dll/)
  for (const rel of ['data/session.json', 'data-location.json', 'DATA-LOCATION.JSON.broken-1']) {
    writeZip({ ...files, [rel]: 'fixture only' })
    assert.throws(() => verifyReleaseZip(file, source), /不允许的路径/)
  }
}))

test('Windows 自带 tar 生成的 ZIP 能校验，且不携带数据目录或指针', { skip: process.platform !== 'win32' }, () => withFixture((root) => {
  const app = join(root, 'package')
  for (const [rel, body] of Object.entries({ ...files, [buildInfo]: JSON.stringify(info), 'data/sentinel': 'fixture', 'data-location.json': 'fixture', 'data-location.json.broken-1': 'fixture' })) {
    const file = join(app, rel)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, body)
  }
  const file = join(root, 'fixture.zip')
  const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
  const result = spawnSync(tar, ['-a', '-c', '-f', file, '--exclude=data', '--exclude=data/*', '--exclude=data-location.json', '--exclude=data-location.json.*', '-C', app, '.'], { encoding: 'utf8', timeout: 5000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(verifyReleaseZip(file, source), Object.keys(files).length)
}))
