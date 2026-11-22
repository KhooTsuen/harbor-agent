import { useEffect, useRef, useState } from 'react'
import { Check, Loader2, Plug, RefreshCw, Trash2 } from 'lucide-react'
import type { ProviderConfig } from '@/types/backend'
import { useConfigStore } from '@/stores/useConfigStore'
import { useConfigSaveStatus } from '@/stores/configSaveStatus'
import {
  canProbeProvider,
  modelProbeView,
  probeScopeOf,
  useModelProbeStore,
} from '@/stores/useModelProbeStore'
import { patchModelCapabilities } from '@/lib/modelCapabilityOverrides'
import { Button } from '@/components/ui/Button'
import { Field } from '@/components/ui/Field'
import { AdvancedPanel } from './AdvancedPanel'
import { ModelCapabilityList } from './ModelCapabilityList'
import { SpecialModelPanel } from './SpecialModelPanel'
import { IconButton } from '@/components/ui/IconButton'
import { colorOf, statusOfTool } from '@/lib/statusLanguage'

/* ══════════════════════════════════════════════════════════════
   单个供应商的编辑卡片

   API Key 从主进程读回来是圆点掩码；写回去时会被 store 过滤掉，
   否则真 key 会被一串圆点覆盖。这是这一页最容易出的 bug。
   ══════════════════════════════════════════════════════════════ */

export interface ProviderCardProps {
  provider: ProviderConfig
}

export function ProviderCard({ provider }: ProviderCardProps) {
  const update = useConfigStore((s) => s.updateProvider)
  const remove = useConfigStore((s) => s.removeProvider)
  const test = useConfigStore((s) => s.testProvider)
  const count = useConfigStore((s) => s.config?.providers.length ?? 1)

  const [keyDraft, setKeyDraft] = useState(provider.apiKey)
  const [modelsDraft, setModelsDraft] = useState(provider.models.join(', '))
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [pullResult, setPullResult] = useState<{ ok: boolean; text: string } | null>(null)
  const probeState = useModelProbeStore((s) => s.providers.get(provider.id))
  const probeView = modelProbeView(provider, probeState)
  const savingConfig = useConfigSaveStatus((s) => s.pending > 0)
  const canProbe = canProbeProvider(provider) && !savingConfig
  const fingerprint = JSON.stringify([
    provider.baseUrl,
    provider.chatPath,
    provider.apiKey,
    provider.hasKey,
    provider.enabled,
    provider.models,
  ])
  const currentFingerprint = useRef(fingerprint)

  /* 外部（重置配置等）改了 provider，输入框要跟着同步 */
  useEffect(() => {
    setKeyDraft(provider.apiKey)
    setModelsDraft(provider.models.join(', '))
  }, [provider.apiKey, provider.models])
  useEffect(() => {
    if (currentFingerprint.current === fingerprint) return
    currentFingerprint.current = fingerprint
    setResult(null)
  }, [fingerprint])

  async function runTest(): Promise<void> {
    const tested = fingerprint
    setTesting(true)
    setResult(null)
    const res = await test(provider.id)
    setTesting(false)
    if (currentFingerprint.current !== tested) return
    setResult(
      res.ok
        ? { ok: true, text: `连上了，模型 ${res.model ?? '未知'}` }
        : { ok: false, text: res.error ?? '连接失败' },
    )
  }

  /** 拉取并保存新清单后，把本次读到的模型交给能力检测队列。 */
  async function fetchModels(): Promise<void> {
    setPullResult(null)
    const pulled = await useModelProbeStore.getState().pull(provider.id)
    setPullResult({ ok: pulled.ok, text: pulled.ok ? `拉到 ${pulled.count} 个模型` : pulled.error })
  }

  return (
    <div className="acrylic-card">
      <div className="flex items-center gap-2">
        <Plug size={14} className="shrink-0 text-fg-tertiary" />
        <input
          value={provider.name}
          onChange={(e) => void update(provider.id, { name: e.target.value })}
          aria-label="供应商名称"
          className="min-w-0 flex-1 bg-transparent text-dense font-medium text-fg-primary focus:outline-none"
        />
        <label className="flex shrink-0 items-center gap-1.5 text-2xs text-fg-tertiary">
          <input
            type="checkbox"
            checked={provider.enabled}
            onChange={(e) => void update(provider.id, { enabled: e.target.checked })}
            className="accent-[var(--text-primary)]"
          />
          启用
        </label>
        {count > 1 ? (
          <IconButton label="删除这个供应商" size={28} onClick={() => void remove(provider.id)}>
            <Trash2 size={13} />
          </IconButton>
        ) : null}
      </div>

      <div className="mt-3 flex flex-col gap-2">
        <label className="block">
          <span className="mb-1 block text-2xs text-fg-tertiary">接口地址（baseUrl）</span>
          <Field
            value={provider.baseUrl}
            onChange={(v) => void update(provider.id, { baseUrl: v })}
            placeholder="https://api.deepseek.com/v1"
            spellCheck={false}
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-2xs text-fg-tertiary">
            API Key
            <span className="ml-1.5 text-fg-tertiary/70">
              （保存在本机加密凭据中，配置只记录引用；界面上不回显）
            </span>
          </span>
          <Field
            type="password"
            value={keyDraft}
            onChange={(v) => {
              setKeyDraft(v)
              setResult(null)
              void update(provider.id, { apiKey: v })
            }}
            placeholder="sk-…"
            spellCheck={false}
          />
        </label>

        <div className="grid grid-cols-2 gap-2">
          <label className="block">
            <span className="mb-1 block text-2xs text-fg-tertiary">对话路径</span>
            <Field
              value={provider.chatPath}
              onChange={(v) => void update(provider.id, { chatPath: v })}
              placeholder="/chat/completions"
              spellCheck={false}
            />
            <span className="mt-1 block text-2xs text-fg-tertiary">
              接口地址含 /v1 时，Responses 填 /responses，Claude 填 /messages。 Gemini 地址含
              /v1beta 时，填写 {'/models/{model}:streamGenerateContent'}。 本机 Ollama 使用
              http://127.0.0.1:11434 和 /api/chat。
            </span>
          </label>
          <div className="min-w-0">
            <span className="mb-1 flex items-center gap-2 text-2xs text-fg-tertiary">
              <span>模型列表</span>
              <button
                type="button"
                onClick={() => void fetchModels()}
                disabled={!canProbe || probeView.pulling || Boolean(probeView.progress)}
                title="拉取新列表，再为没有有效结果的模型发送检测请求，可能产生费用"
                className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 transition-colors hover:bg-bg-hover hover:text-fg-primary disabled:opacity-50"
              >
                {probeView.pulling ? (
                  <Loader2 size={11} className="animate-spin" />
                ) : (
                  <RefreshCw size={11} />
                )}
                {probeView.pulling ? '拉取中…' : '拉取并检测'}
              </button>
            </span>
            <Field
              value={modelsDraft}
              aria-label="模型列表（逗号分隔）"
              onChange={(v) => {
                setModelsDraft(v)
                void update(provider.id, {
                  models: v
                    .split(',')
                    .map((m) => m.trim())
                    .filter(Boolean),
                })
              }}
              placeholder="deepseek-chat, deepseek-reasoner"
              spellCheck={false}
            />
          </div>
        </div>
        {pullResult ? (
          <p
            role="status"
            className="text-2xs"
            style={{ color: colorOf(statusOfTool(pullResult.ok)) }}
          >
            {pullResult.text}
          </p>
        ) : null}

        <ModelCapabilityList
          provider={provider}
          testing={{
            ...probeView,
            canTest: canProbe && !probeView.pulling,
            start: (models, mode) => {
              void useModelProbeStore.getState().start(provider.id, models, mode)
            },
            stop: () => useModelProbeStore.getState().stop(provider.id),
          }}
          save={(model, patch) =>
            update(provider.id, (current) =>
              probeScopeOf(current) === probeScopeOf(provider) &&
              useModelProbeStore.getState().providers.get(provider.id)?.revision ===
                probeState?.revision
                ? patchModelCapabilities(current, model, patch)
                : undefined,
            )
          }
        />
        <SpecialModelPanel
          key={JSON.stringify([
            provider.id,
            provider.baseUrl,
            provider.chatPath,
            provider.credentialRef,
          ])}
          provider={provider}
        />
      </div>

      <div className="mt-3 flex items-center gap-2">
        <Button size="sm" variant="secondary" loading={testing} onClick={() => void runTest()}>
          测试连接
        </Button>

        {result ? (
          <span
            className="flex items-center gap-1 text-2xs"
            style={{ color: colorOf(statusOfTool(result.ok)) }}
            role="status"
            aria-live="polite"
          >
            {result.ok ? <Check size={11} /> : null}
            {result.text}
          </span>
        ) : null}
      </div>

      <AdvancedPanel provider={provider} />
    </div>
  )
}
