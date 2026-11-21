import { useState } from 'react'
import { ArrowRight, Check, KeyRound, Sparkles, X } from 'lucide-react'
import { WorkdirStep } from './WorkdirStep'
import type { AppConfig } from '@/types/backend'
import { useConfigStore } from '@/stores/useConfigStore'
import { useUIStore } from '@/stores/useUIStore'
import { useThreadStore } from '@/stores/useThreadStore'
import { Button } from '@/components/ui/Button'
import { DoneStep } from './DoneStep'
import { Field } from '@/components/ui/Field'
import { DEFAULT_PRESET, PRESETS } from './presets'
import { StepDots, type Step } from './StepDots'
import { colorOf, statusOfTool } from '@/lib/statusLanguage'
import { OnboardingDialog } from './OnboardingDialog'
import { useRealBackend } from '@/lib/backend'

export function Onboarding({ config }: { config: AppConfig }) {
  const [step, setStep] = useState<Step>('welcome')
  const [presetId, setPresetId] = useState('deepseek')
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState(DEFAULT_PRESET.baseUrl)
  const [model, setModel] = useState(DEFAULT_PRESET.model)
  const [testing, setTesting] = useState(false)
  const [tested, setTested] = useState<{ ok: boolean; text: string } | null>(null)
  const [workdir, setWorkdir] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [closed, setClosed] = useState(false)

  const updateProvider = useConfigStore((s) => s.updateProvider)
  const patchGeneral = useConfigStore((s) => s.patchGeneral)
  const testProvider = useConfigStore((s) => s.testProvider)
  const chooseWorkdirFromStore = useConfigStore((s) => s.chooseWorkdir)
  const showToast = useUIStore((s) => s.showToast)
  const setInput = useThreadStore((s) => s.setInput)

  const preset = PRESETS.find((p) => p.id === presetId) ?? DEFAULT_PRESET
  const isCustom = presetId === 'custom'

  function choosePreset(id: string): void {
    const next = PRESETS.find((p) => p.id === id)
    if (!next) return
    if (id !== presetId) setApiKey('')
    setPresetId(id)
    setBaseUrl(next.baseUrl)
    setModel(next.model)
    setTested(null)
  }
  const target = config.providers.find((provider) => provider.kind !== 'codex-cli')
  const busy = saving || testing

  async function saveProvider(): Promise<string | null> {
    if (!target || !apiKey.trim() || !baseUrl.trim() || !model.trim()) {
      setTested({
        ok: false,
        text: target
          ? '请填写接口地址、API Key 和模型名。'
          : '请跳过引导，在模型设置中添加 API 供应商。',
      })
      return null
    }
    const ok = await updateProvider(target.id, {
      name: preset.name,
      baseUrl: baseUrl.trim(),
      apiKey: apiKey.trim(),
      models: [model.trim()],
      enabled: true,
    })
    if (!ok) setTested({ ok: false, text: '模型设置未保存，请检查数据目录或凭证库后重试。' })
    return ok ? target.id : null
  }

  async function test(): Promise<void> {
    setTesting(true)
    setTested(null)
    try {
      const id = await saveProvider()
      if (!id) return
      const result = await testProvider(id)
      setTested(
        result.ok
          ? { ok: true, text: `连上了，模型 ${result.model ?? model}` }
          : { ok: false, text: result.error ?? '连不上' },
      )
    } finally {
      setTesting(false)
    }
  }

  async function advance(): Promise<void> {
    setSaving(true)
    try {
      if (await saveProvider()) setStep('workdir')
    } finally {
      setSaving(false)
    }
  }

  async function chooseWorkdir(): Promise<void> {
    const ok = await chooseWorkdirFromStore()
    if (ok) setWorkdir(useConfigStore.getState().workdir)
  }

  async function finish(action: 'finish' | 'example' | 'skip'): Promise<void> {
    if (!useRealBackend && action === 'skip') {
      setClosed(true)
      return
    }
    setSaving(true)
    setSaveError('')
    try {
      const ok = await patchGeneral({
        ...(action === 'skip' ? {} : { workdir: workdir || config.general.workdir }),
        onboarded: true,
        onboardingDismissed: true,
      })
      if (!ok) {
        setSaveError('引导进度未保存。请检查数据目录是否可写，然后重试。')
        return
      }
      if (action === 'example') {
        setInput(
          '请只读检查当前工作目录：列出顶层文件，并告诉我你建议先从哪里开始。不要修改任何文件。',
        )
      }
      setClosed(true)
      showToast(action === 'skip' ? 'info' : 'success', action === 'skip' ? '已跳过' : '设置好了')
    } finally {
      setSaving(false)
    }
  }

  if (closed) return null

  return (
    <OnboardingDialog step={step}>
      <div>
        {/* 顶部：步骤点 + 跳过 */}
        <div className="mb-5 flex items-center justify-between">
          <StepDots current={step} />
          <button
            type="button"
            disabled={busy}
            onClick={() => void finish('skip')}
            className="flex items-center gap-1 text-2xs text-fg-tertiary transition-colors hover:text-fg-primary"
          >
            <X size={12} />
            跳过，我自己配
          </button>
        </div>

        {step === 'welcome' ? (
          <>
            <Sparkles size={26} className="mb-3 text-fg-secondary" />
            <h1 tabIndex={-1} className="text-lg text-fg-primary">
              先配一下模型
            </h1>
            <p className="mt-2 text-dense leading-relaxed text-fg-secondary">
              连接模型、选择工作目录，再试一条只读示例。密钥保存在本机凭证库中。
            </p>
            <div className="mt-5 flex justify-end">
              <Button
                variant="primary"
                icon={<ArrowRight size={14} />}
                onClick={() => setStep('provider')}
              >
                开始
              </Button>
            </div>
          </>
        ) : null}

        {step === 'provider' ? (
          <>
            <h1 tabIndex={-1} className="text-lg text-fg-primary">
              选模型服务
            </h1>
            <p className="mt-1.5 text-dense leading-relaxed text-fg-secondary">
              挑一家，把它的 API Key 粘进来。Key
              会交给系统凭证库保存，不会发给除这家服务之外的任何人。
            </p>

            <fieldset disabled={busy}>
              <div className="mt-4 flex flex-wrap gap-1.5">
                {PRESETS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => choosePreset(p.id)}
                    className="rounded-base border px-2.5 py-1 text-2xs transition-colors"
                    style={{
                      borderColor:
                        presetId === p.id ? 'var(--border-focus)' : 'var(--border-hairline)',
                      color: presetId === p.id ? 'var(--border-focus)' : 'var(--text-secondary)',
                    }}
                  >
                    {p.name}
                  </button>
                ))}
              </div>

              <div className="mt-4 flex flex-col gap-3">
                {isCustom ? (
                  <label className="block">
                    <span className="mb-1 block text-2xs text-fg-tertiary">
                      接口地址（baseUrl）
                    </span>
                    <Field
                      value={baseUrl}
                      onChange={setBaseUrl}
                      placeholder="https://example.com/v1"
                    />
                  </label>
                ) : null}

                <label className="block">
                  <span className="mb-1 block text-2xs text-fg-tertiary">API Key</span>
                  <Field type="password" value={apiKey} onChange={setApiKey} placeholder="sk-..." />
                </label>

                <label className="block">
                  <span className="mb-1 block text-2xs text-fg-tertiary">模型名</span>
                  <Field value={model} onChange={setModel} placeholder={preset.model || 'gpt-4o'} />
                  <span className="mt-1 block text-2xs text-fg-tertiary">
                    填错了也能改，之后在「设置 → 模型」里。
                  </span>
                </label>
              </div>
            </fieldset>
            {tested ? (
              <p
                className="mt-3 flex items-start gap-1.5 text-2xs"
                style={{ color: colorOf(statusOfTool(tested.ok)) }}
                role="status"
              >
                {tested.ok ? <Check size={12} className="mt-0.5 shrink-0" /> : null}
                <span className="break-words">{tested.text}</span>
              </p>
            ) : null}

            <div className="mt-5 flex items-center justify-between">
              <Button
                variant="ghost"
                size="sm"
                icon={<KeyRound size={13} />}
                loading={testing}
                disabled={saving}
                onClick={() => void test()}
              >
                测试连接
              </Button>
              <div className="flex gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => setStep('welcome')}
                >
                  上一步
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<ArrowRight size={13} />}
                  disabled={testing}
                  loading={saving}
                  onClick={() => void advance()}
                >
                  下一步
                </Button>
              </div>
            </div>
          </>
        ) : null}

        {step === 'workdir' ? (
          <WorkdirStep
            workdir={workdir || config.general.workdir}
            onChoose={() => void chooseWorkdir()}
            onBack={() => setStep('provider')}
            onNext={() => setStep('done')}
          />
        ) : null}

        {saveError ? (
          <p className="mt-3 text-xs text-danger" role="alert">
            {saveError}
          </p>
        ) : null}
        {step === 'done' ? (
          <DoneStep
            saving={saving}
            onFinish={() => void finish('finish')}
            onSafeExample={() => void finish('example')}
          />
        ) : null}
      </div>
    </OnboardingDialog>
  )
}
