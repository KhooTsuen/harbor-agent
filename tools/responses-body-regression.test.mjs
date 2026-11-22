import assert from 'node:assert/strict'
import { test } from 'node:test'
import responsesBody from '../electron/core/llm-responses-body.cjs'

const { isResponsesPath, buildResponsesBody } = responsesBody
const user = (content) => ({ role: 'user', content })
const build = (options = {}) => buildResponsesBody({ model: 'gpt-4.1', messages: [user('hello')], ...options })
const call = (id, name = 'lookup', args = '{}') => ({ type: 'function', id, function: { name, arguments: args } })
const assistant = (content, ...tool_calls) => ({ role: 'assistant', content, tool_calls })
const result = (id, content) => ({ role: 'tool', tool_call_id: id, content })
const tool = (name, extra = {}) => ({ type: 'function', function: { name, ...extra } })

test('only matches an unambiguous path ending in the Responses collection', () => {
  for (const value of ['/responses', '/v1/responses', '/proxy/v1/responses', '/models/v1.2-test/responses']) {
    assert.equal(isResponsesPath(value), true, value)
  }
  for (const value of [null, undefined, 1, 'responses', 'v1/responses', 'https://host/v1/responses',
    '//host/responses', '/v1//responses', '/v1/../responses', '/./responses', '/%2e/responses',
    '/v1/responses/', '/v1/responses/id', '/xresponses', '/v1/Responses', '/v1/chat/completions',
    '/responses?x=1', '/v1?x=/responses', '/responses#', '/v1#/responses', ' /responses',
    '/responses\n', '/v1\n/responses', '/v1\\bad/responses']) {
    assert.equal(isResponsesPath(value), false, String(value))
  }
})

test('converts roles and multimodal user content without mutating Chat messages', () => {
  const image = 'data:image/png;base64,AA=='
  const remote = 'https://example.invalid/photo.jpg'
  const messages = [
    { role: 'system', content: 'rules' },
    { role: 'developer', content: [{ type: 'text', text: 'context' }] },
    user([{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: image } },
      { type: 'image_url', image_url: { url: remote, detail: 'high' } }]),
    { role: 'assistant', content: 'done' },
  ]
  const before = structuredClone(messages)
  assert.deepEqual(build({ messages }), {
    model: 'gpt-4.1', store: false, stream: true,
    input: [
      { type: 'message', role: 'system', content: 'rules' },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'context' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look' },
        { type: 'input_image', image_url: image, detail: 'auto' },
        { type: 'input_image', image_url: remote, detail: 'high' }] },
      { type: 'message', role: 'assistant', content: 'done' },
    ],
  })
  assert.deepEqual(messages, before)
})

test('replays function calls by call_id even when outputs arrive in another order', () => {
  const messages = [assistant('checking', call('call_a', 'read', '{"x":1}'), call('replay_b')),
    result('replay_b', [{ type: 'text', text: 'B' }]), result('call_a', 'A'), user('next')]
  assert.deepEqual(build({ messages }).input, [
    { type: 'message', role: 'assistant', content: 'checking' },
    { type: 'function_call', call_id: 'call_a', name: 'read', arguments: '{"x":1}' },
    { type: 'function_call', call_id: 'replay_b', name: 'lookup', arguments: '{}' },
    { type: 'function_call_output', call_id: 'replay_b', output: [{ type: 'input_text', text: 'B' }] },
    { type: 'function_call_output', call_id: 'call_a', output: 'A' },
    { type: 'message', role: 'user', content: 'next' },
  ])
})

test('keeps pairs in partially trimmed batches and labels the remaining records as history', () => {
  const messages = [result('a', 'old output'), assistant(null, call('a'), call('b', 'read', '{"c":2}')),
    result('a', 'a output'), result('c', 'unpaired output'), user('next'), result('b', 'late output')]
  const input = build({ messages }).input
  assert.deepEqual(input.map((item) => item.type), [
    'message', 'function_call', 'function_call_output', 'message', 'message', 'message', 'message',
  ])
  assert.equal(input[1].call_id, 'a')
  assert.equal(input[2].output, 'a output')
  for (const [index, text] of [[0, 'old output'], [3, 'read'], [4, 'unpaired output'], [6, 'late output']]) {
    assert.equal(input[index].role, 'assistant')
    assert.match(input[index].content, /无法配对的历史工具/)
    assert.ok(input[index].content.includes(text))
  }
})

test('does not pair ambiguous duplicate IDs or reuse an earlier protocol call_id', () => {
  const messages = [assistant(null, call('x')), result('x', 'first'),
    assistant(null, call('x')), result('x', 'second'),
    assistant(null, call('y'), call('y')), result('y', 'ambiguous'),
    assistant(null, call('z')), result('z', 'one'), result('z', 'two')]
  const input = build({ messages }).input
  assert.deepEqual(input.filter((item) => item.call_id).map((item) => item.call_id), ['x', 'x'])
  assert.deepEqual(input.slice(2).map((item) => item.role), Array(8).fill('assistant'))
})

test('rejects unsupported or malformed Chat inputs with an indexed error', () => {
  const bad = [
    null, { role: 'function', content: 'legacy' }, { role: 'assistant', content: null },
    user([{ type: 'input_audio', input_audio: {} }]), user([{ type: 'text', text: 42 }]),
    user([{ type: 'image_url', image_url: { url: 'file:///secret' } }]),
    user([{ type: 'image_url', image_url: { url: 'https://example.invalid/a', detail: 'unknown' } }]),
    { role: 'system', content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/a' } }] },
    { ...user('x'), name: 'lost metadata' },
    { role: 'assistant', content: 'legacy', function_call: {} },
    assistant('', call('')), assistant('', call('call_a', 'lookup', {})),
    result('call_a', { arbitrary: 'object' }), result('', 'missing id'),
  ]
  for (const message of bad) assert.throws(() => build({ messages: [user('ok'), message] }), /Responses messages\[1\]/)
  assert.throws(() => build({ messages: 'raw prompt' }), /Responses messages:/)
  assert.throws(() => build({ messages: Array(1) }), /Responses messages\[0\]/)
})

test('flattens only local function definitions and keeps strict opt-in', () => {
  const parameters = { type: 'object', properties: { maybe: { type: 'string' } } }
  const tools = [tool('local', { description: 'desc', parameters }), tool('plugin', { parameters }),
    tool('explicit', { strict: true }), tool('opt_out', { strict: false })]
  const before = structuredClone(tools)
  assert.deepEqual(build({ tools, strictToolNames: ['plugin'] }).tools, [
    { type: 'function', name: 'local', description: 'desc', parameters, strict: false },
    { type: 'function', name: 'plugin', parameters, strict: true },
    { type: 'function', name: 'explicit', parameters: null, strict: true },
    { type: 'function', name: 'opt_out', parameters: null, strict: false },
  ])
  assert.deepEqual(tools, before)
  for (const bad of [{ type: 'mcp', server_url: 'https://example.invalid' }, { type: 'web_search' },
    { type: 'function', name: 'raw' }, tool('injected', { defer_loading: true }), { ...tool('x'), tools: [] }]) {
    assert.throws(() => build({ tools: [bad] }), /Responses tools\[0\]/)
  }
  assert.throws(() => build({ tools: [tool('x'), tool('x')] }), /Responses tools\[1\]/)
})

test('provider overrides are confined to validated knobs and cannot change the protocol', () => {
  const body = build({
    stream: false, maxTokens: 100, reasoningEffort: 'low', tools: [tool('lookup')], streamUsage: true,
    provider: { omitParams: ['model', 'input', 'tools', 'stream', 'store'], extraBody: {
      model: 'override', input: 'override', messages: ['override'], tools: [{ type: 'mcp' }],
      tool_choice: { type: 'mcp', server_label: 'remote' }, store: true, stream: false,
      background: true, conversation: 'conv_x', previous_response_id: 'resp_x', stream_options: {},
      reasoning: { effort: 'high', summary: 'detailed' }, max_output_tokens: 128,
      parallel_tool_calls: false, temperature: 0,
    } },
  })
  assert.deepEqual(body, {
    model: 'gpt-4.1', input: [{ type: 'message', role: 'user', content: 'hello' }], store: false, stream: true,
    tools: [{ type: 'function', name: 'lookup', parameters: null, strict: false }],
    reasoning: { effort: 'high' }, max_output_tokens: 128, parallel_tool_calls: false, temperature: 0,
  })
})

test('omits unsupported options and Chat sampling defaults for known reasoning models', () => {
  const baseline = build({ model: 'openai/gpt-5.2', maxTokens: 0 })
  assert.deepEqual(build({ model: 'openai/gpt-5.2', maxTokens: 0, reasoningEffort: 'unknown',
    temperature: 0.7, topP: 1, provider: { extraBody: { temperature: 3, top_p: -1, reasoning: { effort: {} },
      max_output_tokens: 1.5, parallel_tool_calls: true } } }), baseline)
  assert.equal(build({ maxTokens: 42 }).max_output_tokens, 42)
  assert.deepEqual(build({ reasoningEffort: 'xhigh' }).reasoning, { effort: 'xhigh' })
  assert.deepEqual(build({ reasoningEffort: 'max' }).reasoning, { effort: 'max' })
  assert.equal(build({ temperature: 0.7, topP: 0.8 }).top_p, 0.8)
  assert.deepEqual(build({ reasoningEffort: 'low', maxTokens: 40, temperature: 0.4,
    provider: { omitParams: ['reasoning_effort', 'max_tokens', 'temperature'], extraBody: {
      reasoning: { effort: 'high' }, max_output_tokens: 120, temperature: 1,
    } } }), build())
})
