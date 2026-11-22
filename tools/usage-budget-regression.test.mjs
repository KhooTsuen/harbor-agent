import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const core = (file) => new URL(`../electron/core/${file}`, import.meta.url)

function load(file, dependencies, globals = {}) {
  const module = { exports: {} }
  const source = readFileSync(core(file), 'utf8')
  runInNewContext(source, {
    module,
    exports: module.exports,
    require(id) {
      assert.ok(Object.hasOwn(dependencies, id), `Unexpected dependency: ${id}`)
      return dependencies[id]
    },
    ...globals,
  }, { filename: file })
  return module.exports
}

function budgetFixture() {
  const files = new Map()
  const fs = {
    mkdirSync() {},
    readFileSync(key) { if (!files.has(key)) throw new Error('Missing fixture'); return files.get(key) },
    writeFileSync(key, value) { files.set(key, value) },
    appendFileSync(key, value) { files.set(key, (files.get(key) ?? '') + value) },
  }
  const settings = { enabled: true, dailyTokens: 100, monthlyTokens: 0, onExceed: 'block' }
  const log = { info() {}, warn() {}, shortId: () => 'fixture' }
  const paths = { DIRS: { data: 'fixture', logs: 'fixture' } }
  const budget = { reasoningOf: () => null }
  const coreConfig = { get: () => ({ limits: settings }), providerKey: () => '' }
  const stats = () => load('stats.cjs', {
    'node:fs': fs, 'node:path': path, './paths.cjs': paths, './log.cjs': log, './budget.cjs': budget,
  })
  const limits = () => load('limits.cjs', {
    './stats.cjs': stats(), './log.cjs': log, './config.cjs': coreConfig,
  })
  const metrics = load('token-metrics.cjs', {
    'node:fs': fs, 'node:path': path, './paths.cjs': paths, './budget.cjs': budget, './log.cjs': log,
    './stats.cjs': stats(), './provider-kinds.cjs': { isCodexCli: (p) => p?.kind === 'codex-cli' },
    './data-retention.cjs': { rotateFile() {} },
  })
  return { files, settings, stats, limits, metrics, log, coreConfig }
}

test('budget counts auxiliary and failed partial usage once, survives restart and ledger rotation', () => {
  const f = budgetFixture()
  f.stats().record({ total_tokens: 30 }, 'chat')
  f.metrics.logAttempt({ purpose: 'chat', usage: { total_tokens: 30 }, usageCountedByCaller: true })
  f.metrics.autoLog({ purpose: 'scene' }, { usage: { total_tokens: 60 } })
  f.metrics.logAttempt({ purpose: 'compact', outcome: 'failed', usage: { prompt_tokens: 5, completion_tokens: 5 } })
  f.metrics.logAttempt({ purpose: 'summary', usage: { total_tokens: null } })
  const ledger = f.files.get(f.metrics.file()).trim().split('\n').map(JSON.parse)
  assert.equal(ledger.at(-1).known, false)
  assert.equal(ledger.at(-1).total, null)
  assert.equal(f.stats().summary().total.calls, 3)
  f.files.set(`${f.metrics.file()}.1`, f.files.get(f.metrics.file()))
  f.files.delete(f.metrics.file())
  const restarted = f.limits()
  assert.equal(restarted.usage().today, 100)
  assert.equal(restarted.guard().blocked, true)
  f.settings.dailyTokens = 0
  f.settings.monthlyTokens = 100
  assert.equal(restarted.guard().info.level, 'month')
})

test('HTTP usage on stream failure counts, then HTTP and CLI block without spending or logging attempts', async () => {
  const f = budgetFixture()
  const limits = f.limits()
  let openedHttp = 0
  let openedCli = 0
  let reads = 0
  const http = load('llm.cjs', {
    './http.cjs': { async fetchStream() {
      openedHttp += 1
      return new Response(new ReadableStream({
        pull(controller) {
          reads += 1
          if (reads > 1) controller.error(new Error('Synthetic disconnect'))
          else controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ usage: { total_tokens: 100 } })}\n`))
        },
      }, { highWaterMark: 0 }))
    } },
    './log.cjs': f.log, './abort.cjs': { onAbort: () => () => {} }, './plugins.cjs': {}, './llm-probe.cjs': {},
    './llm-idle.cjs': { createIdleGuard: () => ({ arm() {}, stop() {}, timedOut: () => false, onFire() {}, race: (value) => value }) },
    './llm-body.cjs': { buildUrl: () => 'fixture', buildChatBody: () => ({}) },
    './llm-native-protocol.cjs': { nativeStreamFor: () => null },
    './limits.cjs': limits, './token-metrics.cjs': f.metrics,
  }, { TextDecoder })
  const cli = load('codex-cli.cjs', {
    './codex-msg.cjs': { buildPrompt: () => '' }, './codex-jsonl.cjs': load('codex-jsonl.cjs', {}),
    './codex-run.cjs': { resolveLauncher: () => '', async runCodex() { openedCli += 1; throw new Error('Synthetic CLI') } },
    './codex-mcp-lifecycle.cjs': {}, './limits.cjs': limits, './token-metrics.cjs': f.metrics,
  }, { process })
  await assert.rejects(http.chatStream({ purpose: 'scene' }), /Synthetic disconnect/)
  assert.equal(limits.usage().today, 100)
  const ledger = f.files.get(f.metrics.file())
  assert.equal(JSON.parse(ledger).outcome, 'failed')
  await assert.rejects(http.chatStream({}), { code: limits.LIMIT_CODE })
  await assert.rejects(cli.chatStream({ disableHarborMcp: true }), { code: limits.LIMIT_CODE })
  assert.equal(openedHttp, 1)
  assert.equal(openedCli, 0)
  assert.equal(f.files.get(f.metrics.file()), ledger)
})

test('a retry stops at the updated budget without failover or a fictitious ledger row', async () => {
  const f = budgetFixture()
  const limits = f.limits()
  const events = []
  let sent = 0
  const loop = load('loop-model.cjs', {
    './llm.cjs': { async chatStream(options) {
      limits.enforce(options.emit)
      sent += 1
      throw Object.assign(new Error('Retryable fixture'), { usage: { total_tokens: 100 } })
    } },
    './codex-cli.cjs': {},
    './provider-kinds.cjs': { isCodexCli: () => false },
    './log.cjs': f.log, './config.cjs': { ...f.coreConfig, hasKey: () => true },
    './aux-model.cjs': {}, './error-observer.cjs': { record() {} },
    './perf-marks.cjs': { mark() {} }, './loop-guard.cjs': {}, './loop-result.cjs': {},
    './errors.cjs': {
      classify: (error) => ({ kind: 'server', message: error.message }),
      shouldRetry: () => true, backoffMs: () => 0,
    },
    './vision-messages.cjs': { prepareMessages: (messages) => messages },
    './limits.cjs': limits, './token-metrics.cjs': f.metrics,
  }, { setTimeout })
  await assert.rejects(loop.callModel({
    provider: { id: 'first' }, model: 'fixture', messages: [], emit: (event) => events.push(event.type),
    config: { fallback: { enabled: true, attempts: 1 }, providers: [{ id: 'second', enabled: true, baseUrl: 'fixture' }] },
  }), { code: limits.LIMIT_CODE })
  assert.equal(sent, 1)
  assert.deepEqual(events, ['retry', 'budget'])
  assert.equal(f.stats().summary().total.total, 100)
  const row = JSON.parse(f.files.get(f.metrics.file()))
  assert.equal(row.outcome, 'failed')
  assert.equal(row.retryIndex, 0)
})

test('CLI distinguishes missing token fields from an explicitly reported zero', () => {
  const { newState, applyEvent } = load('codex-jsonl.cjs', {})
  const readUsage = (usage) => applyEvent(newState(), { type: 'turn.completed', usage }).usage
  assert.equal(readUsage({ input_tokens: null, output_tokens: null }), null)
  const usage = readUsage({ input_tokens: 0, output_tokens: null, cached_input_tokens: 0 })
  assert.equal(usage.prompt_tokens, 0)
  assert.equal(usage.prompt_tokens_details.cached_tokens, 0)
  assert.equal(Object.hasOwn(usage, 'completion_tokens'), false)
  assert.equal(Object.hasOwn(usage, 'total_tokens'), false)
  assert.equal(Object.hasOwn(usage, 'completion_tokens_details'), false)
  assert.equal(readUsage({ input_tokens: 8, output_tokens: 2 }).total_tokens, 10)
})

test('prewarm delegates to the budget-checked adapter and never writes a second attempt', async () => {
  const f = budgetFixture()
  const limits = f.limits()
  const provider = { id: 'fixture' }
  let sent = 0
  const prewarm = () => load('prewarm.cjs', {
    './log.cjs': f.log, './token-metrics.cjs': f.metrics, './limits.cjs': limits,
    './config.cjs': { load: () => ({ activeProvider: provider, cache: { prewarm: true } }), hasKey: () => true, providerKey: () => '' },
    './loop-prompt.cjs': { buildPromptContext: () => ({ messages: [{ content: 'fixture prompt' }] }) },
    './llm.cjs': { async chatStream(options) {
      limits.enforce()
      sent += 1
      assert.equal(options.maxTokens, 1)
      const result = { usage: { total_tokens: 100 } }
      f.metrics.autoLog(options, result)
      return result
    } },
  })
  assert.equal((await prewarm().maybeRun()).ok, true)
  assert.equal((await prewarm().maybeRun()).skipped, 'usage-limit')
  assert.equal(sent, 1)
  assert.equal(limits.usage().today, 100)
  const row = JSON.parse(f.files.get(f.metrics.file()))
  assert.equal(row.purpose, 'prewarm')
  assert.equal(row.outcome, 'ok')
})
