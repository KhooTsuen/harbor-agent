import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { SpecialModelPanel } from '../SpecialModelPanel'
import { sampleAudio } from '../specialModelSampleAudio'
import { provider } from './modelCapabilityFixtures'

it('非聊天入口仅显示可用操作，视频查询沿用任务号', async () => {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const runSpecialModel = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, status: 'pending', jobId: 'job-fixture' })
    .mockResolvedValueOnce({
      ok: true,
      status: 'succeeded',
      url: 'https://fixture.invalid/video.mp4',
    })
  vi.stubGlobal('workbench', { getSpecialModelOperations: async () => ['video'], runSpecialModel })
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent === label)
    if (!button) throw new Error(label)
    await act(async () => button.click())
  }
  try {
    await act(async () => root.render(<SpecialModelPanel provider={provider} />))
    expect([...host.querySelectorAll('select')][1]?.value).toBe('video')
    expect(runSpecialModel).not.toHaveBeenCalled()
    await click('用样例检测')
    expect(runSpecialModel.mock.calls[0][0]).toMatchObject({
      operation: 'video',
      input: { prompt: expect.any(String) },
    })
    await click('查询视频状态')
    expect(runSpecialModel.mock.calls[1][0].input).toEqual({ jobId: 'job-fixture' })
    expect(host.querySelector('a')?.href).toBe('https://fixture.invalid/video.mp4')
  } finally {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

it('转写样例是长度正确的 PCM WAV', () => {
  const bytes = Buffer.from(sampleAudio(), 'base64')
  expect(bytes.toString('ascii', 0, 4)).toBe('RIFF')
  expect(bytes.readUInt32LE(4)).toBe(bytes.length - 8)
  expect(bytes.readUInt32LE(40)).toBe(bytes.length - 44)
})
