import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const require = createRequire(import.meta.url)
const { buildChatBody } = require('../electron/core/llm-body.cjs')

function load(relative, deps) {
  const module = { exports: {} }
  runInNewContext(readFileSync(new URL(relative, import.meta.url), 'utf8'), {
    module,
    AbortSignal,
    require(id) {
      assert.ok(Object.hasOwn(deps, id), `Unexpected dependency: ${id}`)
      return deps[id]
    },
  })
  return module.exports
}

test('provider:ping passes sanitized probe stream mode and shared provider/body parameters', async () => {
  const requests = []
  const target = {
    id: 'fixture',
    baseUrl: 'https://probe.invalid/v1',
    chatPath: 'chat/completions',
    models: ['openai/o3-mini'],
    omitParams: ['max_completion_tokens'],
    extraBody: { reasoning_effort: 'low', stream: true, stream_options: { include_usage: true } },
  }
  const { ping } = load('../electron/core/llm-probe.cjs', {
    './llm-body.cjs': require('../electron/core/llm-body.cjs'),
    './image-task.cjs': {},
    './redact.cjs': {},
    './model-list-metadata.cjs': require('../electron/core/model-list-metadata.cjs'),
    './llm-native-protocol.cjs': require('../electron/core/llm-native-protocol.cjs'),
    './llm-native-catalog.cjs': require('../electron/core/llm-native-catalog.cjs'),
    './http.cjs': {
      fetch(url, options) {
        requests.push({ url, body: JSON.parse(options.body) })
        return Promise.resolve({ ok: true, json: async () => ({ model: target.models[0] }) })
      },
    },
  })
  const handlers = new Map()
  const { register } = load('../electron/handlers/provider.cjs', {
    '../core/config.cjs': {
      get: () => ({ providers: [target] }),
      hasKey: () => true,
      providerKey: () => 'fixture',
    },
    '../core/llm.cjs': { ping },
    '../core/log.cjs': {},
    'node:crypto': require('node:crypto'),
    '../core/provider-kinds.cjs': require('../electron/core/provider-kinds.cjs'),
    '../core/redact.cjs': require('../electron/core/redact.cjs'),
    '../core/model-list-metadata.cjs': require('../electron/core/model-list-metadata.cjs'),
  })
  register({ ipcMain: { handle: (name, handler) => handlers.set(name, handler) } })
  const connect = handlers.get('provider:ping')
  assert.equal((await connect(null, target.id)).ok, true)
  const expected = buildChatBody({
    model: target.models[0],
    messages: [{ role: 'user', content: 'ping' }],
    maxTokens: 4,
    stream: false,
    provider: target,
  })
  delete expected.stream_options
  assert.deepEqual(requests[0], {
    url: 'https://probe.invalid/v1/chat/completions',
    body: { ...expected, stream: false },
  })
  assert.equal('max_tokens' in requests[0].body, false)
  assert.equal('max_completion_tokens' in requests[0].body, false)
  target.omitParams = []
  await connect(null, target.id)
  assert.equal(requests[1].body.max_completion_tokens, 4)
})
