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
const identity = require('./experience-identity.cjs')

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
 * 临时目录段的起点 —— 判据已搬到 `experience-identity.cjs`（那边与身份键同一处）。
 * 这里保留一个转发，是为了既有自检与调用点一行都不改。
 */
const TEMP_AT = identity.TEMP_AT

/** 路径 → 归并用的目标形态（实现在 identity，这里只转发） */
const normTarget = identity.normTarget

/**
 * **聚类键**（界面降噪用）。实现在 `experience-identity.clusterKeyOf` ——
 * 与 `identityKeyOf`（写入去重/合并用）**同一模块、分别定义**：
 *
 *   · 这个键只影响**看**（分组、降噪、排序），绝不据此破坏性合并证据。
 *   · 破坏性合并一律走 `identityKeyOf`（带结构化错误指纹，更严格）。
 *
 * 第一阶段把两者合成一个键，导致「同一条 npm test 里两个用例失败」被当成
 * 同一根因合并 —— 那正是第二阶段验收要修的第 3 条。
 *
 * @param {{ scope?: string, projectId?: string, sessionId?: string, tool?: string,
 *           category?: string, reasonCode?: string, target?: string,
 *           text?: string, triggerText?: string }} item
 */
function groupKeyOf(item) {
  return identity.clusterKeyOf(item)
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
 * @param {{ now?: number, windowMs?: number, duplicateOf?: string, conflictWith?: object[] }} [ctx]
 *   `duplicateOf` 由 `triage()` 填（组内更早那条的 id）。
 *   `conflictWith` = 同组里**做法与它互斥**的条目（第二阶段新增；比旧的布尔更准）。
 * @returns {{ cls: string, why: string }}
 */
function classOf(item, ctx = {}) {
  const status = String(item?.status ?? '')
  /*
   * 只有 candidate 参与「要不要人管」的分流。verified / suspended 是**已有结论**的
   * 条目，它们的去处由状态机与审批决定，这里不重新分类（也不许悄悄改）。
   */
  if (status !== schema.STATUS.CANDIDATE) return { cls: '', why: '' }

  /*
   * ★ **冲突必须优先于重复**（第二阶段验收第 5 条）：
   *   旧顺序是先判 duplicate —— 于是「同组里已有一条 verified、而这条候选的
   *   做法跟它不一样」被归成「普通重复」，用户看到的是「已经有一条了」，
   *   而真正的问题是**两套互斥做法并存、该用哪一个得人定**。那条待办被彻底藏掉了。
   */
  const conflicts = Array.isArray(ctx.conflictWith) ? ctx.conflictWith : []
  if (conflicts.length > 0) {
    const one = conflicts[0]
    const why = identity.conflictOf(item, one) || '与一条已验证的经验做法不一致'
    return {
      cls: CLASS.NEEDS_USER,
      why: `${why}（与 ${String(one?.id ?? '另一条')} 冲突），需要你决定用哪一个`,
    }
  }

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
  if (risky) {
    /*
     * ★ 「涉及用户决定」**不等于**「要麻烦用户」：没有明确做法的，批了也注入不了
     *   （`experience-approve` 会回 needs_action）。那种只观察 —— 这就是「用户只说
     *   一句『不对』不产生待审规则」的落点。
     */
    if (hasAction(item)) {
      return { cls: CLASS.NEEDS_USER, why: '涉及用户偏好或安全边界，系统已有建议做法' }
    }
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

  /*
   * 每组：谁代表、组里哪些条目**做法与别人互斥**（第二阶段改成按做法判，不再只看
   * 「组里有没有 verified」—— 那是布尔粗判，两条 verified 做法冲突时反而判不出来）。
   */
  const info = new Map()
  for (const [key, members] of groups) {
    const sorted = [...members].sort(
      (a, b) => Number(a?.createdAt ?? 0) - Number(b?.createdAt ?? 0) || String(a?.id).localeCompare(String(b?.id)),
    )
    /*
     * ★ 代表**优先取已验证的那条**（第二阶段验收抓到）：旧代码直接取 `sorted[0]`，
     *   于是「已生效的经验 + 后来的同根因候选」里，候选可能因为 id 字母序排前面
     *   而当上代表 → 界面把**已验证**的那条显示成「重复」、把候选显示成「自动验证中」。
     *   语义上代表应是「这组里最有结论的那条」。
     */
    const lead = sorted.find((item) => String(item?.status) === schema.STATUS.VERIFIED) ?? sorted[0]
    /* 组内两两比一次：只能跟**已有结论**的条目冲突（verified），候选之间比不出对错 */
    const concluded = members.filter((item) => String(item?.status) === schema.STATUS.VERIFIED)
    const conflictsOf = (item) =>
      concluded.filter((other) => other !== item && identity.conflictOf(item, other))
    info.set(key, {
      lead,
      size: sorted.length,
      conflictsOf,
      /* 组内是否「有冲突」—— 整个组只算**一件**用户事项（角标口径） */
      conflicted: concluded.some((one) => concluded.some((other) => one !== other && identity.conflictOf(one, other)))
        || members.some((item) => String(item?.status) === schema.STATUS.CANDIDATE && conflictsOf(item).length > 0),
    })
  }

  const out = list.map((item) => {
    const key = groupKeyOf(item)
    const group = info.get(key)
    const isLead = group?.lead === item
    /* 与组内**已生效**条目做法互斥的那些（冲突优先于重复，见 classOf） */
    const conflictWith = group?.conflictsOf(item) ?? []
    const { cls, why } = classOf(item, {
      now: options.now,
      windowMs: options.windowMs,
      duplicateOf: isLead ? '' : String(group?.lead?.id ?? ''),
      conflictWith,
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
        /** 与哪几条已生效的经验做法互斥（界面要能说清「跟谁冲突」） */
        conflictWith: conflictWith.map((one) => String(one?.id ?? '')),
        /** 整个组是否有冲突 —— 角标按组算，一个组只算一件用户事项 */
        groupConflicted: Boolean(group?.conflicted),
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
    /**
     * ★ 「已验证并生效」**只算当前真的能注入的**（第二阶段第 9 条）。
     *   验证器换代后，旧的系统验证条目 status 仍是 verified，但它们已经不进提示了 ——
     *   把它们算进「生效中」等于对用户撒谎。它们单列在 `reverify`。
     */
    verified: list.filter((item) => schema.injectable(item)).length,
    /** ★ 「待重新验证」：status=verified 但那次验证已不作数（验证器版本变了） */
    reverify: list.filter((item) => schema.needsReverify(item)).length,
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
