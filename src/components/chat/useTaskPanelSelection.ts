import { useEffect, useState } from 'react'
import { taskGet } from '@/lib/safetyApi'
import { getTaskPanelTarget, subscribeTaskPanel } from '@/lib/taskDeliveryNavigation'
import type { TaskRecord } from '@/types/safety'

type Target = { taskId: string; sessionId: string }

function matches(target: Target | null, task: TaskRecord): boolean {
  return target?.taskId === task.id && target.sessionId === task.sessionId
}

export function useTaskPanelSelection(tasks: TaskRecord[]) {
  const [selected, setSelected] = useState<Target | null>(() => getTaskPanelTarget() ?? null)
  const [requested, setRequested] = useState<Target | null>(selected)
  const [lookup, setLookup] = useState<{ target: Target; record: TaskRecord | null } | null>(null)

  useEffect(() => {
    const unsubscribe = subscribeTaskPanel((target) => {
      // 每次导航都是一次新的定位，即使用户再次点了同一条任务。
      const request = { ...target }
      setSelected(request)
      setRequested(request)
    })
    return unsubscribe
  }, [])

  const inList = tasks.some((task) => matches(requested, task))
  useEffect(() => {
    if (!requested || inList) return
    let current = true
    // 目标可能在别的项目或超过最近 200 条。单独读取，不改全局过滤范围。
    void taskGet(requested.taskId).then((task) => {
      if (current)
        setLookup({ target: requested, record: task && matches(requested, task) ? task : null })
    })
    return () => {
      current = false
    }
  }, [requested, inList, tasks])

  const extra = !inList && lookup && lookup.target === requested ? lookup.record : null
  const unavailable = !inList && lookup && lookup.target === selected && !lookup.record

  function toggle(task: TaskRecord) {
    setSelected((value) =>
      matches(value, task) ? null : { taskId: task.id, sessionId: task.sessionId },
    )
  }

  return { selected, requested, extra, unavailable, toggle, matches }
}
