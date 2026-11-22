import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, readdir, readFile, writeFile, mkdtemp, realpath, lstat, stat, rm } from 'node:fs/promises'
import { basename, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { Cdp } from './acceptance-cdp.mjs'
import { NEW_CHAT, SEND } from './shot/ui-selectors.mjs'
import { verifyCandidate } from '../scripts/portable-build-info.mjs'
import { desktopIsolationArgs, runDesktopSelfTest } from './acceptance-desktop-launch.mjs'
import { pasteFixtureImage } from './acceptance-desktop-responses.mjs'
import { nativeDesktopFixtures } from './acceptance-desktop-native.mjs'

const root = resolve(import.meta.dirname, '..')
const args = process.argv.slice(2)
assert.equal(process.platform, 'win32')
const modes = Object.keys(nativeDesktopFixtures).map((name) => `--${name}`)
assert.ok(args.length === 1 || (args.length === 2 && modes.includes(args[1])), `Usage: node tools/acceptance-desktop.mjs <candidate-directory> [${modes.join('|')}]`)
const mode = args[1]?.slice(2) ?? 'chat-completions'
const fixture = nativeDesktopFixtures[mode]
const { chatPath = '/chat/completions', basePath = '/v1', requestPath = '/v1/chat/completions' } = fixture ?? {}
const base = await realpath(join(root, 'dist-portable', 'candidates'))
const candidate = await realpath(resolve(args[0]))
assert.equal(candidate, join(base, basename(candidate)))
assert.ok(/^Harbor-/.test(basename(candidate)))
const count = verifyCandidate(candidate)
let runs = await realpath(root)
for (const part of ['data', 'harbor-test', 'runs']) {
  runs = join(runs, part)
  await mkdir(runs).catch((error) => { if (error.code !== 'EEXIST') throw error })
  assert.ok((await lstat(runs)).isDirectory())
  assert.equal(await realpath(runs), runs)
}
const run = await mkdtemp(join(runs, 'desktop-'))
const copy = join(run, 'app')
const data = join(copy, 'data')
const workspace = join(data, 'workspace')
const exe = join(copy, 'Harbor.exe')
const evidence = { candidate, mode, checksummedFiles: count, processes: [], requests: [], steps: [], result: 'FAIL' }
let owned, browser, stage = 'setup', phase = 1, released = false
const servers = []
const stageOf = (next) => { stage = next; console.log(`STEP ${next}`) }
const present = async (file) => stat(file).then(() => true, (e) => { if (e.code === 'ENOENT') return false; throw e })
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'))
async function wait(label, fn, ms = 18000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const got = await fn()
    if (got) return got
    await sleep(100)
  }
  throw Error(`Timeout: ${label}`)
}
async function listen(server) {
  await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok))
  servers.push(server)
  return server.address().port
}
function reply(res, name, value, tool) {
  if (fixture) return fixture.reply(res, name, value, tool)
  const send = (delta, finish_reason) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  if (tool) {
    send({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${name}`, type: 'function', function: { name: tool, arguments: JSON.stringify(value) } }] }, null)
    send({}, 'tool_calls')
  } else {
    send({ role: 'assistant', content: value }, 'stop')
  }
  res.end('data: [DONE]\n\n')
}
function mock(req, res) {
  if (req.method !== 'POST' || req.url !== requestPath) return res.writeHead(404).end()
  let body = ''
  req.on('data', (part) => { body += part; if (body.length > 8_000_000) req.destroy() })
  req.on('end', () => {
    try {
      const input = JSON.parse(body)
      const call = evidence.requests.filter((item) => item.phase === phase).length + 1
      const wire = fixture ? fixture.input(req, input, phase, call) : { input: input.messages ?? [] }
      const serialized = JSON.stringify(wire.input)
      const model = fixture?.modelFromPath?.(req.url) ?? input.model
      assert.equal(model, 'desktop-selected', 'Fixture model was not selected')
      evidence.requests.push({ phase, call, model, original: serialized.includes('HARBOR_DESKTOP_FIXTURE'), resumed: serialized.includes('继续刚才的任务'), hasImage: wire.hasImage, returnedTool: wire.returnedTool, summary: wire.summary })
      if (phase === 1 && call === 1) return reply(res, 'first', { path: 'first.txt', content: 'fixture-first\n' }, 'write_file')
      if (phase === 1 && !released) {
        const timer = setInterval(() => {
          if (released) { clearInterval(timer); reply(res, 'pause', 'Paused fixture checkpoint.') }
        }, 50)
        res.on('close', () => clearInterval(timer))
        return
      }
      if (phase === 2 && call === 1) return reply(res, 'second', { path: 'second.txt', content: 'fixture-second\n' }, 'write_file')
      if (phase === 2 && call === 2) return reply(res, 'verify', { path: 'second.txt' }, 'read_file')
      reply(res, 'done', 'HARBOR_DESKTOP_FIXTURE_DONE')
    } catch (error) {
      console.error('Fixture request rejected:', error.message)
      res.writeHead(400).end('Malformed fixture request')
    }
  })
}
function spawnWait(bin, argv, options) {
  const child = spawn(bin, argv, options)
  const end = new Promise((ok, no) => { child.once('error', no); child.once('exit', (code, signal) => ok({ code, signal })) })
  end.catch(() => {})
  return { child, end }
}
async function evaluate(expression) {
  const result = await Promise.race([browser.cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }), sleep(4000).then(() => { throw Error('CDP evaluation timed out') })])
  if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text)
  return result.result.value
}
const button = (labels, selector = 'button', action = true) => `(() => {
  const options = ${JSON.stringify(labels)};
  const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find(e => !e.disabled && e.getClientRects().length &&
    [e.getAttribute('aria-label'), e.getAttribute('title'), e.textContent.trim()].some(x => options.includes(x)));
  ${action ? 'element?.click();' : ''} return Boolean(element);
})()`
async function click(label, labels, selector) {
  await wait(label, () => evaluate(button(labels, selector)))
}
async function start(proxy, env) {
  const reservation = createServer()
  const port = await listen(reservation)
  await new Promise((done) => reservation.close(done))
  owned = spawnWait(exe, [`--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
    ...desktopIsolationArgs(proxy)],
  { env, cwd: copy, stdio: 'ignore' })
  evidence.processes.push({ pid: owned.child.pid, port })
  const target = await wait('owned CDP target', async () => {
    if (owned.child.exitCode !== null) throw Error(`Harbor exited: ${owned.child.exitCode}`)
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(600) }).catch(() => null)
    if (!response?.ok) return null
    return (await response.json()).find((item) => {
      if (item.type !== 'page' || !item.url.startsWith('file:')) return false
      return fileURLToPath(item.url).toLowerCase().startsWith(`${copy.toLowerCase()}${sep}`)
    })
  })
  const url = new URL(target.webSocketDebuggerUrl)
  assert.equal(url.host, `127.0.0.1:${port}`)
  const ws = new WebSocket(url)
  await new Promise((ok, no) => { ws.addEventListener('open', ok, { once: true }); ws.addEventListener('error', no, { once: true }) })
  browser = { ws, cdp: new Cdp(ws) }
  const self = await wait('isolated application', async () => evaluate('window.workbench?.selfTest()?.then(({dataDir, workdir}) => ({dataDir, workdir}))'))
  assert.equal(self.dataDir.toLowerCase(), data.toLowerCase())
  assert.equal(self.workdir.toLowerCase(), workspace.toLowerCase())
}
async function stop() {
  if (!owned) return
  if (browser) {
    void evaluate('window.workbench.quitApp()').catch(() => {})
  }
  const result = await Promise.race([owned.end, sleep(5000).then(() => null)]).catch(() => null)
  if (!result && owned.child.exitCode === null) {
    owned.child.kill()
    await owned.end.catch(() => {})
  }
  if (browser) browser.ws.close()
  browser = null
  owned = null
  return result
}
async function getTasks() {
  const paths = (await readdir(join(data, 'tasks'))).filter((file) => /^task_.*\.json$/.test(file))
  return Promise.all(paths.map((file) => readJson(join(data, 'tasks', file))))
}
async function approve(file, beforeClick = () => {}) {
  const label = `[role="dialog"][aria-label="等待确认"]`
  const seen = await wait(`approval for ${file}`, () => evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(label)});
    return el?.getClientRects().length ? el.innerText : null;
  })()`))
  assert.ok(seen.includes(file), `Unexpected approval: ${seen}`)
  assert.equal(await present(join(workspace, file)), false, 'File exists before approval')
  await beforeClick()
  await click(`approve ${file}`, ['允许本次', '允许这次执行', '确认写入'], `${label} button`)
  await wait(`written ${file}`, () => present(join(workspace, file)))
}

try {
  stageOf('copy & isolate')
  const system = process.env.SystemRoot
  assert.ok(system && /^[A-Za-z]:\\/.test(system))
  const dup = spawnWait(join(system, 'System32', 'robocopy.exe'), [candidate, copy, '/E', '/XJ', '/R:0', '/W:0', '/XD', 'data', '/XF', 'data-location.json', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'], { stdio: 'inherit', windowsHide: true })
  const copyResult = await dup.end
  assert.ok(Number.isInteger(copyResult.code) && copyResult.code < 8, 'Candidate copy failed')
  assert.equal(verifyCandidate(copy), count)
  const env = { SystemRoot: system, WINDIR: system, PATH: join(system, 'System32'), ComSpec: join(system, 'System32', 'cmd.exe') }
  for (const key of ['APPDATA', 'LOCALAPPDATA', 'HOME', 'TEMP', 'USERPROFILE']) {
    env[key] = join(run, key)
    await mkdir(env[key])
  }
  env.TMP = env.TEMP
  env.HOMEDRIVE = env.HOME.slice(0, 2)
  env.HOMEPATH = env.HOME.slice(2)
  const deny = createServer((_req, res) => { evidence.proxyRejected = (evidence.proxyRejected ?? 0) + 1; res.writeHead(403).end() })
  deny.on('connect', (_req, socket) => { evidence.proxyRejected = (evidence.proxyRejected ?? 0) + 1; socket.end('HTTP/1.1 403 Forbidden\r\n\r\n') })
  const proxy = await listen(deny)
  const upstream = await listen(createServer(mock))
  await mkdir(workspace, { recursive: true })
  const pointer = JSON.stringify({ dataDir: data })
  for (const base of [copy, join(copy, 'resources', 'app')]) {
    await writeFile(join(base, 'data-location.json'), pointer, { flag: 'wx' })
  }
  const provider = { id: 'desktop-local', name: 'Desktop Local', kind: 'openai', chatPath, baseUrl: `http://127.0.0.1:${upstream}${basePath}`, models: ['desktop-default', 'desktop-selected'], enabled: true }
  if (fixture) provider.modelCapabilities = { 'desktop-selected': { vision: true } }
  if (mode === 'anthropic') provider.extraBody = { thinking: { type: 'adaptive' } }
  if (!fixture?.keyless) provider.credentialRef = 'fixture:desktop'
  await writeFile(join(data, 'config.json'), JSON.stringify({ version: 3, general: { workdir: workspace, onboarded: true, onboardingDismissed: true, minimizeToTray: false, autoTitle: false }, providers: [provider], assistant: { model: 'desktop-default', planFirst: false, clarifyFirst: false, verifyAfterEdit: false, scaleFirst: false }, tools: { permission: 'ask', fileScope: 'workspace' }, security: { network: { mode: 'deny' } }, fallback: { enabled: false, attempts: 0 }, router: { enabled: false } }), { flag: 'wx' })
  if (provider.credentialRef) await writeFile(join(data, 'credentials.json'), JSON.stringify({ version: 1, backend: 'plain', entries: { [provider.credentialRef]: { value: 'not-a-real-credential' } } }), { flag: 'wx' })
  stageOf('packaged self-test')
  evidence.selfTest = await runDesktopSelfTest({ exe, cwd: copy, env, data, proxy }).catch((error) => ({ error: error.message }))
  assert.equal(evidence.requests.length, 0, 'Self-test should not call the model fixture')
  if (evidence.selfTest.error) console.error('Packaged self-test failed; continuing to collect independent interaction evidence.')
  stageOf('select model & send')
  await start(proxy, env)
  await wait('startup overlay dismissed', () => evaluate(`!document.querySelector('.harbor-boot')`))
  await wait('new conversation', () => evaluate(NEW_CHAT))
  await click('model picker', ['选择模型'])
  await click('selected model', ['desktop-selected'])
  await wait('selected label', () => evaluate('document.querySelector(\'button[aria-label="选择模型"]\')?.innerText.includes("desktop-selected")'))
  await wait('composer', () => evaluate(`(() => {const e = [...document.querySelectorAll('textarea')].find(x=>x.getClientRects().length && !x.disabled); if (!e) return false; e.focus(); return true})()`))
  if (fixture) {
    assert.equal(await evaluate(pasteFixtureImage()), true)
    await wait('pasted image preview', () => evaluate(`Boolean(document.querySelector('img[src^="data:image/"]'))`))
  }
  await browser.cdp.send('Input.insertText', { text: 'HARBOR_DESKTOP_FIXTURE：本轮只分析，不修改。\n' + '项目资料。'.repeat(1900) })
  await wait('send message', () => evaluate(SEND))
  stageOf('approve first write & pause')
  await wait('explicit single-write exception', () => evaluate(`Boolean(document.querySelector('[role="dialog"][aria-label="等待确认"]')?.innerText.includes('不会开启后续写入'))`))
  assert.equal(await present(join(workspace, '.harbor', 'attachments')), false, 'Long prompt wrote project attachments')
  const screenshot = await Promise.race([
    browser.cdp.send('Page.captureScreenshot', { format: 'png' }),
    sleep(4000).then(() => { throw Error('Approval screenshot timed out') }),
  ])
  await writeFile(join(run, 'write-approval.png'), Buffer.from(screenshot.data, 'base64'), { flag: 'wx' })
  evidence.approvalScreenshot = 'write-approval.png'
  evidence.steps.push({ check: 'long-readonly-prompt', projectAttachmentsCreated: false, singleWriteException: true })
  await approve('first.txt', () => click('pause control', ['暂停生成']))
  const paused = await wait('paused task on disk', async () => (await getTasks()).find((item) => item.status === 'paused'), 7000).catch(async () => {
    released = true
    return wait('paused after releasing next response', async () => (await getTasks()).find((item) => item.status === 'paused'))
  })
  const first = join(workspace, 'first.txt')
  assert.equal(await readFile(first, 'utf8'), 'fixture-first\n')
  assert.equal(await present(join(workspace, 'second.txt')), false)
  const time = (await stat(first, { bigint: true })).mtimeNs.toString()
  evidence.steps.push({ phase: 1, taskId: paused.id, sessionId: paused.sessionId, status: paused.status, firstMtimeNs: time })
  stageOf('quit owned process & reopen')
  assert.deepEqual(await stop(), { code: 0, signal: null })
  phase = 2
  await start(proxy, env)
  const requestsBeforeClick = evidence.requests.length
  await sleep(500)
  assert.equal(evidence.requests.length, requestsBeforeClick)
  stageOf('resume original task & approve second write')
  if (!(await evaluate(button(['继续'], 'section[aria-label="最近工作"] button')))) {
    await click('open task panel', ['任务'])
    await click('resume original task', ['继续'], '[aria-label="任务中心"] button')
  }
  await approve('second.txt')
  const final = await wait('same task completed', async () => (await getTasks()).find((item) => item.id === paused.id && item.status === 'completed'))
  assert.equal(final.sessionId, paused.sessionId)
  assert.equal(final.resumeCount, (paused.resumeCount ?? 0) + 1)
  assert.equal((await getTasks()).length, 1)
  assert.equal(await readFile(first, 'utf8'), 'fixture-first\n')
  assert.equal((await stat(first, { bigint: true })).mtimeNs.toString(), time)
  assert.equal(await readFile(join(workspace, 'second.txt'), 'utf8'), 'fixture-second\n')
  assert.equal(final.steps.filter((item) => item.tool === 'write_file' && item.ok).length, 2)
  assert.deepEqual(final.changedFiles.map(({ path }) => path).sort(), [first, join(workspace, 'second.txt')].sort())
  const resumed = evidence.requests.find((item) => item.phase === 2)
  assert.ok(resumed?.original && resumed?.resumed)
  if (fixture) {
    assert.equal(evidence.requests[0]?.hasImage, true)
    assert.ok(evidence.requests.some((item) => item.returnedTool === 'verify'))
  }
  await click('delivery task link', ['查看任务'], 'section[aria-label="交付"] button')
  await click('delivery conversation link', ['定位到对话'], '[aria-label="任务中心"] button')
  await click('delivery changes link', ['查看改动 · 2 个文件'], 'section[aria-label="交付"] button')
  await wait('task-specific changes', () => evaluate(`document.querySelector('[aria-label="任务改动"]')?.innerText.includes('second.txt')`))
  evidence.steps.push({ phase: 2, taskId: final.id, sessionId: final.sessionId, status: final.status, firstMtimeNs: time, resumeCount: final.resumeCount, writes: 2, deliveryLinks: true })
  assert.deepEqual(await stop(), { code: 0, signal: null })
  assert.equal(verifyCandidate(candidate), count)
  evidence.interactionResult = 'PASS'
  evidence.result = evidence.selfTest.error ? 'FAIL' : 'PASS'
  if (evidence.result !== 'PASS') process.exitCode = 1
} catch (error) {
  evidence.failure = { stage, message: String(error.message) }
  if (browser) evidence.visible = await evaluate('document.body.innerText.slice(-2800)').catch(() => '')
  console.error(evidence.failure)
  process.exitCode = 1
} finally {
  await stop()
  for (const server of servers) { server.closeAllConnections(); server.close() }
  assert.equal(await realpath(run), run)
  if (evidence.result === 'PASS') await rm(copy, { recursive: true, force: true })
  const report = join(run, 'evidence.json')
  await writeFile(report, JSON.stringify(evidence, null, 2), { flag: 'wx' })
  console.log(`${evidence.result} ${report}`)
}
