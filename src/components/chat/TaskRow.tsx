import { useId, useState, type Ref } from 'react'
import { ChevronDown, ChevronRight, History, MessageSquare, Trash2 } from 'lucide-react'
import type { AgentPhase } from '@/types'
import type { TaskRecord, TaskRecoveryItem } from '@/types/safety'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { BudgetEditor } from './BudgetEditor'
import { colorOf, iconOf, statusOfTask } from '@/lib/statusLanguage'
import { taskDiagnose } from '@/lib/safetyApi'
import { hasStoppedStep, rowStatusSummary, rowStepPrefix } from './TaskRowParts'
import type { TaskDiagnosis } from '@/types/safety'
import { TaskRowDetails } from './TaskRowDetails'
import {
  currentStepOf,
  execProgressLabel,
  execSummary,
  nextPlanStepOf,
  planProgressLabel,
  PROGRESS_TITLE,
  taskProgress,
} from './taskCenterModel'

/* ══════════════════════════════════════════════════════════════
   任务中心的一行（AG-028）

   动作从对话顶部的横幅搬过来的：继续 / 放弃 + 详情（计划版本 / 时间线 /
   环境变化警告 / 结果与错误）。横幅已经不显示了 —— 任务的东西只在
   一个地方出现，不会「打开应用先看到一条黄条却不知道该干什么」。
   ══════════════════════════════════════════════════════════════ */

/* AG-031：颜色与图标来自状态语言表，这里不再自己定色 */

/** 能接着做（和内核 task-resume.cjs 的 RESUMABLE 一致） */
const RESUMABLE: TaskRecord['status'][] = ['paused', 'waiting_user']
/** 正在跑 / 等确认的：既不能放弃，也不能删（先按停止） */
const LIVE: readonly TaskRecord['status'][] = ['running', 'waiting_user']
/** 能放弃（已经结束的就没必要再放弃一次） */
const CLOSABLE: TaskRecord['status'][] = ['running', 'paused', 'waiting_user', 'failed']

export function TaskRow({
  task,
  recovery,
  phases,
  now,
  open,
  titleRef,
  busy,
  onSelect,
  onOpen,
  onResume,
  onGiveUp,
  onDelete,
}: {
  task: TaskRecord
  /** 恢复清单里对应的那条 —— 带 envChanged（停手后文件被谁动过） */
  recovery?: TaskRecoveryItem
  phases: AgentPhase[]
  now: number
  open: boolean
  titleRef?: Ref<HTMLButtonElement>
  busy: boolean
  onSelect: () => void
  onOpen: () => void
  onResume: () => void
  onGiveUp: () => void
  /** 删掉这条任务的记录（在跑的不给删，别处会拦） */
  onDelete: () => void
}) {
  const detailsId = useId()
  /*
   * AG-035 诊断：按需拉。
   * 台账摊开是几百行，读成人话要花一点力气 —— 用户点了「诊断」才值当，
   * 而且**纯读**（不改任务、不跑东西），所以放在这里直接调桥就够了。
   */
  const [report, setReport] = useState<{ version: string; diagnosis: TaskDiagnosis } | null>(null)
  const [diagnosing, setDiagnosing] = useState(false)
  const version = `${task.id}:${task.status}:${task.updatedAt}`
  const diagnosis = report?.version === version ? report.diagnosis : null
  /* AG-040：撞了执行预算 → 停下等人，行内给 [继续][停止][调整预算] */
  const [editingBudget, setEditingBudget] = useState(false)
  const stopped = hasStoppedStep(task.status)
  const budgetPaused = task.status === 'paused' && task.pauseReason === 'budget'
  const loopPaused = task.status === 'paused' && task.pauseReason === 'loop'
  const budgetHit = budgetPaused ? task.budgetHit : null
  const loopHit = loopPaused ? task.loopHit : null
  const canResume = Boolean(
    task.sessionId && RESUMABLE.includes(task.status) && recovery?.canResume !== false,
  )
  const step = stopped ? nextPlanStepOf(task) : currentStepOf(task)
  const uiStatus = statusOfTask(task.status)
  const statusColor = colorOf(uiStatus)
  const Icon = iconOf(uiStatus)
  const progress = taskProgress(task)
  /* Phase 5：真实执行进展（内核记的工具步）—— 和「计划的勾」是两回事，并列显示 */
  const exec = execProgressLabel(execSummary(task))
  const envChanged = recovery?.envChanged ?? []
  const changed = task.changedFiles.length
  const statusSummary = rowStatusSummary(task.status, {
    budgetLabel: budgetHit?.label,
    loop: Boolean(loopHit),
    /* 只有停着的任务才说「上次被中断」——在跑时说这句是矛盾的 */
    interrupted: task.status === 'paused' && task.pauseReason === 'interrupted',
  })
  const stepPrefix = rowStepPrefix(task.status)

  async function runDiagnose(): Promise<void> {
    if (diagnosis) {
      setReport(null)
      return
    }
    setDiagnosing(true)
    try {
      const diagnosis = await taskDiagnose(task.id)
      if (diagnosis) setReport({ version, diagnosis })
    } finally {
      setDiagnosing(false)
    }
  }

  async function copyDiagnosis(): Promise<void> {
    if (!diagnosis?.text) return
    try {
      await navigator.clipboard.writeText(diagnosis.text)
    } catch {
      /* 复制不了就算了 —— 报告就在眼前，用户可以自己选中 */
    }
  }

  const actions = (
    <div className="flex flex-wrap items-center gap-1 px-2 pb-1.5">
      {task.sessionId ? (
        <Button variant="ghost" size="sm" icon={<MessageSquare size={12} />} onClick={onOpen}>
          定位到对话
        </Button>
      ) : null}
      <span className="flex-1" />
      {canResume ? (
        <Button
          variant="secondary"
          size="sm"
          icon={<History size={12} />}
          loading={busy}
          onClick={onResume}
        >
          继续
        </Button>
      ) : null}
      {budgetPaused ? (
        <Button
          variant="secondary"
          size="sm"
          disabled={busy}
          onClick={() => setEditingBudget((value) => !value)}
        >
          调整预算
        </Button>
      ) : null}
      {CLOSABLE.includes(task.status) ? (
        <Button variant="ghost" size="sm" disabled={busy} onClick={onGiveUp}>
          {budgetPaused || loopPaused ? '停止' : '放弃'}
        </Button>
      ) : null}
      {LIVE.includes(task.status) ? null : (
        <IconButton
          label="删除这条记录"
          size={28}
          disabled={busy}
          onClick={onDelete}
          className="hover:text-[var(--error)]"
        >
          <Trash2 size={13} />
        </IconButton>
      )}
    </div>
  )
  const budgetEditor =
    editingBudget && budgetPaused ? (
      <div className="px-2">
        <BudgetEditor task={task} onDone={() => setEditingBudget(false)} />
      </div>
    ) : null

  return (
    <div
      className={cn(
        'rounded-sm border',
        open ? 'border-accent-border bg-bg-raised' : 'border-line-hairline bg-bg-raised/40',
      )}
    >
      <button
        ref={titleRef}
        type="button"
        onClick={onSelect}
        aria-expanded={open}
        aria-controls={open ? detailsId : undefined}
        aria-label={`任务：${task.title || task.goal || '未命名'}`}
        className="flex w-full items-start gap-1.5 px-2.5 py-2 text-left transition-colors duration-fast hover:bg-bg-hover"
      >
        <Icon size={13} className="mt-0.5 shrink-0" style={{ color: statusColor }} />
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            <span className="min-w-0 flex-1 truncate text-xs font-medium text-fg-primary">
              {task.title || task.goal || '(没有标题的任务)'}
            </span>
            {/* 状态与进度在右边 —— 一行说清「是什么、到哪了」。
                Phase 5：后面再补一段**真实执行**步数 —— 那个只数计划勾的数字
                （模型不重发计划块就不会变）以前是这一行唯一的「进度」。 */}
            <span
              className="shrink-0 text-2xs font-medium"
              style={{ color: statusColor }}
              title={PROGRESS_TITLE}
            >
              {statusSummary}
              {progress.total > 0 ? ` · ${planProgressLabel(progress.done, progress.total)}` : ''}
              {exec ? ` · ${exec}` : ''}
            </span>
          </span>
          {/* 正在做 / 下一步（没有就不占位 —— 空行会把整行撑高） */}
          {step && !(open && stopped) ? (
            <span className="mt-0.5 block truncate text-2xs text-fg-secondary">
              {stepPrefix}
              {step}
            </span>
          ) : null}
          {/*
            AG-030：只留「需要注意的」那几项（原来「4/4 步」还单独占一行，加状态行就成了三行碎片）
          */}
          {changed > 0 || task.errors.length > 0 || budgetHit || loopHit ? (
            <span className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-2xs text-fg-tertiary">
              {changed > 0 ? <span>改了 {changed} 个文件</span> : null}
              {task.errors.length > 0 ? <span>历史记录 · {task.errors.length} 次失败</span> : null}
              {budgetHit ? (
                <span style={{ color: colorOf('warning') }}>
                  已达到{budgetHit.label}（{budgetHit.used} / {budgetHit.limit}）
                </span>
              ) : null}
              {loopHit ? (
                <span style={{ color: colorOf('warning') }} title={loopHit.samples?.join(' → ')}>
                  检测到重复执行（{loopHit.count} 次同类调用）
                </span>
              ) : null}
            </span>
          ) : null}
        </span>
        <span className="mt-0.5 shrink-0 text-fg-tertiary" aria-hidden="true">
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </span>
      </button>

      {open && stopped ? null : (
        <>
          {actions}
          {budgetEditor}
        </>
      )}

      {open ? (
        <div id={detailsId}>
          <TaskRowDetails
            task={task}
            now={now}
            phases={phases}
            envChanged={envChanged}
            diagnosis={diagnosis}
            diagnosing={diagnosing}
            onDiagnose={() => void runDiagnose()}
            onCopy={() => void copyDiagnosis()}
            actions={actions}
            budgetEditor={budgetEditor}
          />
        </div>
      ) : null}
    </div>
  )
}
