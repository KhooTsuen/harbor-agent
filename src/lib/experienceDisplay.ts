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

export type Filter = 'needs_user' | 'observe' | 'auto' | 'verified' | 'suspended' | 'all'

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
  if (filter === 'verified') return item.status === 'verified'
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

/** 一条经验在一行里要说清的事（多一条都嫌长 —— 这一页每行都很挤） */
export function metaOf(item: ExperienceItem): string[] {
  const bits = [STATUS_LABEL[item.status] ?? item.status, item.domain || 'other']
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
 * 这一行现在是不是要显示输入框（写新做法 / 改已有做法）。
 *
 * 口径（**不是判据**，只影响「输入框画不画」）：
 *   · 没有做法、还没被驳回 → 批准前必须先写一句；
 *   · 人点开了「改做法」→ 无论有没有做法都给输入框。
 */
export function needsDraftInput(item: ExperienceItem, editing: boolean): boolean {
  if (item.status === 'rejected' || item.status === 'deprecated') return false
  if (editing) return true
  return item.status !== 'verified' && !item.recommendedAction
}
