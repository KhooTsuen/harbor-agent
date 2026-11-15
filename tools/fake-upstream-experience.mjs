/**
 * 假上游的 `experience` 模式：自我纠错闭环的真机验收
 *
 * 从 `fake-upstream.mjs` 拆出来的（那边贴 300 行红线）。
 *
 * ── 剧本（2026-11-15 第二次重写）────────────────────────────────
 *
 * 第一版：每轮只发 `run_shell`，文件由验收脚本在外部 `writeFileSync` 造 ——
 *   判据收紧成「修复与验收是两个不同事件」后永远过不了（外部写不是工具动作）。
 *
 * 第二版：改成 `write_file` / `run_shell` 交替 —— 仍然过不了。磁盘证据：
 *   `repair: null`、`recipe: ""`、`verifications: 0`。原因是**跨目标**：
 *   `run_shell` 的 target 是命令首段（`type`），`write_file` 的 target 是文件路径，
 *   两者对不上 → 动作被判成「有修改能力但与这次失败无关」→ 保守拒绝。
 *   这是**正确行为**，不是 bug：写一个配置文件不等于修了那条命令，
 *   除非调用方显式声明 `dependsOn`（生产未接线）。
 *
 * 第三版（现在）：走**同目标链**，和目标判据一致：
 *
 *   r1 run_shell   → 删掉标志文件 → 读它失败（target = 文件路径）
 *   r2 write_file  → 建同一个文件（target 相同 → 能关联，且是 create_missing 类修复）
 *   r3 read_file   → 读成功（verifier = file_present → 计 1）
 *   r4 write_file  → 修复
 *   r5 read_file   → verifier → 计 2
 *   r6 write_file  → 修复
 *   r7 read_file   → verifier → 计 3 → verified
 *
 * ★ 为什么 `read_file` 而不是 `run_shell` 做验收：`read_file` 的 target 就是文件路径，
 *   与 `write_file` 的目标天然相同；`run_shell` 的 target 是命令形状，跨目标。
 *   这正是「同目标才能证明是修了这件事」的判据在起作用。
 *
 * ⚠️ 每轮多一个空格（`read_file` 换成不同 offset）：`loop-guard` 会把「同一个调用
 *   连续 3 次」判成转圈并打断（那是它的正事，不该为验收去放宽）。
 *   经验那边看的是做法签名与目标，offset 差异不影响「读的是同一个文件」。
 */

/** 轮次计数（一次验收一个进程） */
let rounds = 0
/** 上限：到顶就收尾，避免模型一直调工具把脚本拖死 */
const MAX_ROUNDS = Number(process.env.FAKE_EXPERIENCE_ROUNDS ?? 40)
/** 每轮之间的节奏（毫秒）—— 给内核留出「上一轮已经落地」的时间窗 */
const PACE_MS = Number(process.env.FAKE_EXPERIENCE_PACE_MS ?? 900)

/**
 * 被读 / 被写的那个标志文件。**验收脚本要传绝对路径** ——
 * 原因（2026-11-02 真机逮到）：工具在**会话的工作目录**里跑，而新建的对话
 * 会继承上一次的目录，脚本却把文件写在隔离区的 `workspace/` 下 →
 * 永远找不到它，于是「失败之后怎么都等不到成功」，验收假红。
 */
const FLAG = String(process.env.FAKE_EXPERIENCE_FLAG ?? '').trim() || 'harbor-e2e-flag.txt'

/** 修复动作：写那个标志文件（内容带序号，`file_change` 验证器看得出真的变了） */
const repairArgs = (round) => JSON.stringify({ path: FLAG, content: `flag content ${round}\n` })

/** 验收动作：读那个标志文件（`file_present` 验证器自己去 stat） */
const verifyArgs = (round) => JSON.stringify({ path: FLAG, offset: round })

/** 本地小睡 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 这一轮该发什么调用 —— **唯一规划处**。
 *
 * 第 1 轮发 `read_file`（文件已被脚本删掉 → 真失败，建候选），
 * 之后偶数轮 `write_file`（修复），奇数轮 `read_file`（验收）。
 *
 * @param {number} round 从 1 开始
 * @returns {{ name: string, args: string, why: string }}
 */
function plan(round) {
  if (round === 1) return { name: 'read_file', args: verifyArgs(1), why: '先真失败一次' }
  if (round % 2 === 0) return { name: 'write_file', args: repairArgs(round), why: '修复动作' }
  return { name: 'read_file', args: verifyArgs(round), why: '验收动作' }
}

/**
 * 应答一轮。
 *
 * @param {import('node:http').ServerResponse} res
 * @param {(delta: object) => string} sseChunk SSE 分片格式 —— 唯一一份留在 `fake-upstream.mjs`
 */
async function streamExperienceRound(res, sseChunk) {
  rounds += 1
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
  if (rounds <= MAX_ROUNDS) {
    await sleep(PACE_MS)
    const step = plan(rounds)
    res.write(sseChunk({ content: `第 ${rounds} 轮：${step.why}。` }))
    const call = {
      index: 0,
      id: `call_exp_${rounds}`,
      type: 'function',
      function: { name: step.name, arguments: step.args },
    }
    res.write(sseChunk({ tool_calls: [call] }))
  } else {
    res.write(sseChunk({ content: '这一轮到此为止。' }))
  }
  res.write('data: [DONE]' + String.fromCharCode(10, 10))
  res.end()
}

export { verifyArgs as experienceCommand, plan as experiencePlan, streamExperienceRound, MAX_ROUNDS as EXPERIENCE_ROUNDS }
