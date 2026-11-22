import assert from 'node:assert/strict'
import { test } from 'node:test'
import anthropicBody from '../electron/core/llm-anthropic-body.cjs'

const { isAnthropicPath, buildAnthropicBody } = anthropicBody
const user = (content) => ({ role: 'user', content })
const assistant = (content, ...tool_calls) => ({ role: 'assistant', content, tool_calls })
const call = (id, args = '{}', name = 'lookup') => ({ id, type: 'function', function: { name, arguments: args } })
const result = (tool_call_id, content) => ({ role: 'tool', tool_call_id, content })
const image = (url) => ({ type: 'image_url', image_url: { url, detail: 'high' } })
const text = (text) => ({ type: 'text', text })
const build = (options = {}) => buildAnthropicBody({ model: 'claude-sonnet-5', messages: [user('hello')], ...options })

test('requires a path explicitly ending in /messages', () => {
  for (const path of ['/messages', '/v1/messages', '/proxy.v1/claude_2/messages']) {
    assert.equal(isAnthropicPath(path), true, path)
  }
  for (const path of [undefined, null, 1, 'v1/messages', 'https://host/v1/messages', '//host/v1/messages',
    '/messages?x=1', '/v1?x=/messages', '/messages#x', '/v1#/messages', '/messages/', '/messages/count_tokens',
    '/v1/../messages', '/v1//messages', '/v1/%2e/messages', '/v1\\x/messages', '/v1\n/messages', '/v1/Messages', '/v1/xmessages']) {
    assert.equal(isAnthropicPath(path), false, String(path))
  }
})

test('puts instructions at the top level and merges adjacent text and image turns', () => {
  const mediaTypes = ['png', 'jpeg', 'gif', 'webp']
  const urls = ['https://example.invalid/photo?q=1', 'http://example.invalid/photo']
  const messages = [
    { role: 'system', content: 'rules' }, user('look'),
    { role: 'developer', content: [text('context')] },
    user([...mediaTypes.map((type) => image(`data:image/${type};base64,AA==`)), ...urls.map(image)]),
    assistant('one'), assistant([text('two')]), user('continue'),
  ]
  const before = structuredClone(messages)
  assert.deepEqual(build({ messages }), {
    model: 'claude-sonnet-5', max_tokens: 4096, stream: true,
    system: [text('rules'), text('context')],
    messages: [
      user([text('look'), ...mediaTypes.map((type) => ({ type: 'image', source: { type: 'base64', media_type: `image/${type}`, data: 'AA==' } })),
        ...urls.map((url) => ({ type: 'image', source: { type: 'url', url } }))]),
      { role: 'assistant', content: [text('one'), text('two')] }, user([text('continue')]),
    ],
  })
  assert.deepEqual(messages, before)
})

test('rejects unsupported images and malformed content at the originating index', () => {
  for (const url of ['file:///photo.png', 'ftp://host/photo.png', 'https:///broken', 'https://', 'https://host/a b',
    'data:image/svg+xml;base64,AA==', 'data:image/png;base64,not-base64', 'data:image/png;base64,AA==\n']) {
    assert.throws(() => build({ messages: [user([image(url)])] }), /Anthropic messages\[0\]\.content\[0\]/)
  }
  assert.throws(() => build({ messages: [{ role: 'system', content: [image('https://example.invalid/photo')] }] }), /content\[0\]/)
  assert.throws(() => build({ messages: [user(''), user([text(' ')])] }), /至少一条非空对话消息/)
})

test('merges parallel call batches and moves matched results before merged user text and images', () => {
  const url = 'https://example.invalid/photo'
  const messages = [user('start'), assistant('checking'), assistant(null, call('call_a', '{"x":1}'), call('call_b')),
    result('call_b', [text('B')]), user([text('next'), image(url)]), result('call_a', 'A'), user('continue')]
  const before = structuredClone(messages)
  assert.deepEqual(build({ messages }).messages, [
    user([text('start')]),
    { role: 'assistant', content: [text('checking'), { type: 'tool_use', id: 'call_a', name: 'lookup', input: { x: 1 } },
      { type: 'tool_use', id: 'call_b', name: 'lookup', input: {} }] },
    user([{ type: 'tool_result', tool_use_id: 'call_b', content: [text('B')] },
      { type: 'tool_result', tool_use_id: 'call_a', content: 'A' }, text('next'),
      { type: 'image', source: { type: 'url', url } }, text('continue')]),
  ])
  assert.deepEqual(messages, before)
})

test('keeps valid pairs in partial batches and labels orphaned, malformed and duplicate records', () => {
  const messages = [result('a', 'orphan'), assistant(null, call('a'), call('missed'), call('bad', '[]'), call('bad id')),
    result('a', 'paired'), result('bad', 'bad input'), result('bad id', 'unsupported id'),
    assistant('next', call('a'), call('two'), call('dup'), call('dup')),
    result('a', 'reused'), result('two', 'one'), result('two', 'two'), result('dup', 'ambiguous'),
    assistant('new assistant turn'), result('missed', 'late'), user('continue')]
  const converted = build({ messages }).messages
  const blocks = converted.flatMap((turn) => turn.content)
  assert.deepEqual(blocks.filter((block) => block.type === 'tool_use').map((block) => block.id), ['a'])
  assert.deepEqual(blocks.filter((block) => block.type === 'tool_result'), [
    { type: 'tool_result', tool_use_id: 'a', content: 'paired' },
  ])
  assert.equal(converted[2].content[0].type, 'tool_result')
  assert.equal(blocks.filter((block) => block.text?.startsWith('[无法配对的历史工具调用')).length, 7)
  const historicalOutputs = blocks.filter((block) => block.text?.startsWith('[无法配对的历史工具输出'))
  assert.equal(historicalOutputs.length, 8)
  for (const value of ['orphan', 'bad input', 'unsupported id', 'reused', 'one', 'two', 'ambiguous', 'late']) {
    assert.ok(historicalOutputs.some((block) => block.text.includes(`"content":"${value}"`)), value)
  }
})

test('converts local function definitions and keeps native body fields on an allowlist', () => {
  const parameters = { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }
  const tools = [{ type: 'function', function: { name: 'lookup', description: 'Search the local index', parameters, strict: true } },
    { type: 'function', function: { name: 'no_args' } }]
  const before = structuredClone(tools)
  assert.deepEqual(build({ maxTokens: 16, stream: false, temperature: 0.5, topP: 0.8, reasoningEffort: 'high', tools,
    provider: { omitParams: ['max_tokens'], extraBody: { max_tokens: 1, temperature: 0, top_p: 1, top_k: 1,
      stream: false, thinking: { type: 'adaptive' }, tools: [{ type: 'web_search' }], tool_choice: 'any', model: 'override' } } }), {
    model: 'claude-sonnet-5', max_tokens: 16, stream: true, messages: [user([text('hello')])],
    thinking: { type: 'adaptive', display: 'omitted' },
    tools: [{ name: 'lookup', description: 'Search the local index', input_schema: parameters },
      { name: 'no_args', input_schema: { type: 'object' } }],
  })
  assert.deepEqual(tools, before)
  for (const invalid of [{ type: 'web_search_20250305', name: 'web_search' }, { type: 'mcp', name: 'remote' },
    { type: 'function', function: { name: 'bad/name' } }, { type: 'function', function: { name: 'bad_schema', parameters: true } }]) {
    assert.throws(() => build({ tools: [invalid] }), /Anthropic tools\[0\]/)
  }
  assert.throws(() => build({ tools: [tools[0], tools[0]] }), /Anthropic tools\[1\]/)
})

test('always emits a positive token limit and preserves explicit small probe limits', () => {
  for (const maxTokens of [undefined, null, 0, -1, 1.5, '8', Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(build({ maxTokens }).max_tokens, 4096)
  }
  assert.equal(build({ maxTokens: 4 }).max_tokens, 4)
})
