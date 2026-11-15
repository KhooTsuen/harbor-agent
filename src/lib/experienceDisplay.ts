import type { ExperienceItem, ExperienceStatus, ExperienceTriage } from '@/types/experience'

/* ══════════════════════════════════════════════════════════════
   经验页的**显示口径**（文案 / 语义色 / 一行摘要）

   为什么单独一个文件：`ExperienceTab.tsx` 已经 260+ 行、贴 300 红线，
   而这里全是「同一个状态怎么称呼、用什么颜色、一行里说哪几句」——
   下一次加筛选维度（类别 / 领域）也该长在这里，不该把组件继续撑大。

   ★ 这里**没有任何判据**：能不能注入、能不能批准都由主进程算好
     （`injectable` / `pending` / `blockedReason`）。这里只做显示。
   ══════════════════════════════════════════════════════════════ */

export const STATUS_LABEL: Record<ExperienceStatus, string> = {
  candidate: '待处理',
  verified: '生效中',
  suspended: '已停止',
  rejected: '已驳回',
  deprecated: '已废弃',
}

export const STATUS_COLOR: Record<
  ExperienceStatus,
  'waiting' | 'completed' | 'warning' | 'failed' | 'neutral'
> = {
  candidate: 'waiting',
  verified: 'completed',
  suspended: 'warning',
  rejected: 'neutral',
  deprecated: 'neutral',
}

export type Filter =
  'needs_user' | 'observe' | 'auto' | 'verified' | 'reverify' | 'suspended' | 'all'

/**
 * 筛选档位。
 *
 * ★ 第一阶段重排：**第一档是「需要你决定」**（真的要做的事），
 *   「观察记录 / 自动验证中」是系统自己的活，放后面；已归档的在「全部」里看。
 *   以前第一档叫「待处理」但口径是 `status === candidate` —— 643 条候选全堆在那儿。
 */
export const FILTERS: Array<{ id: Filter; label: string }> = [
  { id: 'needs_user', label: '需要你决定' },
  { id: 'auto', label: '自动验证中' },
  { id: 'observe', label: '观察记录' },
  { id: 'verified', label: '生效中' },
  { id: 'reverify', label: '待重新验证' },
  { id: 'suspended', label: '已停止' },
  { id: 'all', label: '全部' },
]

/** 五类分流各叫什么（诊断/历史视图里显示） */
export const TRIAGE_LABEL: Record<ExperienceTriage, string> = {
  needs_user: '需要你决定',
  auto_verify: '自动验证中',
  observe_only: '观察记录',
  stale: '已过期',
  duplicate: '同一根因',
}

/** 五类的语气色（与状态色同一个色板，不新造颜色） */
export const TRIAGE_COLOR: Record<
  ExperienceTriage,
  'waiting' | 'completed' | 'warning' | 'failed' | 'neutral'
> = {
  needs_user: 'warning',
  auto_verify: 'waiting',
  observe_only: 'neutral',
  stale: 'neutral',
  duplicate: 'neutral',
}

/** 一条经验是否属于某一档筛选 */
export function matchesFilter(item: ExperienceItem, filter: Filter): boolean {
  if (filter === 'all') return true
  /* ★ 「生效中」这一档**只含当前真能注入的**：待重新验证的不算生效（第二阶段第 9 条） */
  if (filter === 'verified') return item.status === 'verified' && !item.needsReverify
  if (filter === 'reverify') return item.needsReverify === true
  if (filter === 'suspended') return item.status === 'suspended'
  /* 其余三档按分流分类判（判据在主进程，这里只读结果） */
  const cls = item.triage?.cls ?? ''
  if (filter === 'needs_user') return cls === 'needs_user'
  if (filter === 'auto') return cls === 'auto_verify'
  if (filter === 'observe') return cls === 'observe_only'
  return true
}

/** 列表排序：需要你决定的排最前，其余按更新时间（诊断视图里也一样） */
export function sortForReview(items: ExperienceItem[]): ExperienceItem[] {
  const rank = (item: ExperienceItem) => (item.triage?.cls === 'needs_user' ? 0 : 1)
  return [...items].sort((a, b) => rank(a) - rank(b) || Number(b.updatedAt) - Number(a.updatedAt))
}

/**
 * 一条经验在一行里要说清的事（多一条都嫌长 —— 这一页每行都很挤）。
 *
 * ★ 「待重新验证」（第二阶段第 9 条）：`status` 仍是 verified，但那次验证
 *   已不作数（验证器换代）。**必须**把它显示成待重新验证，不能显示成「生效中」。
 *   判据来自主进程算好的 `needsReverify`，这里只换文案，不重算。
 */
export function metaOf(item: ExperienceItem): string[] {
  const statusLabel = item.needsReverify ? '待重新验证' : (STATUS_LABEL[item.status] ?? item.status)
  const bits = [statusLabel, item.domain || 'other']
  if (item.reasonCode) bits.push(item.reasonCode)
  if (item.reproductions > 1) bits.push(`复现 ${item.reproductions} 次`)
  const ok = item.verifications?.length ?? 0
  if (ok > 0) bits.push(`验证 ${ok} 次`)
  const bad = item.contradictions?.length ?? 0
  if (bad > 0) bits.push(`反例 ${bad} 次`)
  if (item.approval?.by === 'user') bits.push('人工批准')
  return bits
}

/**
 * 这一行要不要画做法输入框（**不是判据**，只影响「输入框画不画」）。
 * 口径：没有做法且还没结束 → 批准前必须先写一句；人点开「改做法」→ 无论有没有都给。
 */
export function needsDraftInput(item: ExperienceItem, editing: boolean): boolean {
  if (item.status === 'rejected' || item.status === 'deprecated') return false
  if (editing) return true
  return item.status !== 'verified' && !item.recommendedAction
}

/**
 * 这一行**能做什么动作**（第二阶段验收第 7 条：管理动作服从分流结论）。
 *
 * ★ 判据只在这里一处，组件只读结果 —— 以前是 `needsDraftInput` 一个布尔管到底，
 *   于是「自动验证中」的条目也画着「批准」，用户点上去要么被拒、要么误批一条
 *   系统本来会自己验的东西。
 *
 * 五类的动作面：
 *   needs_user   批准 / 驳回（真正要人拍板，这是**唯一**给主动作的档）
 *   auto_verify  **不给批准** —— 系统正在验，普通人插不上手；只给「查看」
 *   observe_only 查看 / 归档（没验证器、只是观察，批准了也注入不进去）
 *   duplicate    跳到代表经验（同根因已有一条，别在重复项上做决定）
 *   stale        进历史（超窗了，不再等验证）
 *
 * ⚠️ **不提供「全部批准」**：那是让用户批量把未验证候选注入提示，等于绕过
 *   整条独立验证链。这里连入口都不给。
 */
export type RowAction =
  'approve' | 'reject' | 'amend' | 'restore' | 'archive' | 'goto_lead' | 'none'

export interface RowActions {
  /** 主动作（一个，最多） */
  primary: RowAction
  /** 次要动作 */
  secondary: RowAction[]
  /** 这一档要不要画做法输入框 */
  draft: boolean
  /** 一句话说清为什么是这样（给普通用户看） */
  hint: string
}

export function actionsOf(item: ExperienceItem, editing: boolean): RowActions {
  const cls = item.triage?.cls ?? ''
  const closed = item.status === 'rejected' || item.status === 'deprecated'
  if (closed) return { primary: 'none', secondary: [], draft: false, hint: '已结束，只能查看' }

  /* ★ 待重新验证：验证器规则升级后旧验证不再算数 —— 现在**不进提示** */
  if (item.status === 'verified' && item.needsReverify) {
    return {
      primary: 'none',
      secondary: ['reject'],
      draft: false,
      hint: '验证规则升级了，这条需要系统重新验证；现在不进提示',
    }
  }
  /* 已生效的：能改做法（只换那句话，不动状态） */
  if (item.status === 'verified') {
    return { primary: 'amend', secondary: [], draft: editing, hint: '正在生效，可以改它对外的说法' }
  }
  if (item.status === 'suspended') {
    return {
      primary: 'restore',
      secondary: ['reject'],
      draft: false,
      hint: '被反例打停了，可以恢复',
    }
  }

  if (cls === 'needs_user') {
    return {
      primary: 'approve',
      secondary: ['reject'],
      draft: needsDraftInput(item, editing),
      hint: '需要你决定：批准后它会进提示',
    }
  }
  if (cls === 'auto_verify') {
    return { primary: 'none', secondary: [], draft: false, hint: '系统正在自己验证，不用你处理' }
  }
  if (cls === 'duplicate') {
    return {
      primary: 'goto_lead',
      secondary: [],
      draft: false,
      hint: `同一根因已有记录（${item.triage?.lead ? '上方那条' : '组代表'}），看那条即可`,
    }
  }
  if (cls === 'stale') {
    return { primary: 'archive', secondary: [], draft: false, hint: '已过验证窗口，可以归档留档' }
  }
  /* observe_only 及缺分类的 */
  return {
    primary: 'archive',
    secondary: [],
    draft: false,
    hint: '只是观察记录 —— 批准了也注入不进去，先留着看或归档',
  }
}
