import { act, type ComponentProps } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CollabPicker } from '../composer/CollabPicker'

/* 供应商的模型列表要在用例里换（「只有一个可用模型」那种情形），所以放进 hoisted */
const h = vi.hoisted(() => ({ models: ['first-model', 'chosen-model'], sameName: false }))
const toast = vi.hoisted(() => ({ calls: [] as Array<{ kind: string; title: string }> }))

vi.mock('@/stores/useConfigStore', () => ({
  useConfigStore: (select: (state: unknown) => unknown) =>
    select({
      config: {
        providers: [
          {
            id: 'mock',
            name: '测试供应商',
            kind: 'openai',
            baseUrl: 'https://example.invalid/v1',
            enabled: true,
            /* ★ 必须有：buildOptions 把 missingKey 算进 disabled，缺了它所有模型都不可选 */
            hasKey: true,
            models: h.models,
          },
          ...(h.sameName
            ? [
                {
                  id: 'second',
                  name: '第二家供应商',
                  kind: 'openai',
                  baseUrl: 'https://second.example.invalid/v1',
                  enabled: true,
                  hasKey: true,
                  models: ['chosen-model'],
                },
              ]
            : []),
        ],
      },
    }),
}))

vi.mock('@/stores/useUIStore', () => ({
  useUIStore: (select: (state: unknown) => unknown) =>
    select({
      showToast: (kind: string, title: string) => {
        toast.calls.push({ kind, title })
      },
    }),
}))

const container = document.createElement('div')
const root = createRoot(container)
document.body.append(container)

/*
 * ★ jsdom 没有布局引擎：`document.documentElement.clientWidth / clientHeight` 都是 0，
 *   所有 `getBoundingClientRect()` 也返回全 0 的矩形。
 *
 *   而 `Popover`（floating-ui）拿这两个量推「视口」和「锚点可见性」：
 *   视口被算成 0×0 → `hide()` 中间件报 `referenceHidden` → `Popover` 里的
 *   `if (open && referenceHidden) onOpenChange(false)` 立刻把浮层关掉。
 *
 *   于是这些用例**能不能过全看竞态**：浮层先渲染出来就绿，hide 先到就红。
 *   2026-11-04 的 preflight 就是红在这一片上（单跑 12 轮全绿、全量跑会红）。
 *
 *   补法照 `src/components/ui/__tests__/popover.test.tsx`（那里是浮层的真相源）：
 *   视口补成 jsdom 默认窗口尺寸，矩形给「视口同款」兜底，面板宽高走 offsetWidth/Height。
 *   这里不钉像素位置，所以不需要逐元素塞矩形。
 */
const FALLBACK = {
  width: 1024,
  height: 768,
  left: 0,
  top: 0,
  right: 1024,
  bottom: 768,
  x: 0,
  y: 0,
  toJSON: () => ({}),
} as DOMRect

/* offsetWidth / offsetHeight 是 defineProperty 盖上去的，restoreAllMocks 管不到 ——
   先存下 jsdom 原本的描述符，收尾时原样还回去（别 delete，那会连 jsdom 的 getter 一起没了） */
const OFFSET_BEFORE = {
  width: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth'),
  height: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight'),
}

beforeEach(() => {
  h.models = ['first-model', 'chosen-model']
  h.sameName = false
  toast.calls = []

  Object.defineProperty(document.documentElement, 'clientWidth', {
    value: 1024,
    configurable: true,
  })
  Object.defineProperty(document.documentElement, 'clientHeight', {
    value: 768,
    configurable: true,
  })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => FALLBACK)
  /* floating-ui 量面板宽高走 offsetWidth / offsetHeight，jsdom 里恒为 0 */
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', {
    configurable: true,
    get: () => 320,
  })
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', {
    configurable: true,
    get: () => 240,
  })
})

afterEach(() => {
  act(() => root.render(null))
  vi.restoreAllMocks()
  /* 把 offsetWidth / offsetHeight 的描述符原样还回去（见上面 OFFSET_BEFORE 的说明） */
  for (const [key, descriptor] of [
    ['offsetWidth', OFFSET_BEFORE.width],
    ['offsetHeight', OFFSET_BEFORE.height],
  ] as const) {
    if (descriptor) Object.defineProperty(HTMLElement.prototype, key, descriptor)
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key]
  }
  /* 清掉浮层残留，免得下一个用例看到上一个的门 */
  document.body.querySelectorAll('[role="menu"]').forEach((el) => el.remove())
})

function renderPicker(props: Partial<ComponentProps<typeof CollabPicker>> = {}): void {
  act(() => {
    root.render(
      <CollabPicker
        collab={null}
        model="chosen-model"
        reasoning="high"
        onModel={() => {}}
        onReasoning={() => {}}
        onChange={() => {}}
        {...props}
      />,
    )
  })
}

it('单模型显示唯一可用的服务商及所选模型', () => {
  renderPicker()
  expect(container.querySelector('button')?.textContent).toContain('测试供应商 · chosen-model')
})

async function openPicker(): Promise<void> {
  const button = container.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')
  expect(button).toBeDefined()
  await act(async () => {
    button?.click()
    await Promise.resolve()
  })
  /* 菜单内容是用 portal 挂到 body 的，**不是点了就立刻有**：慢一点的机器（CI runner）
     上要等下一轮微任务 + 一次渲染才出来。以前这里只 await 一次 Promise.resolve()，
     结果 CI 上「切换条还不存在」被判成产品坏了（2026-11-04 CI 连红的第三条）。 */
  for (let i = 0; i < 20 && !switchButton(); i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
    })
  }
}

it('选择第二家同名模型时提交供应商 ID，绑定后显示第二家', async () => {
  h.sameName = true
  const onModel = vi.fn()
  renderPicker({ onModel })
  expect(container.querySelector('button')?.textContent).toContain('未锁定服务商')
  await openPicker()
  const findButton = (text: string) =>
    Array.from(document.body.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === text,
    )
  const second = findButton('第二家供应商')
  expect(second).toBeDefined()
  act(() => second?.click())
  const model = findButton('chosen-model')
  expect(model).toBeDefined()
  act(() => model?.click())
  expect(onModel).toHaveBeenCalledWith('chosen-model', 'second')
  renderPicker({ modelProviderId: 'second' })
  expect(container.querySelector('button')?.textContent).toContain('第二家供应商 · chosen-model')
})

/** 底部那条切换按钮（文案 / aria-label 都认） */
function switchButton(): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll('button')).find(
    (button) =>
      button.getAttribute('aria-label') === '切换为双模型' ||
      button.getAttribute('aria-label') === '切换为单模型',
  ) as HTMLButtonElement | undefined
}

it('同一后端有多个模型时显示用户实际选择，不能总显示第一个模型', () => {
  /*
   * ★ 必须带 providerId：`matchRole`（collabOptions.ts）要求它存在，
   *   缺了就当「异常数据」显示「模型 A / 模型 B」——
   *   因为真机保存选择时总会写入 providerId（2026-11-10 定为设计）。
   *   这里补上它，才测得到本条真正要挡的事：**别总显示第一个模型**。
   */
  renderPicker({
    collab: {
      planner: { kind: 'openai', providerId: 'mock', model: 'chosen-model' },
      executor: { kind: 'openai', providerId: 'mock', model: 'chosen-model' },
    },
  })
  const label = container.querySelector('button')?.textContent ?? ''
  expect(label).toContain('chosen-model')
  expect(label).not.toContain('first-model')
})

it('缺 providerId 的旧选择不冒充模型名（显示占位，不猜）', () => {
  renderPicker({
    collab: {
      planner: { kind: 'openai', model: 'chosen-model' },
      executor: { kind: 'openai', model: 'chosen-model' },
    },
  })
  const label = container.querySelector('button')?.textContent ?? ''
  expect(label).toContain('模型 A')
  expect(label).not.toContain('chosen-model')
})

it('单模型状态显示供应商和当前供应商的模型列表', async () => {
  renderPicker()
  await openPicker()
  expect(document.body.textContent).toContain('测试供应商')
  expect(document.body.textContent).toContain('first-model')
  expect(document.body.textContent).toContain('chosen-model')
})

it('双模型状态显示 A/B 预览，并禁用另一角色已选模型', async () => {
  renderPicker({
    collab: {
      planner: { kind: 'openai', providerId: 'mock', model: 'chosen-model' },
      executor: { kind: 'openai', providerId: 'mock', model: 'first-model' },
    },
  })
  await openPicker()
  /* A/B 预览区（CollabPanels 的 SourceColumn）：两栏各写自己的角色与所选连接 */
  expect(document.body.textContent).toContain('A · 指导模型')
  expect(document.body.textContent).toContain('B · 工作模型')
  expect(document.body.textContent).toContain('测试供应商 · chosen-model')

  const blocked = Array.from(document.body.querySelectorAll('button')).find(
    (button) => button.disabled && button.textContent?.includes('first-model'),
  )
  expect(blocked).toBeDefined()
})

it('★ 只有一个可用模型时，切换条仍然可点 —— 点了说清缺什么，不是变灰没反应', async () => {
  h.models = ['only-model']
  renderPicker()
  await openPicker()

  const toggle = switchButton()
  expect(toggle).toBeDefined()
  expect(toggle?.disabled).toBe(false)

  await act(async () => {
    toggle?.click()
    await Promise.resolve()
  })
  expect(toast.calls.some((call) => call.title.includes('还不能用双模型'))).toBe(true)
})

it('有两个可用模型时，切换条点了就进双模型，并给 A/B 各选一个不同的模型', async () => {
  const onChange = vi.fn()
  renderPicker({ onChange })
  await openPicker()

  await act(async () => {
    switchButton()?.click()
    await Promise.resolve()
  })
  /* switchMode 里先 await bridge.collabStatus() 再 onChange —— 一次微任务等不到 */
  for (let i = 0; i < 20 && onChange.mock.calls.length === 0; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5))
    })
  }
  const picked = onChange.mock.calls[0]?.[0] as {
    planner?: { model?: string }
    executor?: { model?: string }
  }
  expect(picked.planner?.model).toBeTruthy()
  expect(picked.executor?.model).toBeTruthy()
  expect(picked.planner?.model).not.toBe(picked.executor?.model)
})
