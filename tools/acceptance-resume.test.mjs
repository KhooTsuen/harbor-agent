import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { makeRunDir } from './acceptance-fixtures.mjs'

const root = resolve(import.meta.dirname, '..')
const require = createRequire(import.meta.url)
const sessionId = 'resume-fixture'
const first = 'first.txt'
const second = 'second.txt'
const assistant = { planFirst: false, clarifyFirst: false, verifyAfterEdit: false }

if (process.argv[2] === '--worker') {
  const dir = process.cwd()
  assert.equal(process.env.HARBOR_UNIT_TEST, '1')
  assert.equal(process.env.HARBOR_UNIT_TEST_DATA_DIR, dir)
  assert.equal(dirname(dir), join(realpathSync(root), 'data', 'harbor-test', 'runs'))
  assert.match(basename(dir), new RegExp(`^acceptance-${process.ppid}-[a-zA-Z0-9]+$`))
  assert.equal(realpathSync(dir), dir)
  assert.ok(process.permission.has('fs.write', join(dir, 'workspace', second)))
  assert.equal(process.permission.has('fs.write', join(dirname(dir), second)), false)
  assert.equal(process.permission.has('child'), false)
  const { DIRS, ensureDirs } = require('../electron/core/paths.cjs')
  assert.equal(DIRS.data, dir)
  const workspace = join(dir, 'workspace')
  assert.equal(DIRS.workspace, workspace)
  ensureDirs()
  assert.equal(realpathSync(workspace), workspace)
  const store = require('../electron/core/task.cjs')
  const api = require('../electron/core/llm.cjs')
  const provider = { id: 'fixture', kind: 'openai', baseUrl: 'https://fixture.invalid', enabled: true, models: ['fixture'] }
  const configApi = require('../electron/core/config.cjs')
  configApi.hasKey = () => true
  configApi.providerKey = () => 'fixture'
  const config = configApi.get()
  for (const [key, value] of Object.entries(assistant)) assert.equal(config.assistant[key], value)
  const resumeTaskId = process.argv[3] ?? ''
  const firstPath = join(workspace, first)
  const secondPath = join(workspace, second)
  if (resumeTaskId) {
    const previous = store.get(resumeTaskId)
    assert.equal(previous?.status, 'paused')
    assert.equal(previous.workdir, workspace)
    assert.equal(previous.resumeCount, 0)
    assert.equal(readFileSync(firstPath, 'utf8'), first)
  } else {
    assert.deepEqual(store.list({ sessionId }), [])
    assert.throws(() => statSync(firstPath), { code: 'ENOENT' })
  }
  assert.throws(() => statSync(secondPath), { code: 'ENOENT' })
  let calls = 0
  let paused = false
  let taskId = ''
  const file = resumeTaskId ? second : first
  const target = resumeTaskId ? secondPath : firstPath
  const writes = []
  globalThis.fetch = async () => { throw Error('Unexpected network request') }
  api.chatStream = async ({ messages, provider: used, model, purpose }) => {
    assert.equal(used.id, provider.id)
    assert.equal(model, 'fixture')
    if (purpose === 'summary') {
      return { content: 'Done.', reasoning: '', finishReason: 'stop', toolCalls: [] }
    }
    calls += 1
    if (calls === 1 && resumeTaskId) {
      const transcript = messages.map((item) => item.content).join('\n')
      assert.match(transcript, /最近一步：write_file 成功/)
    }
    return calls === 1
      ? { content: '', reasoning: '', finishReason: 'tool_calls', toolCalls: [{ id: `write-${file}`, name: 'write_file', arguments: JSON.stringify({ path: target, content: file }) }] }
      : { content: 'Done.', reasoning: '', finishReason: 'stop', toolCalls: [] }
  }
  const history = [{ role: 'user', content: '依次创建 first.txt 和 second.txt' }]
  if (resumeTaskId) history.push({ role: 'user', content: '继续刚才的任务' })
  const result = await require('../electron/handlers/chat-run.cjs').runTurn({
    payload: { resumeTaskId, temporary: true }, rawHistory: history, history,
    effective: { ...config, providers: [provider], activeProvider: provider, assistant: { ...config.assistant, model: 'fixture' } },
    workdir: workspace, mode: 'agent', controller: new AbortController(),
    pause: { get requested() { return paused } }, sessionId, phaseKey: `fixture-${process.pid}`,
    confirm: async (request) => assert.fail(`意外的确认请求：${JSON.stringify(request)}`),
    emit(event) {
      if (event.type === 'task') taskId = event.taskId
      if (event.name === 'write_file' && ['agent.tool.completed', 'agent.tool.failed'].includes(event.type)) {
        writes.push({ id: event.toolCallId, ok: event.ok, result: event.result })
        if (!resumeTaskId && event.ok) paused = true
      }
    },
  })
  assert.equal(calls, resumeTaskId ? 2 : 1)
  assert.equal(result.paused === true, !resumeTaskId)
  assert.deepEqual(writes.map(({ id, ok }) => ({ id, ok })), [{ id: `write-${file}`, ok: true }], JSON.stringify(writes))
  const receipt = writes[0].result
  const writtenPath = /^新建 (.+)（0 → \d+ 字节，1 行）$/.exec(receipt)?.[1]
  assert.equal(writtenPath, target, `期望写入 ${target}，实际工具回执：${receipt}`)
  assert.equal(realpathSync(writtenPath), target)
  assert.equal(readFileSync(target, 'utf8'), file)
  const tasks = store.list({ sessionId })
  assert.equal(tasks.length, 1)
  assert.ok(taskId)
  assert.equal(tasks[0].id, taskId)
  assert.equal(tasks[0].status, resumeTaskId ? 'completed' : 'paused')
  assert.equal(tasks[0].resumeCount, resumeTaskId ? 1 : 0)
  assert.deepEqual(tasks[0].steps.filter((item) => item.tool === 'write_file').map((item) => [item.args?.path, item.ok]),
    (resumeTaskId ? [firstPath, secondPath] : [firstPath]).map((path) => [path, true]))
  console.log(`RESUME_RESULT ${JSON.stringify({ taskId, pid: process.pid, writtenPath })}`)
} else {
  test('新进程恢复同一任务，已完成的写入不再调用', (t) => {
    const repo = realpathSync(root)
    const dir = makeRunDir(repo)
    assert.equal(dirname(dir), join(repo, 'data', 'harbor-test', 'runs'))
    const entry = fileURLToPath(import.meta.url)
    try {
      const home = join(dir, 'home')
      const temp = join(dir, 'temp')
      mkdirSync(home)
      mkdirSync(temp)
      // 写入闸读取进程配置，而不是 runTurn 的 effective。
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ assistant, tools: { permission: 'full', fileScope: 'workspace' } }), { flag: 'wx' })
      function run(taskId) {
        const env = Object.fromEntries(['SYSTEMROOT', 'WINDIR'].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []))
        Object.assign(env, { HARBOR_UNIT_TEST: '1', HARBOR_UNIT_TEST_DATA_DIR: dir,
          HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: temp, TMP: temp, TMPDIR: temp })
        const args = ['--permission', `--allow-fs-read=${repo}`, `--allow-fs-write=${dir}`,
          entry, '--worker', ...(taskId ? [taskId] : [])]
        const result = spawnSync(process.execPath, args, { cwd: dir, env, encoding: 'utf8', timeout: 15000, windowsHide: true })
        assert.ifError(result.error)
        assert.equal(result.status, 0, result.stdout + result.stderr)
        const line = /^RESUME_RESULT (.+)$/m.exec(result.stdout)?.[1]
        assert.ok(line, result.stdout + result.stderr)
        const output = JSON.parse(line)
        assert.ok(output.taskId)
        assert.equal(output.pid, result.pid)
        return output
      }
      const workspace = join(dir, 'workspace')
      const firstPath = join(workspace, first)
      const secondPath = join(workspace, second)
      const started = run()
      assert.equal(started.writtenPath, firstPath)
      assert.deepEqual(readdirSync(workspace), [first])
      const before = readFileSync(firstPath, 'utf8')
      const mtime = statSync(firstPath, { bigint: true }).mtimeNs
      assert.equal(before, first)
      const resumed = run(started.taskId)
      assert.equal(resumed.taskId, started.taskId)
      assert.notEqual(resumed.pid, started.pid)
      assert.equal(resumed.writtenPath, secondPath)
      assert.deepEqual(readdirSync(workspace).sort(), [first, second])
      assert.equal(readFileSync(firstPath, 'utf8'), before)
      assert.equal(statSync(firstPath, { bigint: true }).mtimeNs, mtime)
      assert.equal(readFileSync(secondPath, 'utf8'), second)
      t.diagnostic(`首次 PID ${started.pid}：${started.writtenPath}；恢复 PID ${resumed.pid}：${resumed.writtenPath}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
