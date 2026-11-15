import { describe, expect, it } from 'vitest'
import { FILTERS, matchesFilter, sortForReview, TRIAGE_LABEL } from '@/lib/experienceDisplay'
import type { ExperienceItem } from '@/types/experience'

/* ══════════════════════════════════════════════════════════════
   经验页显示口径（第一阶段：候选归并与人工待办降噪）

   ── 钉两件事 ──────────────────────────────────────────────────
   ① **筛选第一档是「需要你决定」**，且它的判据是 `triage.cls`，
      不是 `status === 'candidate'`、也不是 `pending`。
      以前默认档叫「待处理」而口径是候选 —— 643 条候选全堆在首屏。
   ② **需要你决定的排最前**（其余按更新时间），且排序读的是分流分类。

   ⚠️ 这里只钉「界面怎么用主进程给的结论」。
      分类判据本身在 electron/core/experience-triage.cjs，
      由内核自检 231 组负责 —— 前端不许自己重算（硬约束 9）。
   ══════════════════════════════════════════════════════════════ */

function make(over: Partial<ExperienceItem>): ExperienceItem {
  return {
    id: 'exp_x',
    status: 'candidate',
    scope: 'global',
    projectId: '',
    sessionId: '',
    tool: 'run_shell',
    domain: 'shell',
    category: 'tool_failure',
    reasonCode: 'EXIT_CODE',
    target: 'npm test',
    triggerText: '退出码非 0',
    causeHypothesis: '',
    recommendedAction: '',
    risk: 'low',
    reproductions: 1,
    verifications: [],
    contradictions: [],
    injectedCount: 0,
    lastInjectedAt: 0,
    createdAt: 1,
    updatedAt: 1,
    lastSeenAt: 1,
    history: [],
    injectable: false,
    needsReverify: false,
    pending: true,
    blockedReason: '',
    ...over,
  }
}

const triaged = (
  cls: ExperienceItem['triage'] extends undefined
    ? never
    : NonNullable<ExperienceItem['triage']>['cls'],
) =>
  ({ cls, why: '', groupKey: 'k', groupSize: 1, lead: true }) as NonNullable<
    ExperienceItem['triage']
  >

describe('经验页 / 筛选口径', () => {
  it('★★★ 第一档是「需要你决定」，不是「待处理」', () => {
    expect(FILTERS[0].id).toBe('needs_user')
    expect(FILTERS[0].label).toBe('需要你决定')
  })

  it('★★★ candidate + 分流不是 needs_user → **不在**「需要你决定」里', () => {
    /* 这是本次要修的核心错误：状态是候选，但系统自己会验，不该打扰用户 */
    const item = make({ status: 'candidate', pending: true, triage: triaged('auto_verify') })
    expect(matchesFilter(item, 'needs_user')).toBe(false)
    expect(matchesFilter(item, 'auto')).toBe(true)
  })

  it('★★★ 只有分流是 needs_user 的才进「需要你决定」', () => {
    const item = make({ status: 'candidate', triage: triaged('needs_user') })
    expect(matchesFilter(item, 'needs_user')).toBe(true)
  })

  it('★★ 过期 / 重复的候选不占「需要你决定」', () => {
    expect(matchesFilter(make({ triage: triaged('stale') }), 'needs_user')).toBe(false)
    expect(matchesFilter(make({ triage: triaged('duplicate') }), 'needs_user')).toBe(false)
  })

  it('★★ 已生效按状态判（不看分流 —— verified 本身有结论）', () => {
    expect(matchesFilter(make({ status: 'verified' }), 'verified')).toBe(true)
    expect(matchesFilter(make({ status: 'candidate' }), 'verified')).toBe(false)
  })

  it('★ 全部档什么都要', () => {
    for (const cls of [undefined, triaged('needs_user'), triaged('stale')]) {
      expect(matchesFilter(make({ ...(cls ? { triage: cls } : {}) }), 'all')).toBe(true)
    }
  })
})

describe('经验页 / 排序', () => {
  it('★★★ 需要你决定的排最前', () => {
    const list = [
      make({ id: 'a', updatedAt: 100, triage: triaged('auto_verify') }),
      make({ id: 'b', updatedAt: 200, triage: triaged('needs_user') }),
      make({ id: 'c', updatedAt: 300, triage: triaged('observe_only') }),
    ]
    const sorted = sortForReview(list)
    expect(sorted[0].id).toBe('b')
  })

  it('★★ 同类之间按更新时间新的在前', () => {
    const list = [
      make({ id: 'old', updatedAt: 100, triage: triaged('auto_verify') }),
      make({ id: 'new', updatedAt: 900, triage: triaged('auto_verify') }),
    ]
    expect(sortForReview(list).map((x) => x.id)).toEqual(['new', 'old'])
  })

  it('★ 不改原数组', () => {
    const list = [make({ id: 'a' }), make({ id: 'b' })]
    const before = list.map((x) => x.id)
    sortForReview(list)
    expect(list.map((x) => x.id)).toEqual(before)
  })
})

describe('经验页 / 五类文案', () => {
  it('★ 五类都有中文名（诊断视图要用）', () => {
    for (const cls of [
      'needs_user',
      'auto_verify',
      'observe_only',
      'stale',
      'duplicate',
    ] as const) {
      expect(TRIAGE_LABEL[cls]).toBeTruthy()
    }
  })
})
