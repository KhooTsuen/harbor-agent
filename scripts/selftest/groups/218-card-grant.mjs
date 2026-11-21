import { check, group } from '../harness.mjs'
import { join, require, ROOT, SANDBOX, mkdirSync, existsSync, readFileSync } from '../env.mjs'

const askUser = require(join(ROOT, 'electron/core/tools/ask_user.cjs'))
const tools = require(join(ROOT, 'electron/core/tools/index.cjs'))
const { buildToolContext } = require(join(ROOT, 'electron/core/loop-tool-context.cjs'))

export async function run() {
  group('普通澄清与一次性写入审批分离')
  const workdir = join(SANDBOX, 'write-exception')
  mkdirSync(workdir, { recursive: true })
  const context = (confirm, overrides = {}) => buildToolContext({
    options: { sessionId: 'write-exception-selftest', interactiveHumanTurn: true },
    config: { tools: { permission: 'ask' } },
    mode: 'pair', workdir, threadSettings: {}, userText: '这轮只分析，不修改。',
    confirm, emit() {}, ...overrides,
  })
  const write = (file, ctx) => tools.execute('write_file', { path: file, content: 'approved fixture' }, ctx)
  const flags = []
  await askUser.run({ questions: [{
    question: '采用哪种格式？',
    options: [{ label: '方案 A', effect: '1 个文件', intent: 'grant-write' }],
  }] }, {
    sessionId: 'write-exception-selftest', emit() {},
    clarify: async ({ questions }) => {
      flags.push(...questions[0].options.map((option) => option.intent))
      return { answers: [{ question: questions[0].question, choice: '方案 A' }] }
    },
  })
  check('普通澄清剥离旧权限字段', flags.length === 1 && flags[0] === undefined)
  await write('unapproved.txt', context(undefined))
  check('普通澄清后没有操作批准仍不可写', !existsSync(join(workdir, 'unapproved.txt')))

  const cards = []
  const interactive = context(async (request) => (cards.push(request), cards.length === 1))
  await write('once.txt', interactive)
  await write('later.txt', interactive)
  check('独立审批显示目标、范围及逐次批准', cards.length === 2 && cards.every((card) =>
    card.kind === 'write-exception' && card.scope === 'once' && card.alwaysAsk === true) &&
    cards[0].args.path === join(workdir, 'once.txt'))
  check('批准只执行对应的一次写入', readFileSync(join(workdir, 'once.txt'), 'utf8') === 'approved fixture' &&
    !existsSync(join(workdir, 'later.txt')))
  check('同一上下文仍保持禁写', interactive.allowWrite === false)

  let unexpected = 0
  const confirm = async () => (++unexpected, true)
  for (const [i, override] of [
    { mode: 'plan' },
    { threadSettings: { allowWrite: false } },
    { threadSettings: { allowTools: false } },
    { config: { tools: { permission: 'readonly' } } },
    { options: { interactiveHumanTurn: false } },
    { options: { interactiveHumanTurn: true, collabSubStep: true } },
    { signal: AbortSignal.abort() },
  ].entries()) await write(`blocked-${i}.txt`, context(confirm, override))
  check('硬限制不弹出例外审批', unexpected === 0)
  await write('timed-out.txt', { ...context(() => new Promise(() => {})), confirmTimeoutMs: 5 })
  check('审批超时不会写入', !existsSync(join(workdir, 'timed-out.txt')))
  const abort = new AbortController()
  await write('stopped.txt', context(async () => (abort.abort(), true), { signal: abort.signal }))
  check('等待批准期间停止之后不能写入', !existsSync(join(workdir, 'stopped.txt')))
}
