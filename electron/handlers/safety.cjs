/**
 * 安全 / 可靠相关的 IPC
 *
 * 把几件「用户要能看、能管」的东西暴露给界面：
 *   · 审计日志（谁在什么时候拿什么权限做了什么）
 *   · 路径授权列表（哪些目录被放开了，能撤销）
 *   · 任务（有哪些没干完、能不能续做）
 *   · 改动事务（这次改了哪些文件、能不能整批撤）
 *   · 凭证库状态（加密了吗、有几条）
 *
 * 全部只读或显式动作，没有「顺手改点什么」的接口 ——
 * 这几个面板的价值在于**让用户看清发生了什么**。
 */

const audit = require('../core/audit.cjs')
const capability = require('../core/capability.cjs')
const approvals = require('../core/tools/approval.cjs')
const task = require('../core/task.cjs')
const diagnose = require('../core/task-diagnose.cjs')
const metrics = require('../core/metrics.cjs')
const budget = require('../core/budget.cjs')
const configCore = require('../core/config.cjs')
const recovery = require('../core/task-recovery.cjs')
const changesetDiff = require('../core/changeset-diff.cjs')
const credentials = require('../core/credentials.cjs')
const config = require('../core/config.cjs')
const risk = require('../core/risk.cjs')
const log = require('../core/log.cjs')

/* ══════════════════════════════════════════════════════════════
   审批中心（Approval Center）的零件

   审批决定散在两处：任务台账里的 `permissions`（approval.cjs 写的）和
   `data/capabilities.json` 里的路径授权。用户要看的是**一张表**，
   所以在这里合成 —— 合成的活儿归主进程，界面不该自己拼两份数据。
   ══════════════════════════════════════════════════════════════ */

/** 两个路径是不是同一个（Windows 大小写、尾部分隔符都得归一后再比） */
function samePath(a, b) {
  return capability.isInside(a, b) && capability.isInside(b, a)
}

/** 台账里的审批决定 → 审批中心的行（来源 `task`，撤不掉） */
function approvalRows(taskId) {
  if (!taskId) return []
  return approvals.list({ taskId }).map((entry) => ({ ...entry, source: 'task', revocable: false }))
}

/** 永久路径授权 → 审批中心的行（来源 `capability`，**可以撤**） */
function permanentGrantRows() {
  return capability
    .list()
    .filter((grant) => grant.mode === 'permanent')
    .map((grant) => ({
      requestId: '',
      kind: 'path',
      name: grant.path,
      at: Number(grant.grantedAt) || 0,
      approved: true,
      timedOut: false,
      auto: false /* 用户主动给的永久授权，不是窗口内沿用的 */,
      scope: 'permanent',
      source: 'capability',
      revocable: true,
    }))
}

/**
 * 没点名 taskId 时，取最近几条任务里**第一份有审批记录的**。
 *
 * 只认「最新那一条任务」的话，一个刚建的空任务（还没遇到要确认的操作）
 * 就会把面板顶成空的 —— 用户会以为功能坏了。扫 5 条就够，不必翻账。
 */
function pickTaskWithApprovals() {
  for (const record of task.list({ limit: 5 })) {
    if ((task.get(record.id)?.permissions?.length ?? 0) > 0) return record.id
  }
  return task.list({ limit: 1 })[0]?.id ?? ''
}

function register({ ipcMain }) {
  /* ── 审计 ─────────────────────────────────────────────── */

  ipcMain.handle('audit:list', (_event, options = {}) => ({
    ok: true,
    entries: audit.read({
      day: options.day,
      limit: Math.min(1000, Number(options.limit) || 200),
      sessionId: options.sessionId ?? '',
      tool: options.tool ?? '',
      onlyProblems: options.onlyProblems === true,
    }),
    days: audit.days(),
  }))

  /*
   * 统计（设置页「数据与用量」挂载时就会问一次）。
   * ★ 必须 await 异步版：同步版在真机上 1938 ms（29 个文件 / 137.7 MB），
   *   跑在主进程里等于整个界面冻结（见 `core/audit-stats.cjs` 的文件头）。
   */
  ipcMain.handle('audit:stats', async (_event, daysBack) => ({
    ok: true,
    stats: await audit.statsAsync(Math.min(90, Number(daysBack) || 7)),
  }))

  ipcMain.handle('audit:clear', () => {
    const result = audit.clear()
    log.info(`审计日志已清空（${result.removed} 个文件）`)
    return { ok: true, ...result }
  })

  ipcMain.handle('audit:prune', () => audit.prune())

  /*
   * 「数据与用量」页要的计数（2026-11-08）。面板原来用 5 个**返回完整数据**的接口
   * 去取 `.length`，实测冷启动 1985 ms、主进程冻死 1877 ms（`Promise.all` 对同步
   * 函数没有并发效果）。计数不需要读内容 —— 见 `core/data-port.cjs`。
   * 审计是唯一要真读文件的（137.7 MB），走异步版 + 按天缓存，合在这里返回。
   */
  ipcMain.handle('dataPort:count', async () => {
    const counts = require('../core/data-port.cjs').counts()
    const stats = await audit.statsAsync(90)
    return { ok: true, counts: { ...counts, audit: stats.total } }
  })

  /** 试算一条命令的风险 —— 设置页里给用户看的示例用 */
  ipcMain.handle('risk:classify', (_event, command) => {
    const verdict = risk.classify(String(command ?? ''))
    return {
      ok: true,
      verdict,
      policy: config.get().tools.shellPolicy,
      decide: risk.decide(verdict, config.get().tools.shellPolicy),
    }
  })

  /* ── 路径授权 ─────────────────────────────────────────── */

  ipcMain.handle('capability:list', () => ({ ok: true, grants: capability.list() }))

  ipcMain.handle('capability:revoke', (_event, target) => {
    const result = capability.revoke(String(target ?? ''))
    log.info(`撤销路径授权：${target}（移除 ${result.removed} 条）`)
    return result
  })

  ipcMain.handle('capability:revokeAll', () => {
    capability.revokeAll()
    log.info('已撤销全部路径授权')
    return { ok: true }
  })

  /** 手动加一条授权（用户主动放开一个目录）；C-1：会话类必须带 sessionId，否则等于谁都能用 */
  ipcMain.handle('capability:grant', (_event, payload = {}) => {
    const target = String(payload.path ?? '').trim()
    if (!target) return { ok: false, error: '缺路径' }
    const mode = ['once', 'session', 'permanent'].includes(payload.mode) ? payload.mode : 'permanent'
    const sessionId = String(payload.sessionId ?? '')
    return capability.grant(target, { mode, sessionId, reason: payload.reason ?? '用户手动添加' })
  })

  /* ── 审批中心（Approval Center）───────────────────────── */

  /*
   * 审批的统一读口 —— 两处来源合成一张表：
   *   · 任务台账里的审批决定（一次性/本会话，撤不回来）
   *   · capabilities.json 里的**永久**路径授权（能撤，这才是重点）
   * 每条带 `source` / `revocable`，界面不用自己猜哪一行能点「撤销」。
   * `taskId` 不传时取最近一份有记录的（见 pickTaskWithApprovals）。
   */
  ipcMain.handle('approvals:list', (_event, options = {}) => {
    const taskId = String(options?.taskId ?? '').trim() || pickTaskWithApprovals()
    return {
      ok: true,
      taskId,
      /* 最新在前：和 approval.list 一个口径，界面从上往下画就行 */
      items: [...approvalRows(taskId), ...permanentGrantRows()].sort((a, b) => b.at - a.at),
    }
  })

  /**
   * 撤销一条审批。
   * ★ 只有**永久**路径授权撤得掉：一次性审批早用掉了，撤无可撤 ——
   *   这不是实现没做完，是语义。所以 `reason` 要把话说清楚，
   *   否则用户只会看到「点了没反应」，以为按钮坏了。
   */
  ipcMain.handle('approvals:revoke', (_event, target) => {
    const wanted = String(target ?? '').trim()
    if (!wanted) return { ok: false, reason: '缺目标' }
    const absolute = capability.realpath(wanted)
    const grant = capability
      .list()
      .find((item) => item.mode === 'permanent' && samePath(item.path, absolute))
    if (!grant) return { ok: false, reason: '一次性审批无法撤销，只能撤销永久授权' }
    const result = capability.revoke(grant.path)
    log.info(`审批中心撤销了一条永久授权：${grant.path}（移除 ${result.removed} 条）`)
    return { ok: true, target: grant.path, removed: Number(result?.removed ?? 0) }
  })

  /* ── 任务 ─────────────────────────────────────────────── */

  /*
   * AG-040：顺手把「这个任务实际用哪份预算」算好带上 ——
   * 内置默认 ← 设置 ← 任务自己的覆盖，只有主进程知道全貌；
   * 界面据此显示「50 / 50」并预填「调整预算」表单。
   */
  const withBudget = (record) =>
    record ? { ...record, budgetResolved: budget.resolve(configCore.get(), record) } : record

  ipcMain.handle('task:list', (_event, options = {}) => ({
    ok: true,
    tasks: task
      .list({
        limit: Math.min(200, Number(options.limit) || 30),
        status: options.status ?? '',
        sessionId: options.sessionId ?? '',
        workdir: options.workdir ?? '',
      })
      .map(withBudget),
  }))

  ipcMain.handle('task:unfinished', (_event, options = {}) => ({
    ok: true,
    tasks: task.unfinished({ workdir: String(options.workdir ?? '') }),
  }))

  /*
   * AG-012：重启后的恢复清单。
   * 比 task:unfinished 多带三样用户做决定需要知道的东西 —— 停在哪一步、
   * 停手后哪些文件被动过、恢复过几次。**纯读**，不会自己跑任务。
   */
  ipcMain.handle('task:recovery', (_event, options = {}) => ({
    ok: true,
    items: recovery.scan({ workdir: String(options.workdir ?? '') }),
  }))

  ipcMain.handle('task:get', (_event, id) => {
    const record = typeof id === 'string' && /^task_[a-z0-9_]+$/i.test(id) ? task.get(id) : null
    return { ok: true, task: withBudget(record),
      outcome: record ? require('../core/task-outcome.cjs').outcomeOf(record) : undefined }
  })

  /*
   * AG-035：诊断报告。
   * 按需拉（不是列表里每行都算一份）：台账摊开是几百行，读成人话要花一点力气，
   * 用户点了「诊断」才值当。**纯读**，不改任务、不跑东西。
   */
  ipcMain.handle('task:diagnose', (_event, id) => ({
    ok: true,
    diagnosis: diagnose.diagnose(task.get(String(id ?? ''))),
  }))

  ipcMain.handle('task:update', (_event, payload = {}) => {
    const updated = task.update(String(payload.id ?? ''), payload.patch ?? {})
    return updated ? { ok: true, task: updated } : { ok: false, error: '任务不存在' }
  })

  /* 安全版：正在跑的任务不给删（内核自己拦，不靠界面藏按钮） */
  ipcMain.handle('task:remove', (_event, id) => task.removeSafe(String(id ?? '')))
  /* 按状态批量删（任务面板的「清空这一组」）；在跑的状态会被忽略并报回来 */
  ipcMain.handle('task:removeMany', (_event, options) =>
    task.removeMany({
      statuses: Array.isArray(options?.statuses) ? options.statuses : [],
      sessionId: String(options?.sessionId ?? ''),
    }),
  )
  /* 删对话时一并清掉这条对话的任务历史 */
  ipcMain.handle('task:purge', (_event, sessionId) => task.removeBySession(String(sessionId ?? '')))

  ipcMain.handle('task:pauseRunning', () => task.pauseRunning())

  /* ── 改动事务 ─────────────────────────────────────────── */
  /* 列表 / 详情 / 整批撤销在单独一个文件（本文件已贴 300 行上限，见那边的头注释） */
  require('./changeset.cjs').register({ ipcMain })
  /* 「撤到某个检查点为止」同样单独一个文件 */
  require('./changeset-rollback.cjs').register({ ipcMain })

  /*
   * AG-036：右栏「审查」要看的「未提交的改动」。
   * 按会话取**最近一次有改动的**事务，把「改动前快照 vs 磁盘现在的样子」算成 diff。
   * 纯读：不提交、不回滚、不碰任何文件。
   */
  /* AG-037：性能面板读最近几次的时间线（纯内存，不碰磁盘） */
  ipcMain.handle('metrics:recent', (_event, payload = {}) => ({
    ok: true,
    items: metrics.list({ limit: Number(payload?.limit) || 5 }),
  }))

  ipcMain.handle('changeset:diff', (_event, payload = {}) => ({
    ok: true,
    diff: payload.taskId === undefined ? changesetDiff.latest({ sessionId: String(payload.sessionId ?? '') })
      : changesetDiff.forTask(typeof payload.taskId === 'string' && /^task_[a-z0-9_]+$/i.test(payload.taskId) ? task.get(payload.taskId) : null, payload.sessionId),
  }))

  /* ── 凭证库状态（**不返回值**）──────────────────────────── */

  ipcMain.handle('credentials:status', () => ({ ok: true, status: credentials.status() }))
}

module.exports = { register }
