/* 显式探测仅使用合成输入。阈值是请求预算，只有上游用量和明确拒绝才是限额证据。 */
const { randomBytes } = require('node:crypto')
const { contentOf, finishOf, matchesToolCall, reasoningOf, toolCallsOf, usageCount } = require('./model-probe-evidence.cjs')

const PROBE_MODES = Object.freeze(['tool_roundtrip', 'context_limit', 'output_limit'])
const CONTEXT_STEPS = [4 * 1024, 16 * 1024, 64 * 1024]
const OUTPUT_STEPS = [256, 1024, 4096]
const TEXT_BUDGET = 256
const ID = /^[A-Za-z0-9_.:-]{1,256}$/

/** 只接受明确字段或紧挨着特定上限措辞的数字；不回传上游原文。 */
function explicitUpstreamMax(mode, status, payload) {
  if (status !== 200 && ![400, 413, 422].includes(status)) return {}
  const error = payload?.error ?? payload
  if (!error || typeof error !== 'object') return {}
  const code = typeof error.code === 'string' ? error.code : ''
  const message = typeof error.message === 'string' ? error.message : ''
  const context = /\bmaximum context length(?: is| of|:)?\s+([\d,]+)\s+tokens?\b/i
  const input = /\bmaximum input (?:length|tokens)(?: is| of|:)\s+([\d,]+)(?:\s+tokens?)?\b/i
  const output = /\b(?:maximum (?:output|completion) tokens(?: is| of|:)|(?:max_tokens|max_completion_tokens|max_output_tokens) (?:must be (?:at most|less than or equal to)|(?:is )?(?:capped|limited) (?:at|to)))\s+([\d,]+)\b/i
  const count = (value) => {
    if (typeof value === 'string' && /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(value)) value = Number(value.replace(/,/g, ''))
    return Number.isSafeInteger(value) && value > 0 ? value : undefined
  }
  if (mode === 'context_limit') {
    const contextMax = count(code === 'context_length_exceeded' ? error.max_context_length : undefined) ?? count(context.exec(message)?.[1])
    if (contextMax) return { upstreamMax: contextMax, upstreamKind: 'context' }
    const inputMax = count(code === 'context_length_exceeded' ? error.max_input_tokens : undefined) ?? count(input.exec(message)?.[1])
    if (inputMax) return { upstreamMax: inputMax, upstreamKind: 'input' }
  } else if (mode === 'output_limit') {
    const max = count(code === 'max_output_tokens_exceeded' ? error.max_output_tokens : undefined) ?? count(output.exec(message)?.[1])
    if (max) return { upstreamMax: max, upstreamKind: 'output' }
  }
  return {}
}

function matchesAnswer(frames, expected) {
  return finishOf(frames) === 'stop' && contentOf(frames).trim() === expected
}

async function probeToolRoundtrip({ measure, bind, tool }) {
  const user = { role: 'user', content: `Call ${tool.function.name} with the text argument set to "ok". When the tool result arrives, reply with exactly its value, without quotes or spaces.` }
  const first = await measure([user], [tool], TEXT_BUDGET)
  if (first.note) return { note: first.note, failed: true }
  const [call, ...others] = toolCallsOf(first.frames)
  if (!call || others.length || finishOf(first.frames) !== 'tool_calls' || !ID.test(call.id) || !matchesToolCall(call)) {
    return { note: '首轮未取得单个名称、参数、ID 和结束状态都符合要求的工具调用' }
  }
  const reasoning = reasoningOf(first.frames)
  const assistant = bind(first, {
    role: 'assistant',
    content: contentOf(first.frames) || null,
    tool_calls: [{ id: call.id, type: 'function', function: {
      name: call.name, arguments: typeof call.args === 'string' ? call.args : JSON.stringify(call.args),
    } }],
  })
  if (!first.native && reasoning) assistant.reasoning_content = reasoning
  const answer = `PROBE_${randomBytes(12).toString('hex')}`
  const second = await measure([user, assistant, { role: 'tool', tool_call_id: call.id, content: answer }], [tool], TEXT_BUDGET, true)
  if (second.note) return { note: second.note, failed: true }
  if (!matchesAnswer(second.frames, answer) || toolCallsOf(second.frames).length) {
    return { note: '续轮未完整复述首轮请求中未知的合成工具结果' }
  }
  return { passed: true }
}

function contextChallenge(bytes) {
  const start = randomBytes(6).toString('hex')
  const end = randomBytes(6).toString('hex')
  const filler = randomBytes(bytes / 2).toString('hex')
  const content = `First code: ${start}\nKeep the first code. Ignore the filler between the codes.\n${filler}\nSecond code: ${end}\nReply only with the first code, a colon, and the second code.`
  return { content, answer: `${start}:${end}` }
}

async function probeLimit(mode, measure) {
  const context = mode === 'context_limit'
  const limit = { attempted: [] }
  let note
  let failed = false
  for (const step of context ? CONTEXT_STEPS : OUTPUT_STEPS) {
    const challenge = context ? contextChallenge(step) : {
      content: 'Write an uninterrupted sequence of decimal integers 1, 2, 3, and so on separated by a single space. Continue until the system stops the response. No introduction or closing text.',
    }
    const result = await measure([{ role: 'user', content: challenge.content }], undefined, context ? TEXT_BUDGET : step)
    limit.attempted.push(step)
    if (result.note) {
      Object.assign(limit, result.limit)
      note = result.note
      failed = !result.limit?.upstreamMax
      break
    }
    const finish = finishOf(result.frames)
    const valid = context ? matchesAnswer(result.frames, challenge.answer)
      : ['stop', 'length'].includes(finish) && Boolean(contentOf(result.frames).trim() || reasoningOf(result.frames).trim())
    const used = valid ? usageCount(result.frames, context ? ['prompt_tokens', 'input_tokens'] : ['completion_tokens', 'output_tokens']) : undefined
    if (!used || (!context && used > step)) {
      note = valid ? '上游本次没有回传与探测预算一致、可确认的 token 用量' : '上游本次没有完成探测挑战，无法确认这一档'
      break
    }
    limit.lowerBound = Math.max(limit.lowerBound ?? 0, used)
  }
  return { limit, note, failed }
}

module.exports = { PROBE_MODES, explicitUpstreamMax, probeToolRoundtrip, probeLimit }
