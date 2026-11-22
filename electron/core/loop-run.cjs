/*
 * 一次运行的外壳：任务 + 改动事务 + 收尾（AG-011/AG-035/AG-040）
 *
 * 从 `loop.cjs` 搬出来（那边 AG-040 加预算后贴到 343 行）。分工：这里管「一次运行
 * 的**开始与结束**」（建/复用任务、开事务、定状态），`loop.cjs` 只管中间那段循环。
 */

const log = require('./log.cjs')
const life = require('./lifecycle.cjs')
const taskCore = require('./task.cjs')
const taskResume = require('./task-resume.cjs')
const taskRegen = require('./task-regen.cjs')
const changeset = require('./changeset.cjs')
const budget = require('./budget.cjs')
/* P0-3：归属判定只有一处（哪条接回 / 新建）—— 见文件头 */
const taskAttribution = require('./task-attribution.cjs')
const taskNotes = require('./task-notes.cjs')
const gateDenied = require('./gate-denied.cjs')
/* 「下一步是哪条」只有一处判据（认 `[x]`）—— 不在这里写第二份（硬约束 9） */
const taskPlan = require('./task-plan.cjs')

/**
 * 跑一轮完整的活。
 *
 * @param {object} options 见 loop.cjs 的 runLoop
 */
async function run(options) {
  /* 一次运行 = 一条任务 + 一个文件改动事务：任务答「干什么、到哪一步」，
     事务答「改了哪些文件、怎么整批撤」。都不进会话文件（会话是聊天记录）。 */
  const goal = String(options.goal ?? '')
  const sessionId = options.sessionId ?? ''
  /* 测试证据通道：只有显式请求才建（正式 Harbor 为 null，一条都不采） */
  const evidenceSink = options.captureEvidence === true ? [] : null
  /* Internal handoffs are not new human turns and cannot erase an approval denial. */
  if (options.collabSubStep !== true) gateDenied.allow(sessionId)

  /* AG-011：能恢复就复用原任务（steps / plan / changedFiles 得留着，否则
     「不重复已完成步骤」无从谈起）；其余情况新建一条。 */
  /*
   * ★ P0-3（2026-10-23）：归属判定**一次就做完**。
   *
   * 以前这里自己算 `continueIntent`、再照 `activeForSession` 写一遍 `attached`，
   * 而 `chat-run` 生成任务提示时用的是**第三个**判断（`payload.taskId`）——
   * 同一个问题被决定了三次，于是提示里说「你在做 A」、台账里落的却是 B。
   *
   * 现在：`attribution` 由调用方判好传进来（`chat-run` 判一次，提示与台账共用同一份）；
   * 没传就当场判一次（`loop.run` 还有别的调用方：自检、定时任务）。
   * `openForRun` 只认这份结论，不再自己判。
   */
  const decided =
    options.attribution ??
    taskAttribution.decide({
      resumeTaskId: options.resumeTaskId,
      sessionId,
      goal,
    })
  /*
   * 重新生成（新功能）：渲染层带了 `regenerateOf`（被替代那条回答的磁盘 key）。
   * 只有「重做的是最后一轮」才认（regenerateLast）—— 只有那时「本会话最近
   * 一条任务」才一定属于被重做的那一轮；更早轮次对不上，宁可不关联也不连错。
   */
  const regenerating = Boolean(options.regenerateOf) && options.regenerateLast === true
  const prevTask = regenerating ? taskRegen.previousForSession(sessionId) : null
  const carry = prevTask ? budget.carryOf(prevTask) : null

  const task = taskResume.openForRun({
    ...options,
    goal,
    sessionId,
    attribution: decided,
    regenerateFrom: prevTask?.id ?? '',
    budgetCarry: carry,
  })
  /* 旧台账 / 旧改动事务盖「被替代」标记（事务本体不自动撤 —— 审查面板手动整批回滚） */
  if (prevTask) {
    const linked = taskRegen.link(prevTask, task.id)
    if (linked.changeSetId) {
      log.info(
        `重新生成：旧改动事务 ${linked.changeSetId} 已隔离（被 ${task.id} 替代，不自动回滚）`,
      )
    }
  }
  const session = changeset.begin({ taskId: task.id, sessionId, title: task.title })
  const changeSetId = session.ok ? session.id : ''

  /*
   * AG-043：复用旧任务 + 这轮的话不是「继续」→ 记一次「用户改方向」。
   *
   * 判据放在这里而不是提示层：只有在这一刻才能确定「是接着做、而且说了新东西」。
   * 记下来有两个用处：提示里要提醒模型别重做已完成步骤；复盘时看得见用户改过什么。
   * ★ P0-3：`resumed` 直接取归属判定的结论（`decided.kind === 'resume'`）——
   *   以前这里再拼一个「有没有接回」的布尔量，那是同一件事的第二种写法。
   */
  const resumed = decided.kind === 'resume'
  if (resumed && !decided.continueIntent) {
    try {
      taskNotes.addSteering(task.id, goal)
    } catch (error) {
      log.warn(`记用户改动失败：${error instanceof Error ? error.message : error}`)
    }
  }

  /*
   * AG-042：控制台那两个数字在这里数 —— 不改别的模块。
   *
   * ★ token **每轮结束就写一次**（`turn_end` 事件自带本轮累计 usage）。
   *   初版只在 run 结束时写一次，真机上一个跑了 6 分半的任务，控制台上
   *   Token 一直显示「—」—— 因为它还没跑完。长任务恰恰是最需要看用量的时候。
   *   注意 base 要在**开始前**取：写进去的是 base + 本轮累计（不是每轮往上加）。
   */
  const baseUsage = usageBase(taskCore.get(task.id))
  /*
   * 轮数基线：「预算不重置」的另一半（另一半在 budget.carryOf）。
   * 重新生成 → 从旧任务接着数（carry.steps）；接管 / 恢复 → 从本任务已有的接着数。
   */
  const turnsBase = Math.max(Number(task.turns) || 0, Number(carry?.steps) || 0)
  const counters = { retries: 0 }
  const countingEmit = (event) => {
    if (event?.type === 'agent.retrying') counters.retries += 1
    if (event?.type === 'turn_end') {
      try {
        /* AG-044：合计之外把「入 / 出」也记上（口径见 usagePatch）；轮数也累计（重新生成时从它继承） */
        taskCore.update(task.id, {
          ...usagePatch(baseUsage, event.usage),
          turns: turnsBase + (Number(event.turn) || 0),
        })
      } catch (error) {
        log.warn(`记用量失败：${error instanceof Error ? error.message : error}`)
      }
    }
    options.emit?.(event)
  }
  countingEmit.requestId = options.emit?.requestId
  options.emit?.({ type: 'task', taskId: task.id, changeSetId, goal: task.goal })

  const { runLoop } = require('./loop.cjs')
  /*
   * 经验账本的结束原因（缺口④）。在这里声明、在下面三条路各自赋值：
   *   · 正常返回 → completed
   *   · 撞上限/暂停/截断 → 对应原因
   *   · 抛异常 → aborted（用户停）或 failed（真出错）
   * 不在这里分类，分类的唯一判据是 `experience-causal.outcomeForReason`。
   */
  let endReason = 'completed'
  try {
    const result = await runLoop({ ...options, resumed, sessionId: task.sessionId, taskId: task.id, changeSetId, emit: countingEmit })
    if (options.signal?.aborted) throw new DOMException('aborted', 'AbortError')
    if (changeSetId) changeset.commit(changeSetId, { verified: result.verified ?? null })

    if (result.exhausted || result.paused || (options.structuredOutput === true && result.truncated)) {
      /*
       * 活没干完 → 标成 paused 让它可恢复（AG-012 记下停的时刻）。
       * AG-040：撞预算停下来时额外记「撞的是哪一项」和数字 ——
       * 界面据此显示「已达到本次执行上限」和 [继续][停止][调整预算]。
       * **不是失败**：这是停下来等人做决定。
       *
       * ★ 2026-11-10（第 22 项）：**每条路都要写明停的原因和剩余工作**。
       *   病：原来只有「撞预算」和「转圈」两条会写 `pauseReason`，其余
       *   （用户停止 / 轮数用尽 / 截断）走的是 `: {}` —— 台账里
       *   `pauseReason` 是空串。实测 79 个任务里 9 个 paused、**9 个都空**：
       *   用户只看到「暂停」，不知道是它自己停的还是他按停的，更不知道停在哪一步。
       *   现在按四种来源分别给原因码，并且无论哪条路都把「下一步」写进 `nextAction`
       *   （判据复用 `task-plan.nextActionOf`，不另写一份）。
       */
      const reason = result.budgetHit
        ? budget.pausePatch(result.budgetHit)
        : result.loopHit
          ? {
              /* AG-041：转圈转到交给人 —— 和撞预算一样是「停下来等决定」，不是失败 */
              pauseReason: 'loop',
              pauseDetail: result.loopHit.kind,
              loopHit: {
                kind: result.loopHit.kind,
                period: result.loopHit.period ?? 1,
                count: result.loopHit.count ?? 0,
                samples: result.loopHit.samples ?? [],
              },
            }
          : result.paused
            /* 用户按了暂停（或进程中断）—— 不是它自己停的，如实区分 */
            ? { pauseReason: 'user' }
            : result.truncated
              /* 结构化输出被截断：这次的内容不完整 */
              ? { pauseReason: 'truncated' }
              /* 轮数用尽：它自己撞到「连续调用工具太多次」的上限 */
              : { pauseReason: 'turn_limit' }
      const current = taskCore.get(task.id)
      const nextAction = taskPlan.nextActionOf(current?.plan)
      /* ★ 账本结束原因 = 这条链已经判好的 `pauseReason`（不另写第二份判据） */
      endReason = String(reason.pauseReason ?? 'paused')
      taskCore.update(task.id, {
        status: 'paused',
        pausedAt: Date.now(),
        ...(nextAction ? { nextAction } : {}),
        ...reason,
      })
    } else {
      /*
       * ★ 2026-11-11（第 21 项）：**正常收尾也把「怎么结束的」记下来**。
       *
       * 以前这里只写 status / result。于是复盘「为什么这一轮只做完前几项」时，
       * 台账里除了「completed」什么都查不到 —— 撞预算、转圈、模型自己停下、
       * 计划还剩几项没勾，全靠人回忆（第 21 项那次复盘就卡在这里）。
       * 现在把结束路径、轮数、剩余计划项数一起落进台账，**下一次能直接定位**。
       */
      const doneTask = taskCore.get(task.id)
      const openCount = taskPlan.progressOf(doneTask?.plan).total - taskPlan.progressOf(doneTask?.plan).done
      taskCore.finish(task.id, { status: 'completed', result: result.content ?? '' })
      taskCore.update(task.id, {
        endPath: 'completed',
        endTurns: Number(result.turns) || 0,
        ...(openCount > 0 ? { openPlanItems: openCount } : {}),
      })
    }

    /* AG-042：收尾再写一次（token 用同一个 base 算，不是往上加） */
    try {
      taskCore.update(task.id, { ...usagePatch(baseUsage, result.usage), retries: counters.retries })
    } catch (error) {
      log.warn(`记用量失败：${error instanceof Error ? error.message : error}`)
    }

    /* ★ 证据随结果返回（数组是引用：finally 里的 push 在这里读得到） */
    /* ★ 不开测试门禁时**不加这个字段**：正式 Harbor 的返回值里不该出现测试诊断字段 */
    return { ...result, taskId: task.id, changeSetId, ...(evidenceSink ? { evidence: evidenceSink } : {}) }
  } catch (error) {
    /* 中断/报错都算「没干完」—— 任务留着可恢复，事务不提交（还能整批撤） */
    const aborted = error instanceof Error && error.name === 'AbortError'
    /* ★ 账本结束原因：用户停 = aborted，真出错 = failed（两者分开记） */
    endReason = aborted ? 'aborted' : 'failed'
    life.mark(aborted ? 'cancelled' : 'failed', traceKey(options))
    if (aborted) taskCore.update(task.id, { status: 'paused', pausedAt: Date.now(), pauseReason: 'user' })
    else {
      taskCore.fail(task.id, error instanceof Error ? error.message : String(error))
      log.warn(`任务没跑完：${error instanceof Error ? error.message : error}`)
    }
    throw error
  } finally {
    /*
     * ★ 经验账本的**真实出口**（正常结束 / 停止 / 暂停 / 超时 / 轮数耗尽 / 截断 / 异常都走这里）。
     *   · 必须传**结构化结束原因**，否则「正常跑完但没修完」会被冒充成「被中断」。
     *   · `taskId` 只当诊断元数据（账本主键**不含它**，见 `experience-ledger.turnKeyOf`）。
     *   · `evidenceSink` 在清账**之前**采快照（见 `experience-causal.finishRequest` 文件头）。
     *   · 失败不抛：收尾自己挂了不能盖住原本的返回值 / 异常。
     */
    try {
      require('./experience-causal.cjs').finishRequest({
        sessionId: String(options.sessionId ?? ''),
        taskId: String(task.id ?? ''),
        reason: endReason,
        /* ★ 清账**之前**在这里采快照（见 experience-causal.finishRequest 的文件头） */
        evidenceSink,
      })
    } catch (err) {
      log.warn(`经验账本收尾失败（不影响结果）：${err instanceof Error ? err.message : err}`)
    }
  }
}

/**
 * 台账里的用量基线：这次 run **开始前**已经记了多少（AG-044）。
 *
 * ★ 为什么要在开始前取：`turn_end` 的 usage 是**这次 run 的累计**，不是每轮的增量，
 *   所以写进去的必须是 `base + 本轮累计`，而不是每轮往上加。
 *   任务恢复（接着做）时 base > 0，得从它接着算 —— 从 0 重算的话，
 *   每「继续」一次就把之前的用量抹掉一次（AG-042 用的是同一套算法）。
 * 老任务没有 tokensIn / tokensOut（AG-044 之前建的）→ 当 0 看，界面只显示总数。
 */
function usageBase(record) {
  const keep = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0)
  return {
    tokens: keep(record?.tokens),
    input: keep(record?.tokensIn),
    output: keep(record?.tokensOut),
  }
}

/**
 * 一条 usage → 要写进台账的三个数（合计 + 入 + 出）。
 *
 * 入 / 出（AG-044）取自上游的 `prompt_tokens` / `completion_tokens` ——
 * 形状由 `budget.usageParts` 一处认（别在这儿再写一遍字段名）。
 */
function usagePatch(base, usage) {
  const parts = budget.usageParts(usage)
  return {
    tokens: base.tokens + parts.total,
    tokensIn: base.input + parts.input,
    tokensOut: base.output + parts.output,
  }
}

/** 状态事件的 key（和 loop.cjs 里那份同一个规则：谁发起请求谁定 key） */
function traceKey(options) {
  return (typeof options.traceId === 'string' && options.traceId) || options.taskId || ''
}

module.exports = { run }
