import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const childCode = `
const { runSync } = await import(process.argv[1])
const { verifyCandidate } = await import(process.argv[2])
const fixture = JSON.parse(process.argv[3])
try {
  await runSync(fixture.args, {
    ...fixture.config, verify: verifyCandidate,
    guard: () => {
      console.log('guard')
      if (fixture.blockGuard) throw new Error('Harbor occupying installation')
    },
    checkpoint: async (tag) => {
      if (tag === fixture.pause) {
        console.log('paused ' + tag)
        await new Promise(() => {})
      }
    },
  })
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}`
const moduleUrl = pathToFileURL(join(import.meta.dirname, 'sync-candidate-three-run.mjs')).href
const verifierUrl = pathToFileURL(join(import.meta.dirname, '..', 'scripts', 'portable-build-info.mjs')).href
const fixtureFiles = {
  'Harbor.exe': 'exe', 'ffmpeg.dll': 'dll', 'locales/en-US.pak': 'locale',
  'resources/app/package.json': '{}', 'resources/app/electron/main.cjs': 'electron',
  'resources/app/dist/index.html': 'html', 'resources/app/harbor-edge/dist/sidepanel/manifest.json': '{}',
}
const dataFiles = ['data/state.bin', 'data-location.json', 'data-location.json.bak', 'resources/local-only', 'local-note.txt']
const fixtures = async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'harbor-sync-isolated-'))
  const config = { base: join(root, 'txns'), candidates: join(root, 'candidates'),
    targets: ['main', 'dev', 'stable'].map((name) => join(root, name)), lock: `\\\\.\\pipe\\harbor-test-${randomUUID()}` }
  const source = join(config.candidates, 'Harbor-fixture')
  const children = new Set()
  t.after(async () => {
    await Promise.all([...children].map(async (child) => { child.kill('SIGKILL'); await once(child, 'close') }))
    assert.equal(join(tmpdir(), root.split(/[\\/]/).at(-1)), root)
    assert.match(root.split(/[\\/]/).at(-1), /^harbor-sync-isolated-/)
    await rm(root, { recursive: true })
  })
  for (const [index, dir] of [source, ...config.targets].entries()) {
    const hashes = {}
    for (const [rel, seed] of Object.entries(fixtureFiles)) {
      if (index === 2 && rel === 'ffmpeg.dll') continue
      const payload = `${seed}:${index}`
      const path = join(dir, rel)
      await mkdir(join(path, '..'), { recursive: true })
      await writeFile(path, payload)
      if (rel === 'Harbor.exe' || rel.startsWith('resources/app/')) hashes[rel] = createHash('sha256').update(payload).digest('hex')
    }
    await mkdir(join(dir, 'resources/app/empty'))
    if (index === 0) await writeFile(join(dir, 'resources/app/build-info.json'), JSON.stringify({ channel: 'candidate', gitDirty: false, sha256: hashes }))
    else {
      await mkdir(join(dir, 'data'))
      for (const rel of dataFiles) await writeFile(join(dir, rel), Buffer.from([0, 255, index, 10, 13]))
    }
  }
  async function data() {
    return Promise.all(config.targets.map((dir) => Promise.all(dataFiles.map(async (rel) => {
      const path = join(dir, rel)
      return [await readFile(path), (await lstat(path, { bigint: true })).ino]
    }))))
  }
  async function tree(base, rel = '') {
    const values = []
    for (const entry of await readdir(join(base, rel), { withFileTypes: true })) {
      const next = rel ? `${rel}/${entry.name}` : entry.name
      if (dataFiles.includes(next) || next === 'data') continue
      if (entry.isDirectory()) values.push([next, 'dir'], ...await tree(base, next))
      else values.push([next, await readFile(join(base, next))])
    }
    return values.sort(([a], [b]) => a.localeCompare(b))
  }
  function launch(args, options = {}) {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childCode, moduleUrl, verifierUrl, JSON.stringify({ args, config, ...options })], { windowsHide: true })
    children.add(child)
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => { out += chunk })
    child.stderr.setEncoding('utf8').on('data', (chunk) => { err += chunk })
    const done = once(child, 'close').then(([code, signal]) => { children.delete(child); return { code, signal, out, err } })
    async function paused() {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 8000)
      try {
        while (!out.includes(`paused ${options.pause}\n`)) {
          await Promise.race([once(child.stdout, 'data', { signal: controller.signal }), done.then((result) => {
            throw new Error(`子进程未到达 ${options.pause} ${JSON.stringify(result)}`)
          })])
        }
      } finally { clearTimeout(timeout); controller.abort() }
    }
    async function kill() {
      assert.ok(child.kill('SIGKILL'))
      const result = await done
      assert.equal(result.signal, 'SIGKILL', JSON.stringify(result))
    }
    return { done, paused, kill }
  }
  async function run(args, expected = 0, options) {
    const result = await launch(args, options).done
    assert.equal(result.code, expected, JSON.stringify(result))
    return result.out + result.err
  }
  return { source, config, data, tree, launch, run, baseline: await Promise.all(config.targets.map((target) => tree(target))), dataBefore: await data() }
}

const windowsOnly = { skip: process.platform !== 'win32', timeout: 35_000 }
for (const [point, mode] of [
  ['preparing', '--rollback'], ['prepared', '--resume'], ['linked:backup:0:Harbor.exe', '--resume'],
  ['moved:backup:0:Harbor.exe', '--rollback'], ['moved:backup:0:resources/app', '--resume'],
  ['moved:install:1:resources/app', '--rollback'], ['moved:install:1:Harbor.exe', '--rollback'],
  ['finishing:committed', '--resume'],
]) {
  test(`强杀 ${point} 后运行 ${mode}`, windowsOnly, async (t) => {
    const f = await fixtures(t)
    const expected = await f.tree(f.source)
    await f.run([f.source, '--check'])
    const first = f.launch([f.source, '--apply'], { pause: point })
    await first.paused()
    assert.match(await f.run([f.source, '--check'], 1), /独占同步锁/)
    await first.kill()
    if (point === 'moved:backup:0:Harbor.exe') {
      await assert.rejects(lstat(join(f.config.targets[0], 'Harbor.exe')), { code: 'ENOENT' })
    }
    assert.match(await f.run([f.source, '--apply'], 1), /待处理同步事务/)
    assert.match(await f.run([f.source, '--check'], 1), /待处理同步事务/)
    assert.equal((await readdir(f.config.base)).length, 1)
    if (mode === '--resume') await rename(f.source, join(f.config.candidates, 'candidate-moved-away'))
    await f.run([mode])
    const installed = await Promise.all(f.config.targets.map((target) => f.tree(target)))
    assert.deepEqual(installed, mode === '--resume' ? [...f.config.targets].map(() => expected) : f.baseline)
    assert.deepEqual(await f.data(), f.dataBefore)
    assert.match(await f.run([mode], 1), /没有待恢复/)
  })
}

test('回滚先复查进程，回滚中断后继续回滚', windowsOnly, async (t) => {
  const f = await fixtures(t)
  const first = f.launch([f.source, '--apply'], { pause: 'moved:install:1:Harbor.exe' })
  await first.paused()
  await first.kill()
  assert.match(await f.run(['--rollback'], 1, { blockGuard: true }), /occupying installation/)
  assert.ok(await lstat(join(f.config.targets[1], 'Harbor.exe')))
  const second = f.launch(['--rollback'], { pause: 'moved:rollback-install:1:Harbor.exe' })
  await second.paused()
  await second.kill()
  assert.match(await f.run(['--resume'], 1), /已开始回滚/)
  await f.run(['--rollback'])
  assert.deepEqual(await Promise.all(f.config.targets.map((target) => f.tree(target))), f.baseline)
  assert.deepEqual(await f.data(), f.dataBefore)
})

test('恢复拒绝未知文件和被重定向的 resources', windowsOnly, async (t) => {
  const f = await fixtures(t)
  const first = f.launch([f.source, '--apply'], { pause: 'moved:backup:0:Harbor.exe' })
  await first.paused()
  await first.kill()
  const dest = join(f.config.targets[0], 'Harbor.exe')
  await writeFile(dest, 'unknown')
  for (const command of ['--resume', '--rollback']) assert.match(await f.run([command], 1), /未知或已变化/)
  assert.equal(await readFile(dest, 'utf8'), 'unknown')
  await rename(dest, join(f.config.targets[0], 'manual-copy.exe'))
  const resources = join(f.config.targets[0], 'resources')
  const saved = join(f.config.targets[0], 'resources-saved')
  await rename(resources, saved)
  await symlink(join(f.config.targets[1], 'resources'), resources, 'junction')
  assert.match(await f.run(['--rollback'], 1), /不是普通目录|发生重定向/)
  assert.deepEqual(await f.data().then((data) => data.slice(1)), f.dataBefore.slice(1))
})
