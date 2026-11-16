/**
 * 场景 D：**不调模型**，只验提示装配（确定性、零 token）
 *
 * 从 `e2e-real-experience.mjs` 拆出（那边加 D 与 C1/C2 之后贴到行数红线）。
 *
 * ── 为什么 D 必须独立于真实模型循环 ──────────────────────────────
 * D 验的是「哪些经验能进提示」—— 那发生在**提示装配**阶段，模型根本还没被调用。
 * 把它塞进 `--scenario all` 的真实模型循环有两个坏处：
 *   ① 白花 token（模型会被叫起来，而它说什么与结论无关）；
 *   ② 报告里多一个「看起来被真模型验过」的场景，容易被读成 REAL_MODEL_PASS。
 *
 * 所以：单独跑、天花板固定 `SCRIPT_ONLY_PASS`，并在证据里记 `modelCalls: 0`。
 */
const judge = require('./real-experience-scenarios.cjs')

/**
 * @param {object} harness `real-experience-harness.cjs`
 * @param {object} env 已校验的环境（这里只需要 model / provider 形状）
 * @param {{ simulateCleanupFailure?: boolean }} [options] 仅供自检验证清理失败退出码
 * @returns {Promise<{ report: object, leftover: string[] }>}
 */
async function runScenarioD(harness, env, options = {}) {
  const dir = harness.makeRunDir('D')
  const created = [dir]
  let report = null
  let leftover = []
  try {
    /* D 不发请求，所以 key 用占位符 —— 绝不把真 key 卷进来 */
    const cfg = harness.settingsOf({ ...env, key: 'not-used-for-scenario-d' })
    const { credentialRef } = harness.seedConfig(dir, cfg)
    const { result } = await harness.runBootstrap(dir, { scenario: 'D', credentialRef, model: cfg.model, provider: cfg.provider }, cfg)
    report = result ? judge.judgeD(result) : judge.reportOf('D', { ran: false, blocked: '子进程没返回结果' })
  } finally {
    leftover = harness.cleanup(created)
    /* 只在单元测试门禁下模拟残留；真实目录已照常清理，不制造垃圾。 */
    if (options.simulateCleanupFailure === true && process.env.HARBOR_UNIT_TEST === '1') {
      leftover.push('负向控制：模拟 D 清理失败')
    }
  }
  return { report, leftover }
}

module.exports = { runScenarioD }
