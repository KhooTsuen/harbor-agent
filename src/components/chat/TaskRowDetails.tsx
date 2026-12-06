import { useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, ExternalLink, Stethoscope } from 'lucide-react'
import type { AgentPhase } from '@/types'
import type { TaskDiagnosis, TaskRecord } from '@/types/safety'
import { colorOf } from '@/lib/statusLanguage'
import { TaskConsole } from './TaskConsole'
import { PlanCard } from './PlanCard'
import { ProgressTimeline } from './ProgressTimeline'
import { TaskDeliverySummary } from './TaskDeliverySummary'
import {
  currentTaskError,
  hasStoppedStep,
  stoppedReasonOf,
  TaskDiagnosisPanel,
} from './TaskRowParts'
import {
  elapsedMs,
  execSummary,
  formatDuration,
  formatUpdated,
  nextPlanStepOf,
} from './taskCenterModel'
import { useUIStore } from '@/stores/useUIStore'

const detailButton =
  'flex items-center gap-1 rounded-sm px-1 py-0.5 text-2xs text-fg-tertiary transition-colors duration-fast hover:bg-bg-hover hover:text-fg-secondary'

export function TaskRowDetails({
  task,
  now,
  phases,
  envChanged,
  diagnosis,
  diagnosing,
  onDiagnose,
  onCopy,
  actions,
  budgetEditor,
}: {
  task: TaskRecord
  now: number
  phases: AgentPhase[]
  /** 任务暂停后的文件改动。 */
  envChanged: string[]
  diagnosis: TaskDiagnosis | null
  diagnosing: boolean
  onDiagnose: () => void
  onCopy: () => void
  actions: ReactNode
  budgetEditor: ReactNode
}) {
  const [planOpen, setPlanOpen] = useState(false)
  const [timelineOpen, setTimelineOpen] = useState(false)
  const versions = task.planVersions?.length
    ? task.planVersions
    : [{ plan: task.plan, at: task.updatedAt, reason: '' }]
  const hasPlan = Boolean(task.planVersions?.length || task.plan.length)
  const hasTimeline = Boolean(phases.length || task.steps.length || task.plan.length)
  const stopped = hasStoppedStep(task.status)
  const currentError = currentTaskError(task)
  const pastErrors = task.errors.filter((error) => error !== currentError).slice(-3)
  const openSettings = useUIStore((s) => s.openSettings)

  return (
    <div className="border-t border-line-hairline px-2 py-2">
      <TaskDeliverySummary task={task} />

      {stopped ? (
        <section
          aria-label="卡住步骤"
          className="mb-2 space-y-0.5 border-b border-line-hairline pb-1.5 text-2xs"
        >
          <h4 className="font-medium text-fg-primary">卡住步骤</h4>
          <p className="break-words text-fg-secondary">
            下一步：{nextPlanStepOf(task) || '台账未记录'}
          </p>
          <p className="break-words text-fg-secondary">
            {task.status === 'failed' ? '失败原因' : '停下原因'}：{stoppedReasonOf(task)}
          </p>
          <p className="text-fg-tertiary">
            自动重试 {typeof task.retries !== 'number' ? '未记录' : `${task.retries} 次`}
            {task.resumeCount ? ` · 手动恢复 ${task.resumeCount} 次` : ''}
          </p>
          <button
            type="button"
            className={detailButton}
            title="打开设置 → 数据与存储 → 诊断"
            onClick={() => openSettings('data')}
          >
            <ExternalLink size={11} /> 脱敏诊断包
          </button>
          {actions}
          {budgetEditor}
        </section>
      ) : null}

      {envChanged.length > 0 ? (
        <p className="mb-1.5 text-2xs" style={{ color: colorOf('warning') }}>
          ⚠ 这个任务暂停之后 {envChanged.length} 个文件被改过（
          {envChanged
            .map((f) => f.split(/[\\/]/).pop())
            .slice(0, 2)
            .join('、')}
          ）—— 接着做之前它会先重读
        </p>
      ) : null}
      {pastErrors.length > 0 ? (
        <details className="mb-1.5 text-2xs text-fg-tertiary">
          <summary className="cursor-pointer">历史错误（最近 {pastErrors.length} 条）</summary>
          <ul className="mt-0.5 space-y-0.5">
            {pastErrors.map((error, index) => (
              <li key={`${error.at}-${index}`} className="break-words">
                · {error.message}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <div className="space-y-1 border-t border-line-hairline pt-1.5">
        <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-fg-tertiary">
          <span>{task.steps.length} Tool</span>
          <span>历时 {formatDuration(elapsedMs(task, now))}</span>
          <span>更新 {formatUpdated(task.updatedAt)}</span>
          {task.resumeCount ? <span>恢复过 {task.resumeCount} 次</span> : null}
        </p>
        {hasPlan ? (
          <div>
            <button
              type="button"
              className={detailButton}
              onClick={() => setPlanOpen(!planOpen)}
              aria-expanded={planOpen}
            >
              {planOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />} 计划
            </button>
            {planOpen ? <PlanCard versions={versions} exec={execSummary(task)} /> : null}
          </div>
        ) : null}
        {hasTimeline || task.steering?.length ? (
          <div>
            <button
              type="button"
              className={detailButton}
              onClick={() => setTimelineOpen(!timelineOpen)}
              aria-expanded={timelineOpen}
            >
              {timelineOpen ? <ChevronDown size={11} /> : <ChevronRight size={11} />} 时间线
            </button>
            {timelineOpen ? (
              <>
                <ProgressTimeline phases={phases} steps={task.steps} plan={task.plan} />
                {task.steering?.length ? (
                  <div className="mb-1.5">
                    <h4 className="text-2xs text-fg-tertiary">
                      你改过方向 · {task.steering.length}
                    </h4>
                    <ul className="mt-0.5 flex flex-col gap-0.5">
                      {task.steering.slice(-3).map((item, index) => (
                        <li key={`${item.at}-${index}`} className="text-2xs text-fg-secondary">
                          · {item.text}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
        <TaskConsole task={task} now={now} />
        <button
          type="button"
          disabled={diagnosing}
          onClick={onDiagnose}
          aria-expanded={Boolean(diagnosis)}
          className={`${detailButton} disabled:opacity-50`}
        >
          <Stethoscope size={11} />
          {diagnosing ? '诊断中…' : diagnosis ? '收起诊断' : '诊断'}
        </button>
        {diagnosis ? (
          <TaskDiagnosisPanel diagnosis={diagnosis} task={task} onCopy={onCopy} />
        ) : null}
      </div>
    </div>
  )
}
