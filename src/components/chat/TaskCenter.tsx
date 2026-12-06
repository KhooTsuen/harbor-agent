import { useEffect, useMemo, useRef, useState } from 'react'
import { RefreshCw, RotateCcw } from 'lucide-react'
import type { ChangeSetSummary, TaskRecord } from '@/types/safety'
import { cn } from '@/lib/utils'
import { useAppStore } from '@/stores/useAppStore'
import { useTaskStore } from '@/stores/useTaskStore'
import { useThreadStore } from '@/stores/useThreadStore'
import { useUIStore } from '@/stores/useUIStore'
import { useSettingsStore } from '@/stores/useSettingsStore'
import { scopeLabelOf, scopeToggleLabelOf, scopeWorkdirOf } from '@/lib/taskScope'
import { taskRemoveSafe, taskUpdate } from '@/lib/safetyApi'
import { requestRollback } from './changesetRollbackFlow'
import { Button } from '@/components/ui/Button'
import { TaskCenterEmpty } from './TaskCenterEmpty'
import { IconButton } from '@/components/ui/IconButton'
import { TASK_GROUPS, groupTasks } from './taskCenterModel'
import { TaskRow } from './TaskRow'
import { useTaskConversationNavigation } from './useTaskConversationNavigation'
import { useTaskPanelSelection } from './useTaskPanelSelection'

/** 这两个分组不给「清空」—— 任务在跑或等你确认，该做的是停止/回答，不是删记录 */
const LIVE_GROUPS: readonly TaskRecord['status'][] = ['running', 'waiting_user']

export function TaskCenter() {
  const openTaskConversation = useTaskConversationNavigation()
  const tasks = useTaskStore((s) => s.tasks)
  const unfinished = useTaskStore((s) => s.unfinished)
  const changesets = useTaskStore((s) => s.changesets)
  const loaded = useTaskStore((s) => s.loaded)
  const refresh = useTaskStore((s) => s.refresh)

  const activeThreadId = useAppStore((s) => s.activeThreadId)
  const activeProject = useAppStore((s) =>
    s.projects.find((project) => project.id === s.activeProjectId),
  )
  const projectWorkdir = activeProject?.path ?? ''
  /* 相位只有当前对话有 —— 别的对话的任务只显示计划与步骤 */
  const phases = useAppStore(
    (s) => s.threads.find((t) => t.id === s.activeThreadId)?.phaseHistory ?? [],
  )
  const showToast = useUIStore((s) => s.showToast)
  const askPermission = useUIStore((s) => s.askPermission)

  const [now, setNow] = useState(Date.now())
  const [busy, setBusy] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  /*
   * 「看哪些任务」：默认只看当前项目（跟已上线行为一致），可以切成全部。
   * 过滤在主进程按任务的 workdir 做 —— 这里只决定传不传。
   */
  const taskScope = useSettingsStore((s) => s.settings.taskScope)
  const updateSettings = useSettingsStore((s) => s.updateSettings)
  const scopedWorkdir = scopeWorkdirOf(taskScope, projectWorkdir)
  const contextLabel = scopeLabelOf(taskScope, activeProject?.name || '')

  useEffect(() => {
    void refresh(scopedWorkdir)
  }, [scopedWorkdir, refresh])

  /* 只有真的有任务在跑才走秒表；空闲时不留常驻 interval。 */
  const hasRunning = tasks.some((task) => task.status === 'running')
  useEffect(() => {
    if (!hasRunning) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [hasRunning])

  const { selected, requested, extra, unavailable, toggle, matches } = useTaskPanelSelection(tasks)
  const groups = useMemo(() => groupTasks(tasks), [tasks])
  const scrollTarget = useRef<HTMLButtonElement>(null)
  const locating = requested !== null && selected === requested
  const visibleTarget =
    locating && (extra || tasks.some((task) => matches(selected, task))) ? requested : null
  useEffect(() => {
    if (loaded && visibleTarget) scrollTarget.current?.scrollIntoView?.({ block: 'nearest' })
  }, [loaded, visibleTarget])
  /* 只有真的这一类才有东西时才算「活着的分组」（AG-030：不让零值占地方）*/
  const activeGroups = useMemo(
    () => TASK_GROUPS.filter((group) => (groups.get(group.status)?.length ?? 0) > 0),
    [groups],
  )
  const recoveryById = useMemo(
    () => new Map(unfinished.map((item) => [item.id, item])),
    [unfinished],
  )

  async function reload(): Promise<void> {
    setRefreshing(true)
    await refresh(scopedWorkdir)
    setRefreshing(false)
  }

  function resume(task: TaskRecord): void {
    useThreadStore.getState().resumeTask(task.id, task.sessionId)
  }

  async function giveUp(task: TaskRecord): Promise<void> {
    setBusy(task.id)
    await taskUpdate(task.id, { status: 'cancelled' })
    await refresh(projectWorkdir)
    setBusy('')
    showToast('info', '已放弃这条任务', task.title)
  }

  /** 删一条任务的记录（在跑的不给删 —— 内核也会拒，这里把原因说出来） */
  async function removeTask(task: TaskRecord): Promise<void> {
    setBusy(task.id)
    const result = await taskRemoveSafe(task.id)
    setBusy('')
    if (result.ok) {
      showToast('success', '记录已删除', task.title)
      await refresh(projectWorkdir)
    } else {
      showToast('warning', '没能删除', result.reason ?? '这条任务现在还删不了')
    }
  }

  function clearGroup(label: string, entries: readonly TaskRecord[]): void {
    const inProject = taskScope === 'project' && projectWorkdir
    const visible = inProject ? entries.filter((task) => task.workdir === projectWorkdir) : entries
    const ids = [...new Set(visible.map(({ id }) => id))]
    if (!ids.length) return
    askPermission({
      kind: 'clear-tasks',
      title: `清空「${label}」的 ${ids.length} 条记录？`,
      description: `范围：${inProject ? contextLabel : '当前列表（跨项目）'}。只删除已列出的这组记录，不能撤销。`,
      confirmText: '清空',
      danger: true,
      onConfirm: () => {
        void (async () => {
          let removed = 0
          for (const id of ids) {
            const result = await taskRemoveSafe(id)
            if (result.ok && result.removed > 0) removed += 1
          }
          const skipped = ids.length - removed
          showToast(
            skipped ? 'warning' : 'success',
            skipped ? '部分记录未删除' : '已清空',
            `删除 ${removed} 条记录${skipped ? `，跳过 ${skipped} 条` : ''}`,
          )
          const current = useAppStore.getState()
          const workdir =
            current.projects.find((project) => project.id === current.activeProjectId)?.path ?? ''
          await refresh(scopeWorkdirOf(useSettingsStore.getState().settings.taskScope, workdir))
        })()
      },
    })
  }

  async function rollback(changeset: ChangeSetSummary): Promise<void> {
    await requestRollback(changeset, {
      setBusy,
      showToast,
      askPermission,
      refresh: () => void refresh(projectWorkdir),
    })
  }

  function renderTask(task: TaskRecord) {
    const open = matches(selected, task)
    return (
      <TaskRow
        key={task.id}
        task={task}
        recovery={recoveryById.get(task.id)}
        phases={task.sessionId === activeThreadId ? phases : []}
        now={now}
        open={open}
        titleRef={open && locating ? scrollTarget : undefined}
        busy={busy === task.id}
        onSelect={() => toggle(task)}
        onOpen={() => openTaskConversation(task)}
        onResume={() => resume(task)}
        onGiveUp={() => void giveUp(task)}
        onDelete={() => void removeTask(task)}
      />
    )
  }

  if (!loaded) {
    return <p className="p-3 text-xs text-fg-tertiary">正在读取任务记录…</p>
  }

  if (tasks.length === 0 && changesets.length === 0 && !locating) {
    return (
      <TaskCenterEmpty
        scope={taskScope}
        onShowAll={() => void updateSettings({ taskScope: 'all' })}
      />
    )
  }

  return (
    <div aria-label="任务中心" className="min-h-0 flex-1 overflow-y-auto p-2.5">
      <header className="mb-2 flex items-center gap-2 px-0.5">
        <div className="min-w-0 flex-1">
          <h2 className="text-xs font-medium text-fg-primary">后台任务</h2>
          <p className="text-2xs text-fg-tertiary">
            共 {tasks.length} 条 · {contextLabel}
          </p>
        </div>
        <button
          type="button"
          onClick={() =>
            void updateSettings({ taskScope: taskScope === 'all' ? 'project' : 'all' })
          }
          aria-label={scopeToggleLabelOf(taskScope)}
          title={scopeToggleLabelOf(taskScope)}
          className="rounded-sm px-1 text-2xs text-fg-tertiary transition-colors duration-fast hover:bg-bg-hover hover:text-fg-primary"
        >
          {scopeToggleLabelOf(taskScope)}
        </button>
        <IconButton label="刷新任务" size={28} onClick={() => void reload()}>
          <RefreshCw size={13} className={cn(refreshing && 'animate-spin')} />
        </IconButton>
      </header>

      {/*
        AG-030：顶部**不再单列一排状态 chips**。
        它们和下面分组标题（「进行中 · 1」）是同一份计数，隔 10px 重复一遍 ——
        典型的「重复状态标签」。分组是有序的（进行中在最前），
        要一眼看「有没有在跑的」，看第一个分组就够了。
      */}
      <div className="flex flex-col gap-3">
        {extra ? (
          <section aria-label="定位的任务">
            <h3 className="mb-1 px-0.5 text-2xs font-medium text-fg-tertiary">定位的任务</h3>
            {renderTask(extra)}
          </section>
        ) : null}
        {locating && !visibleTarget ? (
          <p role="status" className="px-0.5 text-2xs text-fg-tertiary">
            {unavailable ? '找不到这条任务记录。' : '正在查找任务记录…'}
          </p>
        ) : null}
        {activeGroups.map((group) => {
          const entries = groups.get(group.status) ?? []
          return (
            <section key={group.status} aria-label={group.label}>
              <div className="mb-1 flex items-center gap-1 px-0.5">
                <h3 className="text-2xs font-medium text-fg-tertiary">
                  {group.label} · {entries.length}
                </h3>
                <span className="flex-1" />
                {/* 在跑 / 等确认的分组没有「清空」—— 那两类得先停止 */}
                {LIVE_GROUPS.includes(group.status) || entries.length === 0 ? null : (
                  <button
                    type="button"
                    onClick={() => clearGroup(group.label, entries)}
                    className="rounded-sm px-1 text-2xs text-fg-tertiary transition-colors duration-fast hover:text-[var(--error)]"
                  >
                    清空
                  </button>
                )}
              </div>
              <div className="flex flex-col gap-1.5">{entries.map(renderTask)}</div>
            </section>
          )
        })}

        {changesets.length > 0 ? (
          <section aria-label="可撤销的改动">
            <h3 className="mb-1 px-0.5 text-2xs font-medium text-fg-tertiary">
              可撤销的改动 · {changesets.length}
            </h3>
            <div className="flex flex-col gap-1.5">
              {changesets.map((changeset) => (
                <div
                  key={changeset.id}
                  className="flex items-center gap-2 rounded-sm border border-line-hairline bg-bg-raised/40 px-2.5 py-1.5"
                >
                  <RotateCcw size={12} className="shrink-0 text-fg-tertiary" />
                  <span className="min-w-0 flex-1 truncate text-2xs text-fg-secondary">
                    {changeset.title || '一次改动'}：{changeset.fileCount} 个文件
                    {changeset.files[0] ? ` · ${changeset.files[0].split(/[\\/]/).pop()}` : ''}
                    {changeset.fileCount > 1 ? ' 等' : ''}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    loading={busy === changeset.id}
                    onClick={() => void rollback(changeset)}
                  >
                    撤销
                  </Button>
                </div>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  )
}
