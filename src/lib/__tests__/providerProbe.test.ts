import { afterEach, describe, expect, it, vi } from 'vitest'
import { probeConflict, probeProviderModel } from '@/lib/providerProbeApi'

afterEach(() => vi.unstubAllGlobals())

describe('模型能力检测回执', () => {
  it('只把两个明确且相反的布尔值标为冲突', () => {
    expect(probeConflict(true, false)).toBe(true)
    expect(probeConflict(false, true)).toBe(true)
    expect(probeConflict(true, true)).toBe(false)
    expect(probeConflict(null, false)).toBe(false)
    expect(probeConflict(true, null)).toBe(false)
    expect(probeConflict(undefined, false)).toBe(false)
  })

  it('接收三态值，拒绝错交给此模型的回执和非布尔能力', async () => {
    const payload = {
      ok: true,
      at: Date.now(),
      providerId: 'service-a',
      model: 'model-a',
      results: { tool_call: true, vision: null, streaming: false },
      notes: {},
    }
    const probeProvider = vi.fn().mockResolvedValue(payload)
    vi.stubGlobal('workbench', { probeProvider })
    await expect(probeProviderModel('service-a', 'model-a')).resolves.toEqual(payload)
    await expect(probeProviderModel('service-b', 'model-a')).resolves.toMatchObject({ ok: false })
    probeProvider.mockResolvedValue({ ...payload, results: { vision: 'true' } })
    await expect(probeProviderModel('service-a', 'model-a')).resolves.toMatchObject({
      ok: false,
      results: {},
    })
  })
})
