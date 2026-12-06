import { act, useState } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach } from 'vitest'
import type { TaskRecord, TaskRecoveryItem } from '@/types/safety'
import { TaskRow } from '../TaskRow'

export function task(patch: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'task-1',
    title: '重构执行引擎',
    goal: '重构执行引擎',
    status: 'paused',
    mode: 'pair',
    sessionId: 'session-1',
    projectId: '',
    workdir: 'E:/demo',
    plan: ['[x] 分析', '[ ] 修改'],
    steps: [],
    checkpoints: [],
    changedFiles: [],
    commands: [],
    changeSetId: '',
    errors: [],
    result: '',
    createdAt: 1000,
    updatedAt: 4000,
    finishedAt: 0,
    ...patch,
  }
}

export function setupTaskRow() {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  function draw(
    record: TaskRecord,
    handlers: {
      resume?: () => void
      giveUp?: () => void
      open?: () => void
      del?: () => void
    } = {},
    recovery?: TaskRecoveryItem,
  ) {
    function Harness() {
      const [open, setOpen] = useState(false)
      return (
        <TaskRow
          task={record}
          recovery={recovery}
          phases={[]}
          now={9000}
          open={open}
          onSelect={() => setOpen(!open)}
          busy={false}
          onOpen={handlers.open ?? (() => {})}
          onResume={handlers.resume ?? (() => {})}
          onGiveUp={handlers.giveUp ?? (() => {})}
          onDelete={handlers.del ?? (() => {})}
        />
      )
    }
    act(() => root.render(<Harness />))
    return container
  }

  return { draw }
}

export function button(el: HTMLElement, label: string): HTMLButtonElement | undefined {
  return [...el.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
}
