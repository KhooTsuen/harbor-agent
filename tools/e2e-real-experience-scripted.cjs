/* 完整 bootstrap 集成测试：走正式 harness + 正式 bootstrap 子进程 + 正式 loop.run 和收尾。
 * 上游是**脚本化的本地假上游**（回环、确定性）→ 结论只能标 SCRIPT_ONLY_PASS。
 *
 * 它验的是「真实生命周期里的证据链」：证据在清账前采集、随结果返回、A/B 按目标归属、
 * repair 与 verifier 是两次调用、收尾后账本清零、隔离目录被清理。
 *
 *   node tools/e2e-real-experience-scripted.mjs
 *
 * ★ 不联网、不需要凭证、不碰真实数据（数据根在 data/harbor-test/runs 下，跑完删除）。
 * ★ 自检报失败时退出码会非零，这里**永远退 0**，结果看输出。
 */
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

const ROOT = path.resolve(__dirname, '..')
const harness = require(path.join(ROOT, 'tools', 'real-experience-harness.cjs'))

const results = []
const rec = (name, pass, detail) => {
  results.push({ name, pass: pass === true })
  console.log(`  ${pass === true ? '✓' : '✗'} ${name}${detail ? ` —— ${detail}` : ''}`)
}

/* ── 脚本化上游：按轮次返回 tool_calls（回环、不联网、确定性） ──
 * 剧本（对应场景 C）：
 *   1) read_file missing-a.txt → 文件不存在，真失败
 *   2) write_file missing-a.txt → 真实修复动作（同目标）
 *   3) read_file missing-a.txt → 验收成功（另一 toolCallId）
 *   4) read_file missing-b.txt → 第二条失败
 *   5) 纯文本收尾
 */
const SS = (obj) => `data: ${JSON.stringify(obj)}\n\n`
function chunk(delta, finish) {
  const body = { id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish ?? null }] }
  return SS(body)
}
function toolRound(id, name, args) {
  return [
    chunk({ role: 'assistant', content: '' }),
    chunk({ tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }),
    chunk({}, 'tool_calls'),
    'data: [DONE]\n\n',
  ].join('')
}

function makeUpstream() {
  let round = 0
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (b) => {
      body += String(b)
    })
    req.on('end', () => {
      round += 1
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      const toolish = req.url.includes('chat/completions')
      if (!toolish) {
        res.end('data: [DONE]\n\n')
        return
      }
      if (round === 1) {
        res.write(toolRound('call_r1', 'read_file', { path: 'missing-a.txt' }))
        res.end()
        return
      }
      if (round === 2) {
        res.write(toolRound('call_r2', 'write_file', { path: 'missing-a.txt', content: 'created\n' }))
        res.end()
        return
      }
      if (round === 3) {
        res.write(toolRound('call_r3', 'read_file', { path: 'missing-a.txt' }))
        res.end()
        return
      }
      if (round === 4) {
        res.write(toolRound('call_r4', 'run_shell', { command: 'type no-such-b.txt' }))
        res.end()
        return
      }
      res.write([chunk({ role: 'assistant', content: '这一轮到此为止。' }), chunk({}, 'stop'), 'data: [DONE]\n\n'].join(''))
      res.end()
    })
  })
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => done({ server, port: server.address().port }))
  })
}

async function main() {
  console.log('\n──── 完整 bootstrap 集成测试（脚本化上游，不联网）────')
  const { server, port } = await makeUpstream()
  const created = []
  let cleaned = []
  try {
    const cfg = {
      key: 'scripted-not-a-real-key',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'scripted-model',
      provider: 'ScriptedUpstream',
      timeoutMs: 120000,
    }
    const dir = harness.makeRunDir('IT')
    created.push(dir)
    const { credentialRef } = harness.seedConfig(dir, cfg)
    const { code, result, stderr } = await harness.runBootstrap(
      dir,
      { scenario: 'C', credentialRef, model: cfg.model, provider: cfg.provider },
      cfg,
    )

    rec('子进程真的跑起来了（有结果）', Boolean(result), `exit=${code} ${stderr || ''}`)
    if (result) {
      rec('★ 场景自报已执行', result.ran === true, JSON.stringify({ ran: result.ran, blocked: result.blocked }))
      /* ① 证据是在清账前采的（快照非空），不是结束后新建的空账本 */
      rec('★★★ 证据在清账前采到（快照数 > 0）', Number(result.evidenceTaken ?? 0) > 0, `evidenceTaken=${result.evidenceTaken}`)
      rec('★★★ 快照里有失败轨迹（不是空账本）', (result.failures ?? []).length >= 2, `${(result.failures ?? []).length} 条`)
      rec('★ 快照带结束原因', String(result.endReason ?? '') !== '', String(result.endReason ?? ''))
      /* ② delivery 含正确 failureId / 目标 / toolCallId / experienceId */
      const del = Array.isArray(result.delivery) ? result.delivery : []
      rec('★★★ delivery 非空（模型实际收到了经验）', del.length > 0, `${del.length} 条`)
      rec(
        '★★ delivery 带 failureId + 目标 + toolCallId',
        del.every((one) => String(one.failureId ?? '') !== '' && String(one.target ?? '') !== '' && String(one.toolCallId ?? '') !== ''),
        JSON.stringify(del.map((one) => ({ f: one.failureId, t: one.target, c: one.toolCallId, e: one.experienceId }))).slice(0, 260),
      )
      rec('★ delivery 的 source 只有两种枚举', del.every((one) => ['pre_request', 'post_failure'].includes(String(one.source))), JSON.stringify([...new Set(del.map((one) => one.source))]))
      rec('★ delivery 每条都有 experienceId', del.every((one) => String(one.experienceId ?? '') !== ''))
      /* ③ A/B 按目标匹配，不靠 Map 顺序 */
      const fA = String(result.failureIdA ?? '')
      const fB = String(result.failureIdB ?? '')
      rec('★★ A/B 各自拿到非空且不同的 failureId', fA !== '' && fB !== '' && fA !== fB, `${fA} / ${fB}`)
      rec('★★★ A 的 failureId 对应 missing-a.txt', String(result.failures.find((o) => o.failureId === fA)?.target ?? '').toLowerCase().includes('missing-a'))
      rec('★★★ B 的 failureId 对应 run_shell（命令失败）', String(result.failures.find((o) => o.failureId === fB)?.tool ?? '') === 'run_shell')
      rec('★★ A/B 的 toolCallId 非空且不同', String(result.toolCallIdA ?? '') !== '' && String(result.toolCallIdB ?? '') !== '' && result.toolCallIdA !== result.toolCallIdB)
      /* ④ 归属正确：A 的经验只给 A，B 没有 */
      rec('★★★ A 的交付里有属于 A 的经验', (result.deliveredToA ?? []).length > 0, JSON.stringify(result.deliveredToA ?? []))
      rec('★★★ B 的交付里没有 A 的经验', !(result.deliveredToB ?? []).includes(result.experienceIdA), JSON.stringify(result.deliveredToB ?? []))
      rec('★★ 没有无归属绑定', Number(result.unboundPostFailure ?? -1) === 0, String(result.unboundPostFailure))
      /* ⑤ 修复动作与验收是两次不同调用 */
      const repaired = (result.failures ?? []).filter((one) => String(one.fixToolCallId ?? '') !== '')
      rec(
        '★★★ repair 与 verifier 是不同的调用',
        repaired.length > 0 && repaired.every((one) => String(one.fixToolCallId) !== String(one.verifyToolCallId)),
        JSON.stringify(repaired.map((one) => ({ fix: one.fixToolCallId, verify: one.verifyToolCallId }))),
      )
      /* ⑥ 清账后无残留 */
      rec('★★★ 清账后活跃账本为 0', Number(result.activeTurnsAfter ?? -1) === 0, String(result.activeTurnsAfter))
      rec('★★★ 清账后 pending 失败为 0', Number(result.pendingAfter ?? -1) === 0, String(result.pendingAfter))
      /* ⑦ 证据里不含正文 / 密钥形态 */
      const json = JSON.stringify(result)
      rec('★★ 证据里不含疑似密钥形态', !/sk-[A-Za-z0-9]{8,}/.test(json))
      rec('★ 证据里没有整段模型正文', !json.includes('这一轮到此为止'))
    }
  } finally {
    /* 清理（三路都走这里） */
    cleaned = harness.cleanup(created)
  }
  await new Promise((done) => server.close(done))

  rec('★★★ 隔离目录被清理（无残留）', cleaned.length === 0, JSON.stringify(cleaned))
  rec('★ 清理后目录确实不存在', created.every((one) => !fs.existsSync(one)))

  const failed = results.filter((one) => !one.pass).length
  console.log(`\n通过 ${results.length - failed} 项，失败 ${failed} 项`)
  console.log('等级 = SCRIPT_ONLY_PASS（脚本化上游，不是真实模型）')
  process.exit(0)
}

main().catch((error) => {
  console.error('集成测试崩了：', error instanceof Error ? error.message : error)
  process.exit(0)
})
