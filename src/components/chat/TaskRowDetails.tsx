import { useState } from 'react'
import { ChevronDown, ChevronRight, Stethoscope } from 'lucide-react'
import type { AgentPhase } from '@/types'
import type { TaskDiagnosis, TaskRecord } from '@/types/safety'
import { colorOf } from '@/lib/statusLanguage'
import { TaskConsole } from './TaskConsole'
import { PlanCard } from './PlanCard'
import { ProgressTimeline } from './ProgressTimeline'
import { TaskDeliverySummary } from './TaskDeliverySummary'
import { TaskDiagnosisPanel } from './TaskRowParts'
import { elapsedMs, execSummary, formatDuration, formatUpdated } from './taskCenterModel'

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
}) {
  const [planOpen, setPlanOpen] = useState(false)
  const [timelineOpen, setTimelineOpen] = useState(false)
  const versions = task.planVersions?.length
    ? task.planVersions
    : [{ plan: task.plan, at: task.updatedAt, reason: '' }]
  const hasPlan = Boolean(task.planVersions?.length || task.plan.length)
  const hasTimeline = Boolean(phases.length || task.steps.length || task.plan.length)

  return (
    <div className="border-t border-line-hairline px-2 py-2">
      <TaskDeliverySummary task={task} />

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
      {task.errors.length > 0 ? (
        <ul className="mb-1.5 flex flex-col gap-0.5">
          {task.errors.slice(-3).map((error, index) => (
            <li
              key={`${error.at}-${index}`}
              className="break-words text-2xs"
              style={{ color: colorOf('failed') }}
            >
              · {error.message}
            </li>
          ))}
        </ul>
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
