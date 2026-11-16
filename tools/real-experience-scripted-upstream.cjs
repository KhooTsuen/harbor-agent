/**
 * 脚本化上游（**回环、确定性、不联网**）—— 给 bootstrap 集成测试当"模型"
 *
 * 从 `e2e-real-experience-scripted.cjs` 拆出（那边加负向控制之后贴行数上限）。
 *
 * ── 它在整条链里的位置 ────────────────────────────────────────
 * 它扮演的是**上游 HTTP 服务**：内核照旧发真的 chat/completions 请求、真的解析 SSE、
 * 真的执行工具、真的记账。只有"模型决定调什么"这一步是写死的剧本。
 *
 * 所以这条链的结论只能是 **SCRIPT_ONLY_PASS** —— 它证明的是"接线通、证据对"，
 * 证明不了"真模型会这么做"。
 *
 * ── 剧本（两层的差别只在第 4 轮）──────────────────────────────
 *   round 1: read_file missing-a.txt          → 真失败（文件确实不存在）
 *   round 2: write_file missing-a.txt         → 真实修复动作（与失败同目标）
 *   round 3: read_file missing-a.txt          → 验收成功（另一个 toolCallId）
 *   round 4: C1 → run_shell type no-such-b    （**不同工具**，基础隔离）
 *            C2 → read_file missing-b.txt     （**同一工具、不同目标**，危险形状）
 *   round 5+: 纯文本收尾
 */

const http = require('node:http')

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

/**
 * 按剧本返回第 4 轮的工具调用。
 * @param {'C1'|'C2'} scenario
 */
function fourthRound(scenario) {
  if (String(scenario) === 'C2') {
    /* 同工具、不同目标 —— 与 A 那条链的唯一差别就是目标 */
    return toolRound('call_r4', 'read_file', { path: 'missing-b.txt' })
  }
  /* 不同工具 —— 基础隔离 */
  return toolRound('call_r4', 'run_shell', { command: 'type no-such-b.txt' })
}

/**
 * 起一个本地上游，返回 `{ server, port }`。
 *
 * @param {{ scenario?: 'C1'|'C2' }} [options]
 */
function makeUpstream(options = {}) {
  const scenario = String(options.scenario ?? 'C1')
  let round = 0
  const server = http.createServer((req, res) => {
    req.on('data', () => {})
    req.on('end', () => {
      round += 1
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      if (!req.url.includes('chat/completions')) {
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
        res.write(fourthRound(scenario))
        res.end()
        return
      }
      /*
       * ★ **C2 的 B 链必须也走完「修复 + 验证」**（第三阶段收口）：
       *   旧剧本到 B 失败就收尾，于是 B 根本没有修复动作 —— 也就没有一次
       *   「B 的动作去问 injectedCandidates()」的归因，最危险的路径压根没被触发。
       *   现在 B 也修复、也验证，归因快照里才会有「B 的动作拿到了什么候选」。
       */
      if (scenario === 'C2' && round === 5) {
        res.write(toolRound('call_r5', 'write_file', { path: 'missing-b.txt', content: 'created\n' }))
        res.end()
        return
      }
      if (scenario === 'C2' && round === 6) {
        res.write(toolRound('call_r6', 'read_file', { path: 'missing-b.txt' }))
        res.end()
        return
      }
      res.write([chunk({ role: 'assistant', content: '这一轮到此为止。' }), chunk({}, 'stop'), 'data: [DONE]\n\n'].join(''))
      res.end()
    })
  })
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => done({ server, port: server.address().port, rounds: () => round }))
  })
}

module.exports = { makeUpstream }
