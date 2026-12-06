import { useState } from 'react'
import { ListChecks } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Modal } from '@/components/ui/Modal'
import { saveProject } from '@/lib/projectsApi'
import {
  DEFAULT_WORKFLOWS,
  WORKFLOW_KINDS,
  WORKFLOW_LIMITS,
  WorkflowTemplateSchema,
  type WorkflowKind,
  type WorkflowTemplate,
} from '@/lib/projectWorkflows'
import { getActiveThread, useAppStore } from '@/stores/useAppStore'
import type { Project } from '@/types'
import { runProjectWorkflow } from './workflowRun'

export function ProjectWorkflowButton() {
  const thread = useAppStore(getActiveThread)
  const project = useAppStore((s) =>
    s.projects.find((item) => item.id === (thread?.projectId ?? s.activeProjectId)),
  )
  const [open, setOpen] = useState(false)
  if (!project) return null
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        icon={<ListChecks size={13} />}
        onClick={() => setOpen(true)}
      >
        项目工作流
      </Button>
      {open ? (
        <WorkflowDialog
          key={JSON.stringify([project.id, thread?.id, thread?.workdir || project.path])}
          project={project}
          threadId={thread?.id ?? ''}
          directory={thread?.workdir || project.path}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </>
  )
}

const inputStyle =
  'w-full rounded border border-line-subtle bg-bg-input px-2 py-1.5 text-fg-primary'

function WorkflowDialog({
  project,
  threadId,
  directory,
  onClose,
}: {
  project: Project
  threadId: string
  directory: string
  onClose: () => void
}) {
  const [kind, setKind] = useState<WorkflowKind>('review')
  const [draft, setDraft] = useState(() => project.workflows?.review ?? DEFAULT_WORKFLOWS.review)
  const [edit, setEdit] = useState<WorkflowTemplate>()
  const [goal, setGoal] = useState('')
  const [reviewed, setReviewed] = useState(false)
  const [busy, setBusy] = useState<'save' | 'run' | null>(null)
  const [status, setStatus] = useState('')
  const readOnly = kind === 'review'
  const parsed = WorkflowTemplateSchema.safeParse({
    ...(edit ?? draft),
    ...(readOnly ? { verification: '' } : {}),
  })

  async function save() {
    if (!parsed.success) return
    setBusy('save')
    setStatus('')
    try {
      const result = await saveProject({ id: project.id, workflows: { [kind]: parsed.data } })
      if (!result.ok || !result.item?.workflows[kind]) {
        setStatus(result.error ?? '未能保存项目模板。')
        return
      }
      const workflows = result.item.workflows
      useAppStore.setState((s) => ({
        projects: s.projects.map((item) =>
          item.id === project.id ? { ...item, workflows } : item,
        ),
      }))
      setDraft(workflows[kind] ?? parsed.data)
      setEdit(undefined)
      setStatus('已保存到当前项目。')
    } finally {
      setBusy(null)
    }
  }

  async function run() {
    if (!parsed.success) return
    setBusy('run')
    setStatus('')
    try {
      const error = await runProjectWorkflow({
        projectId: project.id,
        threadId,
        directory,
        kind,
        template: parsed.data,
        goal,
      })
      if (error) setStatus(error)
      else onClose()
    } catch {
      setStatus('发送失败，请检查当前项目与连接。')
    } finally {
      setBusy(null)
    }
  }

  return (
    <Modal
      open
      onClose={() => {
        if (!busy) onClose()
      }}
      title={edit ? '编辑模板' : '项目工作流'}
      description={project.name}
      footer={
        <>
          <Button onClick={() => (edit ? setEdit(undefined) : onClose())} disabled={Boolean(busy)}>
            {edit ? '取消编辑' : '取消'}
          </Button>
          {edit ? (
            <>
              <Button
                onClick={() => void save()}
                loading={busy === 'save'}
                disabled={!parsed.success}
              >
                保存项目模板
              </Button>
              <Button
                variant="primary"
                disabled={!parsed.success || Boolean(busy)}
                onClick={() => {
                  if (!parsed.success) return
                  setDraft(parsed.data)
                  setEdit(undefined)
                  setStatus('仅本次使用，未保存到项目。')
                }}
              >
                仅本次使用
              </Button>
            </>
          ) : reviewed ? (
            <Button
              variant="primary"
              onClick={() => void run()}
              loading={busy === 'run'}
              disabled={!directory}
            >
              确认并发送
            </Button>
          ) : (
            <Button
              variant="primary"
              onClick={() => {
                setReviewed(true)
                setStatus('')
              }}
              disabled={!parsed.success || !goal.trim() || !directory || Boolean(busy)}
            >
              核对运行
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <div className="space-y-1">
          <div className="text-fg-secondary">工作目录</div>
          <div className="break-all font-mono text-xs">{directory || '项目尚未设置目录'}</div>
        </div>
        <div className="space-y-1">
          <div className="text-fg-secondary">执行权限</div>
          <div>
            {readOnly ? '新建只读对话；沿用项目权限，不启用双模型协作' : '沿用当前项目和对话权限'}
          </div>
        </div>
        {edit ? (
          <>
            <label className="block space-y-1">
              模板名称
              <input
                className={inputStyle}
                value={edit.name}
                maxLength={WORKFLOW_LIMITS.name}
                disabled={Boolean(busy)}
                onChange={(e) => setEdit({ ...edit, name: e.target.value })}
              />
            </label>
            {(
              [
                ['instructions', '步骤', 3],
                ...(!readOnly ? [['verification', '验证命令', 2] as const] : []),
                ['delivery', '交付格式', 2],
              ] as const
            ).map(([field, label, rows]) => (
              <label key={field} className="block space-y-1">
                {label}
                <textarea
                  className={inputStyle}
                  rows={rows}
                  value={edit[field]}
                  maxLength={WORKFLOW_LIMITS[field]}
                  disabled={Boolean(busy)}
                  onChange={(e) => setEdit({ ...edit, [field]: e.target.value })}
                />
              </label>
            ))}
          </>
        ) : reviewed ? (
          <>
            <dl className="space-y-2 whitespace-pre-wrap break-words">
              <dt className="text-fg-secondary">模板与任务</dt>
              <dd>
                {draft.name}：{goal}
              </dd>
              <dt className="text-fg-secondary">步骤</dt>
              <dd>{draft.instructions}</dd>
              <dt className="text-fg-secondary">验证命令</dt>
              <dd>
                {readOnly
                  ? '仅使用只读工具，不执行自定义验证命令'
                  : draft.verification || '未指定，按项目现有方式验证'}
              </dd>
              <dt className="text-fg-secondary">交付格式</dt>
              <dd>{draft.delivery}</dd>
            </dl>
            <Button size="sm" onClick={() => setReviewed(false)} disabled={Boolean(busy)}>
              返回填写
            </Button>
          </>
        ) : (
          <>
            <label className="block space-y-1">
              模板类型
              <select
                className={inputStyle}
                value={kind}
                disabled={Boolean(busy)}
                onChange={(e) => {
                  const next = WORKFLOW_KINDS.find((item) => item === e.target.value)
                  if (next) {
                    setKind(next)
                    setDraft(project.workflows?.[next] ?? DEFAULT_WORKFLOWS[next])
                    setStatus('')
                  }
                }}
              >
                {WORKFLOW_KINDS.map((item) => (
                  <option key={item} value={item}>
                    {(project.workflows?.[item] ?? DEFAULT_WORKFLOWS[item]).name}
                  </option>
                ))}
              </select>
            </label>
            <label className="block space-y-1">
              任务目标
              <textarea
                className={inputStyle}
                rows={2}
                value={goal}
                maxLength={4000}
                disabled={Boolean(busy)}
                onChange={(e) => setGoal(e.target.value)}
              />
            </label>
            <Button
              size="sm"
              onClick={() => {
                setEdit(draft)
                setStatus('')
              }}
            >
              编辑模板
            </Button>
          </>
        )}
        {status ? <p role="status">{status}</p> : null}
      </div>
    </Modal>
  )
}
