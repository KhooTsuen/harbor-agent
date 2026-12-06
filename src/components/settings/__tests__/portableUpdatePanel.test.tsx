import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { PortableUpdatePanel } from '../tabs/PortableUpdatePanel'

it('显示恢复命令，刷新后不保留旧的操作提示', async () => {
  const host = document.createElement('div')
  const root = createRoot(host)
  const portableUpdateStatus = vi.fn()
  portableUpdateStatus.mockResolvedValueOnce({
    build: null,
    repository: 'E:\\CodexWorkbench',
    sync: { state: 'rolling-back', transaction: 'backup-fixture', actions: ['--rollback'] },
  })
  portableUpdateStatus.mockRejectedValueOnce(new Error('离线读取失败'))
  const copy = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('clipboard', { writeText: copy })
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } })
  vi.stubGlobal('workbench', { portableUpdateStatus })
  try {
    await act(async () => root.render(<PortableUpdatePanel />))
    expect(host.textContent).toContain('回滚尚未完成')
    expect(host.textContent).toContain('node tools/sync-candidate-three.mjs --rollback')
    expect(host.textContent).not.toContain('--resume')
    await act(async () =>
      host.querySelector<HTMLButtonElement>('[aria-label="复制恢复旧程序命令"]')?.click(),
    )
    expect(copy).toHaveBeenCalledWith('node tools/sync-candidate-three.mjs --rollback')
    await act(async () =>
      [...host.querySelectorAll('button')]
        .find((button) => button.textContent?.includes('刷新状态'))
        ?.click(),
    )
    expect(host.textContent).toContain('无法读取本地同步状态')
    expect(host.textContent).not.toContain('--rollback')
    expect(portableUpdateStatus).toHaveBeenCalledTimes(2)
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
