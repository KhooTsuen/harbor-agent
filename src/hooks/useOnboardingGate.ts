import { useState } from 'react'
import { useConfigStore } from '@/stores/useConfigStore'
import { useRealBackend } from '@/lib/backend'
import { isLocalOllama } from '@/lib/providerModelMetadata'

/** 弹出首次引导，或用 ?onboarding 在浏览器预览中调试。 */

export function useOnboardingGate(): boolean {
  const config = useConfigStore((s) => s.config)
  const [showAtStartup, setShowAtStartup] = useState<boolean | null>(null)

  const forced =
    typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('onboarding')

  // 只按首次加载的配置判断；引导自己保存的密钥不能触发关闭。
  const hasConfiguredProvider = config?.providers.some(
    (p) =>
      p.enabled && (p.kind === 'codex-cli' || isLocalOllama(p) || (p.hasKey && p.baseUrl.trim())),
  )
  const start = Boolean(config && !config.general.onboardingDismissed && !hasConfiguredProvider)
  if (useRealBackend && showAtStartup === null && config) setShowAtStartup(start)

  return (
    forced || (useRealBackend && (showAtStartup ?? start) && !config?.general.onboardingDismissed)
  )
}
