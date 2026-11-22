const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto')
process.env.HARBOR_UNIT_TEST = '1'
const core = (name) => require(`../electron/core/${name}.cjs`)
const { createTaskReplay } = core('loop-native-replay')
const { replayStore, replayOwner } = core('task-native-replay-store')
const { bindNativeMessage } = core('llm-native-replay')
const owner = { taskId: 'replay-test', sessionId: 'replay-session' }
const key = Buffer.alloc(32, 3) // Isolated authentication/encryption fixture, no system credentials.
const backend = () => ({
  isEncryptionAvailable: () => true,
  encryptString(text) {
    const nonce = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, nonce)
    const data = Buffer.concat([cipher.update(text), cipher.final()])
    return Buffer.concat([nonce, cipher.getAuthTag(), data])
  },
  decryptString(sealed) {
    const cipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12))
    cipher.setAuthTag(sealed.subarray(12, 28))
    return Buffer.concat([cipher.update(sealed.subarray(28)), cipher.final()]).toString()
  },
})
const signature = 'fixture-native-signature-value'
const user = (content) => ({ role: 'user', content })
const opts = (chatPath) => ({ baseUrl: 'https://fixture.invalid/v1', chatPath, model: 'fixture-model', apiKey: 'fixture-credential',
  provider: { id: 'fixture', credentialRef: 'fixture-ref', extraBody: { thinking: { type: 'adaptive' } } } })
const call = (id) => ({ id, name: 'read_file', arguments: '{}' })
const result = { content: '', toolCalls: [call('call-a'), call('call-b')] }
const responses = {
  options: opts('/responses'),
  remember: (response, options) => core('llm-responses-replay').rememberResponse(response, options, [
    { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: signature },
    ...response.toolCalls.map(({ id, name, arguments: args }, i) => ({ type: 'function_call', id: `fc_${i}`, call_id: id, name, arguments: args })),
  ]),
  build: core('llm-responses-body').buildResponsesBody,
}
const claude = {
  options: opts('/messages'),
  remember(response, options) {
    const replay = core('llm-anthropic-replay')
    const thinking = core('llm-anthropic-body').anthropicThinkingOf(options)
    replay.rememberAnthropicTurn(response, replay.anthropicReplayScope(options, thinking), [
      { type: 'thinking', thinking: 'private Claude fixture', signature },
      { type: 'redacted_thinking', data: 'redacted Claude fixture' },
      ...response.toolCalls.map(({ id, name }) => ({ type: 'tool_use', id, name, input: {} })),
    ])
  },
  build: core('llm-anthropic-body').buildAnthropicBody,
}
const gemini = {
  options: opts('/models/{model}:streamGenerateContent'),
  remember: (response, options) => core('llm-gemini-replay').rememberGeminiTurn(response, options,
    response.toolCalls.map(({ id, name }, i) => ({ functionCall: { id, name, args: {} }, ...(i === 0 ? { thoughtSignature: signature } : {}) }))),
  build: core('llm-gemini-body').buildGeminiBody,
}
const protocols = { responses, claude, gemini }

function history() {
  return [user('start the task'), { role: 'assistant', content: 'ordinary history' }, user('resume the task')]
}

function capture(protocol, store, { partial = false, aborted = false } = {}) {
  const turn = structuredClone(result)
  protocol.remember(turn, protocol.options)
  const assistant = bindNativeMessage(turn, {
    role: 'assistant', content: turn.content,
    tool_calls: turn.toolCalls.map(({ id, name, arguments: args }) => ({ id, type: 'function', function: { name, arguments: args } })),
  })
  const messages = [user('start the task')]
  const runtime = createTaskReplay(owner, messages, store)
  messages.push(assistant, { role: 'tool', tool_call_id: 'call-a', content: 'output-a' })
  if (!partial) messages.push({ role: 'tool', tool_call_id: 'call-b', content: 'output-b' })
  runtime.commit(messages, 1, aborted)
  assert.equal(JSON.stringify(messages).includes(signature), false)
}

function coldRead(name, directory) {
  const protocol = protocols[name]
  const messages = history()
  const runtime = createTaskReplay({ ...owner, resumed: true }, messages, replayStore(directory, backend))
  const input = runtime.apply(messages, protocol.options)
  const packed = JSON.stringify(protocol.build({ ...protocol.options, messages: input }))
  assert.ok(packed.includes(signature))
  assert.ok(packed.indexOf('start the task') < packed.indexOf(signature))
  assert.ok(packed.indexOf(signature) < packed.indexOf('output-a'))
  assert.ok(packed.indexOf('output-a') < packed.indexOf('output-b'))
  assert.ok(packed.indexOf('output-b') < packed.indexOf('resume the task'))
  assert.equal(JSON.stringify(input).includes(signature), false)
  for (const route of [
    { ...protocol.options, apiKey: 'other-key' }, { ...protocol.options, model: 'other-model' },
    { ...protocol.options, baseUrl: 'https://other.invalid/v1' },
    { ...protocol.options, provider: { ...protocol.options.provider, credentialRef: 'other-ref' } },
  ]) assert.equal(runtime.apply(messages, route), messages)
}

function temp(t) {
  const root = core('paths').DIRS.data
  fs.mkdirSync(root, { recursive: true })
  const directory = fs.mkdtempSync(path.join(root, 'replay-test-'))
  t.after(() => fs.rmSync(directory, { recursive: true }))
  return directory
}

if (process.versions.electron) {
  const { app, safeStorage } = require('electron')
  const [action, directory] = process.argv.slice(-2)
  assert.ok(['capture', 'restore'].includes(action), JSON.stringify(process.argv))
  const profile = path.join(directory, 'profile')
  fs.mkdirSync(profile, { recursive: true })
  app.setPath('userData', profile)
  app.whenReady().then(() => {
    const store = replayStore(path.join(directory, 'checkpoints'))
    if (action === 'capture') capture(claude, store)
    else {
      const [encrypted] = fs.readdirSync(path.join(directory, 'checkpoints'))
      assert.ok(safeStorage.decryptString(fs.readFileSync(path.join(directory, 'checkpoints', encrypted))).length)
      assert.ok(store.read(replayOwner(owner)))
      const messages = history()
      const runtime = createTaskReplay({ ...owner, resumed: true }, messages, store)
      const body = claude.build({ ...claude.options, messages: runtime.apply(messages, claude.options) })
      assert.ok(JSON.stringify(body).includes(signature))
    }
    assert.ok(store.read(replayOwner(owner)))
    app.quit()
  }).catch((error) => { console.error(error); app.exit(1) })
} else if (process.argv[2] === '--cold') {
  coldRead(process.argv[3], process.argv[4])
} else {
  for (const [name, protocol] of Object.entries(protocols)) {
    test(`${name} replays a complete signed parallel batch in a cold process`, (t) => {
      const directory = temp(t)
      capture(protocol, replayStore(directory, backend))
      const files = fs.readdirSync(directory)
      assert.equal(files.length, 1)
      const ciphertext = fs.readFileSync(path.join(directory, files[0]))
      for (const secret of [signature, 'private Claude fixture', 'fixture-credential', 'output-a']) {
        assert.equal(ciphertext.includes(secret), false)
      }
      const child = spawnSync(process.execPath, [__filename, '--cold', name, directory], { encoding: 'utf8' })
      assert.equal(child.status, 0, child.stderr || child.error?.message)
    })
  }

  test('task/session isolation, legacy histories, corrupt data and rejected replay use ordinary history', (t) => {
    const directory = temp(t)
    const store = replayStore(directory, backend)
    capture(responses, store)
    const messages = history()
    const assertMiss = (options, targetStore = store, input = messages) => {
      assert.equal(createTaskReplay(options, input, targetStore).apply(input, responses.options), input)
    }
    assertMiss({ ...owner, resumed: true, sessionId: 'other-session' })
    assertMiss({ ...owner, resumed: true, taskId: 'other-task' })
    assertMiss(owner)
    assertMiss({ ...owner, resumed: true }, store, [user('old context'), user('resume the task')])
    assertMiss({ ...owner, resumed: true }, replayStore(directory, () => undefined))
    const runtime = createTaskReplay({ ...owner, resumed: true }, messages, store)
    runtime.rejected()
    assert.equal(runtime.apply(messages, responses.options), messages)
    assertMiss({ ...owner, resumed: true })
    capture(responses, store)
    const [file] = fs.readdirSync(directory)
    fs.writeFileSync(path.join(directory, file), 'damaged storage')
    assertMiss({ ...owner, resumed: true })
  })

  test('model rejects signed history once and the same route retries with ordinary history', async (t) => {
    const directory = temp(t)
    const store = replayStore(directory, backend)
    capture(responses, store)
    const messages = history()
    const nativeReplay = createTaskReplay({ ...owner, resumed: true }, messages, store)
    const provider = { ...responses.options.provider, baseUrl: responses.options.baseUrl, chatPath: '/responses' }
    const calls = []
    t.mock.method(core('config'), 'providerKey', () => responses.options.apiKey)
    t.mock.method(core('llm'), 'chatStream', async (options) => {
      calls.push(responses.build(options))
      if (calls.length === 1) throw Object.assign(new Error('Responses 请求失败（HTTP 400）'), { status: 400 })
      return { content: 'ok', reasoning: '', toolCalls: [], finishReason: 'stop', sawDone: true }
    })
    const answer = await core('loop-model').callModel({
      messages, nativeReplay, provider, model: responses.options.model,
      config: { fallback: { enabled: false, attempts: 0 } },
    })
    assert.equal(answer.content, 'ok')
    assert.equal(calls.length, 2)
    assert.equal(JSON.stringify(calls[0]).includes(signature), true)
    assert.equal(JSON.stringify(calls[1]).includes(signature), false)
    assert.equal(store.read(replayOwner(owner)), null)
  })

  test('missing and interrupted tool results never create a durable batch', (t) => {
    const directory = temp(t)
    const store = replayStore(directory, backend)
    capture(gemini, store, { partial: true })
    capture(gemini, store, { aborted: true })
    assert.equal(store.read(replayOwner(owner)), undefined)
    const weakStore = replayStore(directory, () => ({ ...backend(), getSelectedStorageBackend: () => 'basic_text' }))
    capture(claude, weakStore)
    assert.deepEqual(fs.readdirSync(directory), [])
  })
}
