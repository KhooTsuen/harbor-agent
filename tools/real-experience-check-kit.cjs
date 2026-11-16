/**
 * 真实模型验收判据的**公共骨架**（等级、场景表、断言收集）
 *
 * 从 `real-experience-scenarios.cjs` 抽出来，那边加 C1/C2 之后贴到行数红线。
 * 拆的边界很清楚：**「一条判据长什么样、怎么合成等级」在这里**，
 * **「每个场景具体查什么」在 scenarios / scenario-c**。
 *
 * ⚠️ 本文件不 require 内核、不碰环境变量、不读盘 —— 纯计算。
 */

/** 等级常量（别在别处写字面量） */
const LEVEL = {
  REAL: 'REAL_MODEL_PASS',
  SCRIPT: 'SCRIPT_ONLY_PASS',
  NOT_RUN: 'NOT_RUN',
  BLOCKED: 'BLOCKED',
  FAIL: 'FAIL',
}

/**
 * 场景表。`ceiling` = 这个场景**理论上限**，一旦给定就不可越过。
 *
 * ★ C1 / C2 是**两层不同的回归**，不许互相代替：
 *   · `C1` 两条链**工具不同** → 基础身份隔离冒烟（证明采集与清账正常）
 *   · `C2` 两条链**工具相同、目标不同** → 复现真正危险的形状（同工具多 failureId）
 *   拿 C1 绿去宣称「同工具串账已验证」是错的 —— 那正是本轮要修的第二个缺口。
 *
 * ★ D 的上限固定 `SCRIPT_ONLY_PASS`：它验的是**提示装配**，模型根本没被调用。
 */
const SCENARIOS = {
  A: { id: 'A', title: '经验确实改变做法', ceiling: LEVEL.REAL },
  B: { id: 'B', title: '没采用就不能计数', ceiling: LEVEL.REAL },
  C1: { id: 'C1', title: '基础身份隔离（两条链工具不同）', ceiling: LEVEL.REAL },
  C2: { id: 'C2', title: '同工具多 failureId 回归（工具相同、目标不同）', ceiling: LEVEL.REAL },
  D: { id: 'D', title: '只有可注入的经验进提示', ceiling: LEVEL.SCRIPT },
}

/** 逐条收集断言（同一场景内用） */
function checksOf() {
  const list = []
  const add = (name, pass, detail) => {
    list.push({ name, pass: pass === true, detail: detail === undefined ? '' : String(detail) })
    return pass === true
  }
  return { list, add }
}

/** 有没有失败项 → 决定最终等级 */
function gradeOf(list, ceiling, ran) {
  if (!ran) return LEVEL.NOT_RUN
  const failed = list.filter((one) => !one.pass)
  if (failed.length > 0) return LEVEL.FAIL
  return ceiling === LEVEL.SCRIPT ? LEVEL.SCRIPT : LEVEL.REAL
}

/**
 * 一个场景的完整结论。
 *
 * `blocked` 优先于一切：被环境挡住时哪怕断言全过也是 `BLOCKED`（不许算通过）。
 *
 * @param {string} key 场景 id（必须在 SCENARIOS 里）
 * @param {{ ran?: boolean, blocked?: string, list?: object[] }} input
 * @returns {{ id: string, title: string, ceiling: string, level: string, blocked: string, checks: object[] }}
 */
function reportOf(key, input = {}) {
  const meta = SCENARIOS[key]
  if (!meta) throw new Error(`不认识的场景：${String(key)}`)
  const list = Array.isArray(input.list) ? input.list : []
  const blocked = String(input.blocked ?? '')
  const level = blocked ? LEVEL.BLOCKED : gradeOf(list, meta.ceiling, input.ran === true)
  return { id: meta.id, title: meta.title, ceiling: meta.ceiling, level, blocked, checks: list }
}

/** 全部场景的汇总（报告顶部用） */
function summarize(reports) {
  const list = Array.isArray(reports) ? reports : []
  const count = (level) => list.filter((one) => one.level === level).length
  return {
    total: list.length,
    real: count(LEVEL.REAL),
    script: count(LEVEL.SCRIPT),
    notRun: count(LEVEL.NOT_RUN),
    blocked: count(LEVEL.BLOCKED),
    failed: count(LEVEL.FAIL),
  }
}

module.exports = { LEVEL, SCENARIOS, checksOf, reportOf, summarize }
