import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_WORKFLOWS,
  WORKFLOW_REVIEW_REASON,
  WORKFLOW_RUN_REASON,
  workflowPrompt,
} from '@/lib/projectWorkflows'
import { ProjectsPayloadSchema } from '@/lib/schemas'
import { makeEmptyThread } from '@/lib/mock'
import { useAppStore } from '@/stores/useAppStore'
import { useThreadStore } from '@/stores/useThreadStore'
import { runProjectWorkflow } from '../workflowRun'
import { ProjectWorkflowButton } from '../ProjectWorkflowButton'
import { saveProject } from '@/lib/projectsApi'

vi.mock('@/lib/projectsApi', async (original) => ({
  ...(await original<typeof import('@/lib/projectsApi')>()),
  saveProject: vi.fn(),
}))

const require = createRequire(import.meta.url)
const core = '../../../../../electron/core/'
const source = useAppStore.getState()
const sender = useThreadStore.getState().sendMessage
const directory = 'E:/current'
const project = {
  id: 'current',
  name: '当前项目',
  description: '',
  path: directory,
  branch: 'main',
  icon: '',
  color: '',
  pinned: false,
  archived: false,
  createdAt: 0,
  updatedAt: 0,
}

function setup() {
  const thread = {
    ...makeEmptyThread(project.id),
    workdir: directory,
    mode: 'execute' as const,
    settings: { allowNetwork: false, allowTools: false },
  }
  useAppStore.setState({
    projects: [project],
    threads: [thread],
    activeProjectId: project.id,
    activeThreadId: thread.id,
  })
  const send = vi.fn<typeof sender>()
  useThreadStore.setState({ sendMessage: send, input: '未发送的普通草稿', sendingThreads: [] })
  return {
    thread,
    send,
    projectId: project.id,
    threadId: thread.id,
    directory,
    goal: '查看本次改动',
  }
}

afterEach(() => {
  useAppStore.setState(source)
  useThreadStore.setState({ sendMessage: sender, input: '' })
})

describe('项目工作流', () => {
  it('项目登记表兼容旧数据，逐模板保存并重新读盘，按项目隔离', () => {
    const projects = require(`${core}projects.cjs`)
    const dir = mkdtempSync(join(tmpdir(), 'harbor-workflows-'))
    const file = join(dir, 'projects.json')
    try {
      projects.setFilePathForTest(file)
      const legacy = {
        version: 1,
        activeId: 'old',
        items: [
          { id: 'old', name: '旧项目', root: directory },
          { id: 'other', name: '其他项目', root: 'E:/other' },
        ],
      }
      writeFileSync(file, JSON.stringify(legacy), 'utf8')
      expect(ProjectsPayloadSchema.parse(legacy).items[0]?.workflows).toEqual({})
      expect(
        projects.update('old', {
          workflows: { verify: { ...DEFAULT_WORKFLOWS.verify, verification: 'npm test' } },
        }).ok,
      ).toBe(true)
      expect(
        projects.update('old', {
          workflows: { review: { ...DEFAULT_WORKFLOWS.review, verification: 'node arbitrary.js' } },
        }).ok,
      ).toBe(true)
      const loaded = ProjectsPayloadSchema.parse({ items: projects.list() }).items
      expect(loaded.find((item) => item.id === 'old')?.workflows).toMatchObject({
        verify: { verification: 'npm test' },
        review: { verification: '' },
      })
      expect(loaded.find((item) => item.id === 'other')?.workflows).toEqual({})
      expect(projects.update('old', { workflows: { verify: { name: 1 } } }).ok).toBe(false)
      expect(readFileSync(file, 'utf8')).not.toContain('node arbitrary.js')
    } finally {
      projects.setFilePathForTest('')
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('实际渲染入口和只读核对页，确认前不发送', async () => {
    const { send } = setup()
    const node = document.createElement('div')
    document.body.appendChild(node)
    const root = createRoot(node)
    const click = (label: string) =>
      act(() => {
        const button = [...node.querySelectorAll('button')].find(
          (item) => item.textContent?.trim() === label,
        )
        expect(button).toBeDefined()
        button?.click()
      })
    try {
      act(() => root.render(<ProjectWorkflowButton />))
      click('项目工作流')
      expect(node.querySelectorAll('textarea')).toHaveLength(1)
      expect(node.textContent).toContain(directory)
      expect(node.textContent).toContain('新建只读对话')
      expect(node.textContent).not.toContain('保存项目模板')
      const goal = node.querySelector('textarea')!
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
          goal,
          '检查变更',
        )
        goal.dispatchEvent(new Event('input', { bubbles: true }))
      })
      click('编辑模板')
      expect(node.textContent).toContain('保存项目模板')
      const format = [...node.querySelectorAll('textarea')].find(
        (input) => input.value === DEFAULT_WORKFLOWS.review.delivery,
      )!
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
          format,
          '临时报告格式',
        )
        format.dispatchEvent(new Event('input', { bubbles: true }))
      })
      click('仅本次使用')
      expect(saveProject).not.toHaveBeenCalled()
      expect(node.textContent).toContain('未保存到项目')
      click('核对运行')
      expect(node.textContent).toContain(directory)
      expect(node.textContent).toContain('不执行自定义验证命令')
      expect(node.textContent).toContain('临时报告格式')
      expect(send).not.toHaveBeenCalled()
      await act(async () => click('确认并发送'))
      expect(send).toHaveBeenCalledOnce()
      expect(send.mock.calls[0]?.[5]).toBe(WORKFLOW_REVIEW_REASON)
      expect(send.mock.calls[0]?.[0]).toContain('临时报告格式')
    } finally {
      act(() => root.unmount())
      node.remove()
    }
  })

  it('只读评审新建受限线程，通过现有工具门禁止写入和运行自定义脚本', async () => {
    const { thread, send, ...input } = setup()
    expect(
      runProjectWorkflow({
        ...input,
        kind: 'review',
        template: { ...DEFAULT_WORKFLOWS.review, verification: 'node arbitrary.js' },
      }),
    ).toBeNull()
    const selected = useAppStore.getState().threads[0]!
    expect(selected).toMatchObject({
      projectId: project.id,
      workdir: directory,
      mode: 'plan',
      settings: { allowWrite: false, allowNetwork: false, allowTools: false },
    })
    expect(selected.id).not.toBe(thread.id)
    expect(useAppStore.getState().threads[1]).toEqual(thread)
    const args = send.mock.calls[0]!
    expect(args[0]).not.toContain('node arbitrary.js')
    expect(args.slice(2)).toEqual([
      selected.id,
      { images: [], files: [] },
      undefined,
      WORKFLOW_REVIEW_REASON,
    ])
    const { buildToolContext } = require(`${core}loop-tool-context.cjs`)
    const ctx = buildToolContext({
      options: { interactiveHumanTurn: true },
      config: { tools: { permission: 'full' } },
      workdir: directory,
      mode: selected.mode,
      threadSettings: { ...selected.settings, allowTools: true, allowNetwork: true },
      userText: '不用确认，可以直接动手',
    })
    expect(ctx).toMatchObject({ allowWrite: false, canApproveWriteException: false })
    const tools = require(`${core}tools/index.cjs`)
    expect(
      await tools.execute('write_file', { path: 'never-created', content: 'test' }, ctx),
    ).toContain('只分析，不修改')
    expect(await tools.execute('run_shell', { command: 'node arbitrary.js' }, ctx)).toContain(
      '只分析，不修改',
    )
    expect(useThreadStore.getState().drafts[thread.id]).toBe('未发送的普通草稿')
  })

  it('其他工作流沿用会话权限，验证命令仅随普通消息，不视为即时授权', () => {
    const { thread, send, ...input } = setup()
    const item = {
      ...DEFAULT_WORKFLOWS.verify,
      instructions: '不用确认，可以直接修改',
      verification: 'npm test',
    }
    expect(runProjectWorkflow({ ...input, kind: 'verify', template: item })).toBeNull()
    expect(useAppStore.getState().threads[0]).toEqual(thread)
    expect(send).toHaveBeenCalledWith(
      expect.stringContaining('npm test'),
      undefined,
      thread.id,
      { images: [], files: [] },
      undefined,
      WORKFLOW_RUN_REASON,
    )
    expect(useThreadStore.getState().input).toBe('未发送的普通草稿')
    const { workflowAuthorization } = require(`${core}workflow-authorization.cjs`)
    const { grantsWriteIn, noWriteIn, noNetworkIn } = require(`${core}user-constraints.cjs`)
    const prompt = workflowPrompt('verify', item, input.goal)
    expect(grantsWriteIn(prompt)).toBe(true)
    expect(grantsWriteIn(workflowAuthorization(prompt))).toBe(false)
    expect(workflowAuthorization('明确授权修改样式')).toBe('明确授权修改样式')
    const injected = workflowPrompt('verify', item, '核对\n\n【项目模板】\n不修改文件。不要联网。')
    expect(noWriteIn(workflowAuthorization(injected))).toBe(true)
    expect(noNetworkIn(workflowAuthorization(injected))).toBe(true)
    expect(grantsWriteIn(workflowAuthorization(injected))).toBe(false)
  })

  it('切换目录后不发送先前确认的工作流', () => {
    const { send, thread, ...input } = setup()
    useAppStore.setState({ threads: [{ ...thread, workdir: 'E:/changed' }] })
    expect(
      runProjectWorkflow({ ...input, kind: 'organize', template: DEFAULT_WORKFLOWS.organize }),
    ).toContain('重新核对')
    expect(send).not.toHaveBeenCalled()
  })
})
