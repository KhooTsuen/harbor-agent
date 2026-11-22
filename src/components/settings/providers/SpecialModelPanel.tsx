import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/Button'
import type { ProviderConfig } from '@/types/backend'
import type {
  SpecialModelAsset,
  SpecialModelOperation,
  SpecialModelResult,
} from '@/types/specialModel'
import { sampleAudio } from './specialModelSampleAudio'

const operations: Record<SpecialModelOperation, string> = {
  transcribe: '语音转写',
  speech: '语音合成',
  video: '视频生成',
  embedding: '向量嵌入',
  rerank: '重排',
  image: '图像生成',
}

function encodeAudio(file: File): Promise<string> {
  if (file.size > 4 * 1024 * 1024) return Promise.reject(new Error('音频文件不能超过 4 MiB'))
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('无法读取音频文件'))
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.readAsDataURL(file)
  })
}

function sample(operation: SpecialModelOperation): Record<string, unknown> {
  switch (operation) {
    case 'transcribe':
      return { base64: sampleAudio(), mime: 'audio/wav', filename: 'test.wav' }
    case 'speech':
      return { text: 'Test.', voice: 'alloy' }
    case 'embedding':
      return { text: 'A short sample for embedding.' }
    case 'rerank':
      return { query: 'weather', documents: ['Weather forecast', 'Pencil'], topN: 2 }
    case 'image':
      return { prompt: 'A plain blue circle on a white background.' }
    case 'video':
      return { prompt: 'A stationary shot of a blue circle on a white background.' }
  }
}

function assetLink(asset: SpecialModelAsset, index: number) {
  if (
    asset.base64 &&
    /^(?:image\/(?:png|jpeg|webp|gif)|audio\/(?:mpeg|wav|ogg|flac)|video\/(?:mp4|webm))$/.test(
      asset.mime ?? '',
    )
  ) {
    return (
      <a
        key={index}
        className="underline"
        href={`data:${asset.mime};base64,${asset.base64}`}
        download={`model-result-${index + 1}.${asset.mime?.split('/')[1]}`}
      >
        保存结果 {index + 1}
      </a>
    )
  }
  if (asset.url?.startsWith('https://'))
    return (
      <a key={index} className="underline" href={asset.url} target="_blank" rel="noreferrer">
        打开结果 {index + 1}
      </a>
    )
  return null
}

export function SpecialModelPanel({ provider }: { provider: ProviderConfig }) {
  const [operation, setOperation] = useState<SpecialModelOperation>('embedding')
  const [available, setAvailable] = useState<SpecialModelOperation[]>([])
  useEffect(() => {
    let active = true
    const list = window.workbench?.getSpecialModelOperations
    if (list) {
      void list(provider.id)
        .then((value) => {
          if (!active) return
          const supported = Array.isArray(value)
            ? value.filter((name) => Object.hasOwn(operations, name))
            : []
          setAvailable(supported)
          setOperation((previous) =>
            supported.includes(previous) ? previous : (supported[0] ?? 'embedding'),
          )
        })
        .catch(() => {
          if (active) setAvailable([])
        })
    }
    return () => {
      active = false
    }
  }, [provider.id, provider.enabled, provider.baseUrl, provider.chatPath])
  const [picked, setPicked] = useState('')
  const [text, setText] = useState('')
  const [documents, setDocuments] = useState('')
  const [voice, setVoice] = useState('alloy')
  const [file, setFile] = useState<File>()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<SpecialModelResult>()
  const lock = useRef(false)
  const model = provider.models.includes(picked) ? picked : (provider.models[0] ?? '')
  if (!provider.models.length || !available.length) return null

  async function execute(mode: 'run' | 'sample' | 'poll') {
    const invoke = window.workbench?.runSpecialModel
    if (lock.current || !provider.enabled || !model || !invoke) return
    lock.current = true
    setBusy(true)
    try {
      let input: Record<string, unknown>
      if (mode === 'poll') {
        if (operation !== 'video' || !result?.jobId) return
        input = { jobId: result.jobId }
      } else if (mode === 'sample') {
        input = sample(operation)
        if (
          operation === 'speech' &&
          /^https:\/\/api\.siliconflow\.(cn|com)(?:\/|$)/i.test(provider.baseUrl)
        ) {
          input.voice = `${model}:alex`
        }
      } else if (operation === 'transcribe') {
        if (!file) throw new Error('请选择音频文件')
        input = { base64: await encodeAudio(file), mime: file.type, filename: file.name }
      } else if (operation === 'speech') input = { text, voice }
      else if (operation === 'embedding') input = { text }
      else if (operation === 'rerank')
        input = { query: text, documents: documents.split(/\r?\n/).filter((line) => line.trim()) }
      else input = { prompt: text }
      setResult(await invoke({ providerId: provider.id, model, operation, input }))
    } catch (error) {
      setResult({
        ok: false,
        status: 'failed',
        error: error instanceof Error ? error.message : '调用失败',
      })
    } finally {
      lock.current = false
      setBusy(false)
    }
  }

  return (
    <details className="mt-2 space-y-2 rounded border border-line-hairline p-2 text-2xs text-fg-secondary">
      <summary className="cursor-pointer font-medium text-fg-primary">非聊天模型</summary>
      <p>执行和样例检测会向服务商发送请求，可能产生费用。具体操作取决于接口和模型。</p>
      <div className="flex flex-wrap gap-3">
        <label>
          模型{' '}
          <select
            value={model}
            disabled={busy}
            onChange={(event) => {
              setPicked(event.target.value)
              setResult(undefined)
            }}
          >
            {provider.models.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
        <label>
          操作{' '}
          <select
            value={operation}
            disabled={busy}
            onChange={(event) => {
              setOperation(event.target.value as SpecialModelOperation)
              setResult(undefined)
            }}
          >
            {available.map((id) => (
              <option key={id} value={id}>
                {operations[id]}
              </option>
            ))}
          </select>
        </label>
      </div>
      {operation === 'transcribe' ? (
        <label>
          音频文件{' '}
          <input
            type="file"
            accept="audio/*,video/mp4"
            disabled={busy}
            onChange={(event) => setFile(event.target.files?.[0])}
          />
        </label>
      ) : (
        <label className="block">
          {operation === 'rerank'
            ? '查询'
            : operation === 'image' || operation === 'video'
              ? '提示词'
              : '文本'}
          <textarea
            className="block w-full rounded border border-line-hairline bg-bg-subtle p-1"
            value={text}
            maxLength={8000}
            disabled={busy}
            onChange={(event) => setText(event.target.value)}
          />
        </label>
      )}
      {operation === 'speech' ? (
        <label>
          音色{' '}
          <input
            value={voice}
            maxLength={80}
            disabled={busy}
            onChange={(event) => setVoice(event.target.value)}
          />
        </label>
      ) : null}
      {operation === 'rerank' ? (
        <label className="block">
          候选文档，每行一条
          <textarea
            className="block w-full rounded border border-line-hairline bg-bg-subtle p-1"
            value={documents}
            maxLength={16000}
            disabled={busy}
            onChange={(event) => setDocuments(event.target.value)}
          />
        </label>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy || !provider.enabled} onClick={() => void execute('run')}>
          执行
        </Button>
        <Button
          size="sm"
          disabled={busy || !provider.enabled}
          onClick={() => void execute('sample')}
        >
          用样例检测
        </Button>
        {operation === 'video' &&
        result?.jobId &&
        (result.status === 'pending' ||
          (result.status === 'failed' && result.code !== 'provider_failed')) ? (
          <Button size="sm" disabled={busy} onClick={() => void execute('poll')}>
            查询视频状态
          </Button>
        ) : null}
      </div>
      {busy ? <p role="status">请求中</p> : null}
      {result?.status === 'failed' ? <p role="status">{result.error}</p> : null}
      {result?.status === 'pending' ? (
        <p role="status">视频任务已提交，任务号 {result.jobId}</p>
      ) : null}
      {result?.status === 'succeeded' ? (
        <div role="status" className="space-y-1 break-words">
          <p>接口已返回有效结果</p>
          {result.text ? <p className="whitespace-pre-wrap">{result.text}</p> : null}
          {result.embeddings ? (
            <p>
              返回 {result.embeddings.length} 个向量，各 {result.embeddings[0]?.length} 维
            </p>
          ) : null}
          {result.results?.map(({ index, score }) => (
            <p key={index}>
              文档 {index + 1}，得分 {score}
            </p>
          ))}
          <div className="flex flex-wrap gap-2">{(result.images ?? [result]).map(assetLink)}</div>
        </div>
      ) : null}
    </details>
  )
}
