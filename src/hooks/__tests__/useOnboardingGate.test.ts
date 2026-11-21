import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Onboarding } from '@/components/onboarding/Onboarding'
import { PREVIEW_CONFIG } from '@/components/onboarding/previewConfig'
import { useConfigStore } from '@/stores/useConfigStore'
import { useOnboardingGate } from '../useOnboardingGate'

vi.mock('@/lib/backend', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/backend')>()),
  useRealBackend: true,
}))

const sendDraft = vi.fn()
vi.mock('@/stores/useThreadStore', () => ({
  useThreadStore: (select: (state: { setInput: typeof sendDraft }) => unknown) =>
    select({ setInput: sendDraft }),
}))

function Screen() {
  const show = useOnboardingGate()
  const config = useConfigStore((s) => s.config)
  return show && config ? createElement(Onboarding, { config }) : null
}

const host = document.createElement('div')
const store = useConfigStore.getInitialState()
const updateProvider = vi.fn<typeof store.updateProvider>()
const testProvider = vi.fn<typeof store.testProvider>()
const patchGeneral = vi.fn<typeof store.patchGeneral>()
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.clearAllMocks()
  // JSDOM 只实现 open 属性；实际模态与背景惰性由 Chromium 提供。
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true
    },
    close(this: HTMLDialogElement) {
      this.open = false
    },
  })
  document.body.append(host)
  root = createRoot(host)
  useConfigStore.setState({
    ...store,
    config: {
      ...PREVIEW_CONFIG,
      providers: PREVIEW_CONFIG.providers.map((p) => ({ ...p, hasKey: false })),
    },
    updateProvider,
    testProvider,
    patchGeneral,
  })
})

afterEach(() => {
  act(() => root.unmount())
  useConfigStore.setState(store)
  host.remove()
})

async function click(label: string) {
  const button = Array.from(host.querySelectorAll('button')).find(
    (el) => el.textContent?.trim() === label,
  )
  expect(button).toBeDefined()
  await act(async () => button?.click())
}

async function start() {
  act(() => root.render(createElement(Screen)))
  expect(document.activeElement?.textContent).toBe('先配一下模型')
  await click('开始')
  expect(document.activeElement?.textContent).toBe('选模型服务')
  const input = host.querySelector<HTMLInputElement>('input[type=password]')!
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  await act(async () => {
    setter?.call(input, 'fake-test-key')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

describe('首次启动引导', () => {
  it('保存拒绝时不测试旧连接，也不前进', async () => {
    updateProvider.mockResolvedValue(false)
    await start()
    await click('测试连接')
    expect(updateProvider).toHaveBeenCalledTimes(1)
    expect(testProvider).not.toHaveBeenCalled()
    expect(host.textContent).toContain('模型设置未保存')
    await click('下一步')
    expect(updateProvider).toHaveBeenCalledTimes(2)
    expect(host.querySelector('h1')?.textContent).toBe('选模型服务')
  })

  it('密钥保存后继续引导；收尾写入失败时不填样例', async () => {
    updateProvider.mockImplementation(async () => {
      const config = useConfigStore.getState().config!
      useConfigStore.setState({
        config: {
          ...config,
          providers: config.providers.map((p) => ({ ...p, hasKey: true, enabled: true })),
        },
      })
      return true
    })
    patchGeneral.mockResolvedValue(false)
    await start()
    await click('下一步')
    expect(document.activeElement?.textContent).toBe('选个工作目录')
    expect(patchGeneral).not.toHaveBeenCalled()
    await click('下一步')
    expect(document.activeElement?.textContent).toBe('可以开始了')
    await click('填入安全示例')
    expect(sendDraft).not.toHaveBeenCalled()
    expect(host.querySelector('[role=alert]')?.textContent).toContain('引导进度未保存')
    expect(host.querySelector('dialog')?.open).toBe(true)
  })
})
