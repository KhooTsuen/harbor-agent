import type { AppConfig } from '@/types/backend'
import type { Thread } from '@/types'
import { isLocalOllama } from '@/lib/providerModelMetadata'

export function providerIssue(
  config: AppConfig,
  providerId: string,
  model?: string,
): string | null {
  const provider = config.providers.find((item) => item.id === providerId)
  if (!provider) return '所选模型的连接已删除，请重新选择模型'
  if (!provider.enabled) return `${provider.name} 尚未启用`
  if (provider.kind !== 'codex-cli' && !provider.hasKey && !isLocalOllama(provider))
    return `${provider.name} 尚未配置 API Key`
  if (provider.kind !== 'codex-cli' && !provider.baseUrl?.trim())
    return `${provider.name} 尚未配置接口地址`
  if (model && !provider.models.includes(model)) return `${provider.name} 不再提供所选模型`
  return null
}

export function configuredModelProviders(providers: AppConfig['providers'], model: string) {
  return providers.filter(
    (item) =>
      item.enabled &&
      (item.kind === 'codex-cli' ||
        ((item.hasKey || isLocalOllama(item)) && item.baseUrl?.trim())) &&
      (!item.models.length || item.models.includes(model)),
  )
}

export function connectionIssue(
  config: AppConfig | null,
  model: string,
  collab: Thread['collab'] | null,
  modelProviderId?: string,
): string | null {
  if (!config) return '连接配置尚未载入，请打开模型设置检查'
  if (collab) {
    if (!collab.planner || !collab.executor) return '请先为指导与执行两个角色选择模型'
    for (const role of [collab.planner, collab.executor]) {
      if (!role) continue
      if (!role.providerId) return '协作模型尚未选好连接'
      const issue = providerIssue(config, role.providerId, role.model)
      if (issue) return issue
    }
    return null
  }
  if (!model) return '尚未选择模型'
  if (modelProviderId) return providerIssue(config, modelProviderId, model)
  const matching = config.providers.filter((item) => item.models.includes(model))
  if (configuredModelProviders(config.providers, model).length) return null
  const provider = matching[0]
  return provider ? providerIssue(config, provider.id, model) : '所选模型没有可用连接'
}
