/**
 * 经验分流 —— **「这条要不要用户管」的唯一真相源**
 *
 * ── 为什么要有这一层 ─────────────────────────────────────────────
 *
 * 原来设置页把 `status === 'candidate'` 直接当成「等你处理」：库统计、角标、
 * 列表筛选三处都这么算。于是 Dev 库里 643 条候选全被说成「等你处理」，
 * 而其中 590 条早已过了 48 小时验证窗口、621 条压根有可信验证器 ——
 * 用户一条都不需要真的决定。
 *
 * `candidate` 是**生命周期状态**（能不能注入），「要不要用户管」是**管理视图的
 * 派生分类**（用户的活）。两件事挤在一个字段里，就得到「643 条待办的幻觉」。
 *
 * ── 五类，判据只在此处 ──────────────────────────────────────────
 *
 *   duplicate    同组里已经有更早的那条 —— 它是同一个根因的第 N 次复现
 *   stale        超过验证窗口，不再有资格等验证 —— 退出活跃待办，留档可查
 *   needs_user   涉及用户偏好 / 安全边界 / 跨项目永久行为 / 已有经验冲突，
 *                **且系统已有可供判断的明确做法** —— 这才是真要人拍的
 *   auto_verify  低风险类别 + 有可信验证器 + 仍在窗口内 —— 系统自己接着验
 *   observe_only 剩下的：没验证器、或类别不在自动升级白名单、或涉及用户决定
 *                却没有明确做法 —— 只记着看，不打扰人
 *
 * 判定顺序就是上面这个顺序（先排重复，再排过期，再判人，再判自动，最后兜底）。
 * 顺序本身是判据的一部分：一条超窗的候选不该还去走 auto_verify。
 *
 * ── 三条边界（本模块**不**碰）──────────────────────────────────
 *
 *   · **不改任何状态**。分流是只读推导，`status` 仍由状态机管；
 *     `candidate` 依然永不注入（`schema.INJECTABLE` 只含 verified）。
 *   · **不新增生命周期**。五类是视图分类，不写进 `item.status`。
 *   · **不猜**。缺字段就如实归到 `observe_only`，不因为「像」就升成 needs_user。
 *
 * ⚠️ 本模块不 require electron、不读盘 —— 自检与前端契约都能直接跑。
 */
const schema = require('./experience-schema.cjs')
const verifier = require('./experience-verify.cjs')
const text = require('./experience-text.cjs')

/** 五类 —— 别在别处写字面量 */
const CLASS = {
  AUTO_VERIFY: 'auto_verify',
  OBSERVE_ONLY: 'observe_only',
  NEEDS_USER: 'needs_user',
  STALE: 'stale',
  DUPLICATE: 'duplicate',
}
const CLASSES = Object.values(CLASS)

/**
 * 必须由人决定的类别（`schema.AUTO_PROMOTE_CATEGORIES` 的反面）：
 * 用户偏好、权限边界、外部阻塞 —— 「该怎么做才对」只有人能定。
 */
const USER_DECISION_CATEGORIES = new Set(['user_correction', 'permission', 'external_blocked'])

/**
 * 临时目录段的起点。目标路径里这段之后的内容每次都不一样（`tmp/x1/out.txt`、
 * `Temp/a8f3.log`），拿它当身份会让同一件事变成几百条。
 *
 * ⚠️ 只在**路径段**上归并，不做字符串模糊匹配 —— 不同项目的同名文件必须仍是两条
 * （那是自检 `195` 的既有断言）。
 */
const TEMP_AT = /[\\/](?:tmp|temp|\.tmp)[\\/]|[\\/]AppData[\\/]Local[\\/]Temp[\\/]/i

/** 路径 → 归并用的目标形态：统一分隔符、小写、抹掉临时段之后的部分 */
function normTarget(target) {
  const raw = String(target ?? '')
    .replace(/\\/g, '/')
    .trim()
    .toLowerCase()
  if (!raw) return ''
  const hit = raw.search(TEMP_AT)
  return hit >= 0 ? `${raw.slice(0, hit)}/<tmp>` : raw
}

/**
 * 组键：**同一个根因**的判定。**写入去重与视图归并共用这一个函数**
 * （硬约束 9：`candidateKey` 直接调它，别在 store 里再拼一份）。
 *
 * 有工具 + 有目标时**不吃文本**：那段文本是「整份输出的前 240 字」，文件名、堆栈、
 * 日志前缀一变就换一个键 —— 这正是 643 条候选彼此独立的原因。工具 + 类别 +
 * 原因码 + 目标已足以定义同一件事；文本留给相似度打分（`experience-match`）。
 *
 * ★ **没有工具或没有目标时必须退回吃文本**（真实数据踩到）：`user_correction`
 *   这类观察没有 tool、target 也可能相同，三条不同的事全靠文本区分 ——
 *   无条件丢文本会把它们误归成一组，等于把三件事说成一件。
 *
 * 作用域进键：甲项目的 `npm test` 与乙项目的不是一件事（自检 195 的既有断言）。
 *
 * @param {{ scope?: string, projectId?: string, sessionId?: string, tool?: string,
 *           category?: string, reasonCode?: string, target?: string,
 *           text?: string, triggerText?: string }} item
 */
function groupKeyOf(item) {
  const scope = String(item?.scope ?? 'global')
  const scopeKey =
    scope === 'project'
      ? `project:${String(item?.projectId ?? '')}`
      : scope === 'session'
        ? `session:${String(item?.sessionId ?? '')}`
        : 'global'
  const tool = String(item?.tool ?? '')
  const target = normTarget(item?.target)
  const parts = [scopeKey, tool, String(item?.category ?? ''), String(item?.reasonCode ?? ''), target]
  /* 特征不足 → 退回归一化文本（`triggerText` 是落盘字段，`text` 是特征字段） */
  if (!tool || !target) parts.push(text.normalizeText(String(item?.text ?? item?.triggerText ?? '')))
  return parts.join('|')
}

/** 这个工具有没有可信验证器（问 `experience-verify`，不另立一张表） */
function hasVerifier(tool) {
  try {
    return Boolean(verifier.verifierFor(String(tool ?? '')))
  } catch {
    /* 查表本身出问题 → 当作没有验证器（保守：不自动升级） */
    return false
  }
}

/** 有没有一条能注入进去的做法（`experience-approve` 的 `needs_action` 同源判据） */
function hasAction(item) {
  return Boolean(String(item?.recommendedAction ?? '').trim())
}

/**
 * 一条经验属于哪一类。
 *
 * @param {object} item 经验条目
 * @param {{ now?: number, windowMs?: number, duplicateOf?: string, conflicted?: boolean }} [ctx]
 *   `duplicateOf` 由 `triage()` 填（组内更早那条的 id）。
 *   `conflicted` = 同一组里已经有 `verified`，而这条又是失败观察 —— 需要人判谁对。
 * @returns {{ cls: string, why: string }}
 */
function classOf(item, ctx = {}) {
  const status = String(item?.status ?? '')
  /*
   * 只有 candidate 参与「要不要人管」的分流。verified / suspended 是**已有结论**的
   * 条目，它们的去处由状态机与审批决定，这里不重新分类（也不许悄悄改）。
   */
  if (status !== schema.STATUS.CANDIDATE) return { cls: '', why: '' }

  if (ctx.duplicateOf) {
    return { cls: CLASS.DUPLICATE, why: `同一根因已有一条更早的记录（${ctx.duplicateOf}）` }
  }

  const now = Number(ctx.now ?? Date.now())
  const windowMs = Number(ctx.windowMs ?? schema.VERIFY_WINDOW_MS)
  const age = now - Number(item?.createdAt ?? 0)
  if (windowMs > 0 && age > windowMs) {
    const hours = Math.round(windowMs / 3600000)
    return { cls: CLASS.STALE, why: `超过 ${hours} 小时验证窗口，不再等验证` }
  }

  const category = String(item?.category ?? '')
  const risky = USER_DECISION_CATEGORIES.has(category) || String(item?.risk ?? '') === 'high'
  if (risky || ctx.conflicted) {
    /*
     * ★ 「涉及用户决定」**不等于**「要麻烦用户」：没有明确做法的，批了也注入不了
     *   （`experience-approve` 会回 needs_action）。那种只观察 —— 这就是「用户只说
     *   一句『不对』不产生待审规则」的落点。
     */
    if (risky && hasAction(item)) {
      return { cls: CLASS.NEEDS_USER, why: '涉及用户偏好或安全边界，系统已有建议做法' }
    }
    if (ctx.conflicted) return { cls: CLASS.NEEDS_USER, why: '与一条已验证的经验冲突，需要人判断' }
    return { cls: CLASS.OBSERVE_ONLY, why: '涉及用户决定，但还没有明确做法 —— 先观察' }
  }

  if (hasVerifier(item?.tool) && schema.AUTO_PROMOTE_CATEGORIES.has(category)) {
    return { cls: CLASS.AUTO_VERIFY, why: '有可信验证器，系统会自己接着验' }
  }

  return {
    cls: CLASS.OBSERVE_ONLY,
    why: hasVerifier(item?.tool) ? '有验证器，但类别不自动升级' : '没有可信验证器，只能先观察',
  }
}

/**
 * 整库分流：给每条挂上 `triage`（分类、理由、组键、同组条数、代表 id）。
 *
 * 组代表 = **组内最早的那条**（`createdAt` 最小，同刻按 id 排）。其余是 duplicate。
 * 代表自己再走 `classOf` 的其余判据 —— 所以「138 条同一根因」只会留下 1 条待办。
 *
 * @param {object[]} items
 * @param {{ now?: number, windowMs?: number }} [options]
 * @returns {{ items: object[], summary: object }}
 */
function triage(items, options = {}) {
  const list = Array.isArray(items) ? items : []
  const groups = new Map()
  for (const item of list) {
    const key = groupKeyOf(item)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(item)
  }

  /* 每组：谁代表、组里有没有已验证的（冲突判定用） */
  const info = new Map()
  for (const [key, members] of groups) {
    const sorted = [...members].sort(
      (a, b) => Number(a?.createdAt ?? 0) - Number(b?.createdAt ?? 0) || String(a?.id).localeCompare(String(b?.id)),
    )
    info.set(key, {
      lead: sorted[0],
      size: sorted.length,
      verified: members.some((item) => String(item?.status) === schema.STATUS.VERIFIED),
    })
  }

  const out = list.map((item) => {
    const key = groupKeyOf(item)
    const group = info.get(key)
    const isLead = group?.lead === item
    const conflicted =
      Boolean(group?.verified) &&
      String(item?.status) === schema.STATUS.CANDIDATE &&
      !isLead
    const { cls, why } = classOf(item, {
      now: options.now,
      windowMs: options.windowMs,
      duplicateOf: isLead ? '' : String(group?.lead?.id ?? ''),
      conflicted,
    })
    return {
      ...item,
      triage: {
        cls,
        why,
        groupKey: key,
        groupSize: group?.size ?? 1,
        /** 组代表 = 这一组真正的「一条待办」 */
        lead: isLead,
      },
    }
  })

  return { items: out, summary: summaryOf(out) }
}

/**
 * 面向普通用户的汇总。**角标只认 `needsUser`** —— 它才是「用户要动手」的数量。
 *
 * 空库返回全 0（不是 null）：界面直接显示「还没有」，不必分清「没读到」与「没有」。
 */
function summaryOf(items) {
  const list = Array.isArray(items) ? items : []
  const count = (cls) => list.filter((item) => item?.triage?.cls === cls).length
  const groups = new Set(
    list.filter((item) => item?.triage?.cls === CLASS.NEEDS_USER).map((item) => item?.triage?.groupKey),
  )
  return {
    /** 观察记录：系统记着看，不指望用户 */
    observing: count(CLASS.OBSERVE_ONLY),
    /** 自动验证中 */
    autoVerifying: count(CLASS.AUTO_VERIFY),
    /** 已经验证、正在生效（不看候选分流） */
    verified: list.filter((item) => String(item?.status) === schema.STATUS.VERIFIED).length,
    /** 已归档：过期 + 重复 */
    archived: count(CLASS.STALE) + count(CLASS.DUPLICATE),
    /** ★ 真正需要用户决定的（按**组**算，同一根因只算一条活） */
    needsUser: groups.size,
    /** 需要用户决定的**原始条数**（诊断用，界面不显示成「待办」） */
    needsUserItems: count(CLASS.NEEDS_USER),
    total: list.length,
  }
}

module.exports = {
  CLASS,
  CLASSES,
  USER_DECISION_CATEGORIES,
  normTarget,
  groupKeyOf,
  hasVerifier,
  hasAction,
  classOf,
  triage,
  summaryOf,
}
