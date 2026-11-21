import type { ModelCapabilities, ProviderConfig } from '@/types/backend'

/** 只保存显式修改的维度。null 删除覆盖，内核会重新应用预设。 */
export function patchModelCapabilities(
  provider: ProviderConfig,
  model: string,
  patch: Partial<ModelCapabilities>,
): Partial<ProviderConfig> | undefined {
  if (provider.kind === 'codex-cli' || !provider.models.includes(model)) return undefined
  const overrides = { ...provider.modelCapabilities }
  const current = Object.hasOwn(overrides, model) ? overrides[model] : undefined
  const next = Object.fromEntries(
    Object.entries({ ...current, ...patch }).filter(
      ([, value]) => value !== null && value !== undefined,
    ),
  )
  if (Object.keys(next).length) return { modelCapabilities: { ...overrides, [model]: next } }
  delete overrides[model]
  return { modelCapabilities: overrides }
}
