import { vi } from 'vitest'
import type {
  AppConfig,
  ModelCapabilities,
  ModelCapabilityInfo,
  ModelProbeResult,
  ProviderCapabilityMatrix,
  ProviderConfig,
} from '@/types/backend'
import type { ModelCapabilityTesting } from '../ModelCapabilityList'

export const provider: ProviderConfig = {
  id: 'provider-a',
  name: '服务商 A',
  baseUrl: 'https://example.invalid',
  apiKey: '',
  chatPath: '/chat/completions',
  enabled: true,
  hasKey: true,
  models: ['declared', 'measured', 'stale-result', 'empty-probe'],
}

export function declared(
  caps: Partial<ModelCapabilities>,
  source: ModelCapabilityInfo['source'] = {},
): ModelCapabilityInfo {
  return {
    caps: {
      chat: null,
      streaming: null,
      tool_call: null,
      vision: null,
      structured_output: null,
      reasoning: null,
      context_window: null,
      max_output: null,
      attachments: null,
      search: null,
      ...caps,
    },
    source,
    preset: null,
    presetNote: '',
  }
}

export function configWithDeclarations(
  providers?: ProviderCapabilityMatrix['providers'],
): Pick<AppConfig, 'capabilities'> {
  return {
    capabilities: {
      dims: [],
      numeric: [],
      labels: {} as ProviderCapabilityMatrix['labels'],
      models: { declared: declared({ tool_call: true, vision: true }) },
      providers,
      note: '',
    },
  }
}

export function measured(
  model: string,
  results: ModelProbeResult['results'],
  notes: ModelProbeResult['notes'] = {},
): ModelProbeResult {
  return { ok: true, at: 1_700_000_000_000, providerId: provider.id, model, results, notes }
}

export function makeTesting(
  overrides: Partial<ModelCapabilityTesting> = {},
): ModelCapabilityTesting {
  return {
    probes: new Map(),
    stale: new Set(),
    canTest: true,
    start: vi.fn(),
    stop: vi.fn(),
    ...overrides,
  }
}
