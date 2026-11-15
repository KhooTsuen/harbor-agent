/**
 * 经验库**一次性迁移**（候选归并与人工待办降噪）
 *
 * 旧去重键含「整份输出前 240 字」，同一根因每出现一次就多一条候选（Dev 实测 660 条
 * 里 643 条是候选、138 条其实是同一件事）。三件事顺序不可换：归并 → 归档 → 记账（幂等）。
 *
 * 六条硬纪律：先备份（失败即中止）／绝不丢 verified／批准·验证·反例·history 全保留／
 * 失败不动原文件／幂等／可追溯。⚠️ 不 require electron。
 */
const fs = require('node:fs')
const crypto = require('node:crypto')
const path = require('node:path')
const log = require('./log.cjs')
const schema = require('./experience-schema.cjs')
const triage = require('./experience-triage.cjs')
const storeFile = require('./experience-store-file.cjs')
const meta = require('./experience-meta.cjs')
const archiver = require('./experience-archive.cjs')
const identity = require('./experience-identity.cjs')

/** 迁移版本 —— 加一条新规矩就 +1，旧版本会再跑一次增量 */
const MIGRATION_VERSION = 1
/** 标记写在经验库文件头（与 items 同级，不污染条目形状）—— 常量定义在 experience-meta */
const MARK_KEY = meta.MARK_KEY

function archivePath() {
  return archiver.filePath()
}

/**
 * 这批归档的**确定性批次 id**。
 *
 * 由「这批条目 id 排序 + 原因」算出，不含时间：迁移中途失败再重试时，
 * 同一批条目会算出同一个 id → `archive()` 认出「这批写过了」→ 不重复追加。
 * 这正是「归档成功、活跃库落盘失败」那种半完成状态能安全重试的前提。
 */
function batchIdOf(items, reason) {
  const ids = (Array.isArray(items) ? items : [])
    .map((item) => String(item?.id ?? ''))
    .filter(Boolean)
    .sort()
  const digest = crypto
    .createHash('sha1')
    .update(`${reason}|${ids.join(',')}`)
    .digest('hex')
    .slice(0, 12)
  return `stage${MIGRATION_VERSION}-${digest}`
}

/** 备份原文件（返回备份路径；原文件不存在返回空串，不算失败） */
function backup(file, stamp) {
  if (!fs.existsSync(file)) return ''
  const dest = `${file}.bak-${stamp}`
  fs.copyFileSync(file, dest)
  /* 复核：大小必须一致，否则等于没有退路 */
  if (fs.statSync(dest).size !== fs.statSync(file).size) {
    throw new Error(`备份大小不一致：${dest}`)
  }
  return dest
}

/** 归档：**复用 experience-archive 那一份**（格式与成功/失败契约只有一处真相源） */
function archive(items, reason, batchId) {
  return archiver.archive(items, reason, batchId)
}

/**
 * 两条条目**能不能安全合并** —— 实现在 `experience-identity.conflictOf`
 * （与身份键同一处：都是「这两条是不是同一件事」的判断）。
 * 这里保留转发，迁移与自检的调用点一行都不用改。
 */
const conflictOf = identity.conflictOf

/**
 * 合并两条：留 `lead`，把 `other` 的证据并进去，**不丢任何数组**。
 * 三处修（第二阶段验收）：`reproductions` 求和（旧写法减掉首次，数字偏小）；
 * 去重键按各自形状选（`history` 没有 `opportunityId`，拼 `@at` 会吞掉同毫秒的不同历史）；
 * 调用方必须先用 `conflictOf` 判过 —— 这里不合并冲突条目。
 */
function merge(lead, other) {
  const drain = (key, keyOf) => {
    const bag = [...(lead[key] ?? []), ...(other[key] ?? [])]
    const seen = new Set()
    const kept = []
    for (const entry of bag) {
      const id = keyOf(entry)
      if (seen.has(id)) continue
      seen.add(id)
      kept.push(entry)
    }
    return kept.sort((a, b) => Number(a?.at ?? 0) - Number(b?.at ?? 0))
  }
  /* 验证 / 反例：一次执行机会 + 时刻（同一次机会被记两遍才该去重） */
  const oppKey = (entry) => `${entry?.opportunityId ?? ''}@${entry?.at ?? 0}`
  /* 历史：没有 opportunityId，按「时刻 + 从哪到哪 + 为什么」整条判重 */
  const historyKey = (entry) =>
    `${entry?.at ?? 0}|${entry?.from ?? ''}|${entry?.to ?? ''}|${entry?.why ?? ''}`

  lead.verifications = drain('verifications', oppKey)
  lead.contradictions = drain('contradictions', oppKey)
  lead.history = drain('history', historyKey)
  /* ★ 观察次数求和（不再是「减掉各自的首次」） */
  lead.reproductions = Math.max(1, Number(lead.reproductions ?? 1)) + Math.max(1, Number(other.reproductions ?? 1))
  lead.createdAt = Math.min(Number(lead.createdAt ?? 0) || Infinity, Number(other.createdAt ?? 0) || Infinity)
  /* 做法 / 原因假设：代表没有才补，**不覆盖**已有的 */
  if (!lead.recommendedAction && other.recommendedAction) lead.recommendedAction = other.recommendedAction
  if (!lead.causeHypothesis && other.causeHypothesis) lead.causeHypothesis = other.causeHypothesis
  /* 人工批准：任一方有就保留（批准过的事实不能被归并抹掉） */
  if (!lead.approval && other.approval) lead.approval = other.approval
  /* 注入账：取大的那个 */
  lead.injectedCount = Math.max(Number(lead.injectedCount ?? 0), Number(other.injectedCount ?? 0))
  if (other.lastInjectedAt) {
    lead.lastInjectedAt = Math.max(Number(lead.lastInjectedAt ?? 0), Number(other.lastInjectedAt ?? 0))
  }
  lead.updatedAt = Math.max(Number(lead.updatedAt ?? 0), Number(other.updatedAt ?? 0))
  /*
   * ★ 缺口④：**合并不得降低状态**。宿主在选的时候已经优先取 verified，
   *   这里再兜一道 —— 万一调用方顺序写反了，也不会把 verified 变成 candidate。
   */
  if (
    String(other.status) === schema.STATUS.VERIFIED &&
    String(lead.status) !== schema.STATUS.VERIFIED
  ) {
    lead.status = schema.STATUS.VERIFIED
  }
  /* 验证器身份：宿主没有才补（有就保留自己的 —— 它才是那条验证的出处） */
  if (!lead.validatorId && other.validatorId) lead.validatorId = other.validatorId
  if (!lead.validatorVersion && other.validatorVersion) lead.validatorVersion = other.validatorVersion
  return lead
}

/** 归档用的「没有任何验证证据」判据 */
function noEvidence(item) {
  const verify = Array.isArray(item.verifications) ? item.verifications.length : 0
  const bad = Array.isArray(item.contradictions) ? item.contradictions.length : 0
  return verify === 0 && bad === 0 && !item.approval
}

/**
 * 能不能并进宿主（缺口④：**合并不得降低状态**）。candidate 可并入 verified；
 * verified 绝不可并入 candidate；状态相同的允许（冲突早已被 `conflictOf` 拦下）。
 */
function canAbsorb(host, item) {
  const hostStatus = String(host?.status ?? '')
  const itemStatus = String(item?.status ?? '')
  if (hostStatus === itemStatus) return true
  return hostStatus === schema.STATUS.VERIFIED && itemStatus === schema.STATUS.CANDIDATE
}

/**
 * 跑一次迁移。**幂等**：已迁移过就返回 `skipped`。
 *
 * @param {{ now?: number, force?: boolean }} [options]
 * @returns {{ ok: boolean, skipped?: boolean, error?: string, backup?: string,
 *             merged: number, archived: number, before: number, after: number,
 *             archiveFile?: string }}
 */
function run(options = {}) {
  const now = Number(options.now ?? Date.now())
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const file = storeFile.filePath()
  const result = { ok: false, merged: 0, archived: 0, before: 0, after: 0 }

  if (!fs.existsSync(file)) return { ...result, ok: true, skipped: true, error: '' }

  let data
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    /* 解不开就**不动**（experience-store-file 的 load 已会把坏文件另存一份） */
    return { ...result, ok: false, error: `原文件解不开（${error?.message ?? error}），未改动` }
  }
  const items = Array.isArray(data.items) ? data.items : []
  result.before = items.length

  const mark = meta.readMark(data)
  if (!options.force && meta.isMigrated(data, MIGRATION_VERSION)) {
    return { ...result, ok: true, skipped: true, after: items.length, backup: '' }
  }

  /* ① 备份 —— 失败即中止 */
  let backupFile = ''
  try {
    backupFile = backup(file, stamp)
  } catch (error) {
    return { ...result, ok: false, error: `备份失败，已中止（原文件未改动）：${error?.message ?? error}` }
  }

  try {
    /* ② 归并：按**身份键**分组（严格）—— 分组键只影响「看」，这里要动数据 */
    const groups = new Map()
    for (const item of items) {
      const key = identity.identityKeyOf(item)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(item)
    }

    const kept = []
    const mergedInto = {}
    for (const [, members] of groups) {
      if (members.length === 1) {
        kept.push(members[0])
        continue
      }
      /*
       * 宿主选择（缺口④，顺序不可换）：**verified 必须在前**，而且要在贪心合并
       * **之前**排 —— 旧实现先按 createdAt 排，最老的 candidate 抢到宿主位，
       * `merge(candidate, verified)` 就把人工批准的条目降级吃掉了。
       * 无 verified 时才按最早的那条（createdAt 最小，同刻按 id）。
       */
      const verifiedFirst = [...members].sort(
        (a, b) =>
          Number(b?.status === schema.STATUS.VERIFIED) - Number(a?.status === schema.STATUS.VERIFIED) ||
          Number(a?.createdAt ?? 0) - Number(b?.createdAt ?? 0) ||
          String(a?.id).localeCompare(String(b?.id)),
      )
      /*
       * ★ 分组之后再**按「能不能安全合并」细分**：同一组里可能既有「改成 pnpm」
       *   又有「改成 yarn」—— 那是两套互斥做法，合并后注入哪句全凭运气。
       *   所以贪心地只把「与宿主不冲突」的并进去，冲突的各自留成独立条目。
       */
      const leads = []
      for (const item of verifiedFirst) {
        const host = leads.find((candidate) => !conflictOf(candidate, item) && !conflictOf(item, candidate))
        if (host && canAbsorb(host, item)) {
          merge(host, item)
          mergedInto[String(item.id)] = String(host.id)
          result.merged += 1
        } else {
          leads.push(item)
        }
      }
      kept.push(...leads)
    }

    /* ③ 归档：候选、代表、超窗、无证据 —— 整条移出活跃库 */
    const windowMs = Number(schema.VERIFY_WINDOW_MS)
    const toArchive = []
    const active = []
    for (const item of kept) {
      const isStale =
        item.status === schema.STATUS.CANDIDATE && now - Number(item.createdAt ?? 0) > windowMs
      if (isStale && noEvidence(item)) {
        toArchive.push(item)
        continue
      }
      active.push(item)
    }
    /*
     * ★ 归档（第二阶段验收：**失败必须中止，且重试不重复追加**）
     *   · `batchId` 由这批条目 id 决定 —— 迁移中途失败再重试时同一批算出同一个 id，
     *     已写过就跳过（`skipped:true`），不会重复追加。
     *   · `ok:false` 一律中止：此刻 `persist` 还没调，原文件一个字节都没动。
     */
    const batchId = batchIdOf(toArchive, 'stage1-stale-candidate')
    if (toArchive.length > 0) {
      const res = archive(toArchive, 'stage1-stale-candidate', batchId)
      if (!res.ok) {
        return { ...result, ok: false, error: `归档写入失败，已中止（原文件未改动）：${res.error}` }
      }
      result.archiveFile = res.file
      result.archived = res.skipped ? 0 : toArchive.length
      result.archivedSkipped = res.skipped
    }

    /* ④ 记账 + 落盘（只在全部成功之后写一次） */
    const next = {
      ...data,
      version: Number(data.version) || 1,
      items: active,
      [MARK_KEY]: {
        version: MIGRATION_VERSION,
        at: now,
        stamp,
        before: result.before,
        after: active.length,
        merged: result.merged,
        archived: result.archived,
        mergedInto,
        backup: backupFile,
        archiveFile: result.archiveFile ?? '',
        batchId,
      },
    }
    storeFile.persist(next)
    result.ok = true
    result.after = active.length
    result.backup = backupFile
    log.info(
      `经验迁移完成：${result.before} → ${active.length} 条（归并 ${result.merged}、归档 ${result.archived}）；备份 ${path.basename(backupFile || '无')}`,
    )
    return result
  } catch (error) {
    /* 任一步失败：原文件**一个字节都没动**（persist 还没调） */
    return { ...result, ok: false, error: `迁移失败，原文件未改动：${error?.message ?? error}` }
  }
}

module.exports = { MIGRATION_VERSION, MARK_KEY, run, archivePath, batchIdOf, conflictOf, merge, noEvidence }
