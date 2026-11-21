import { ArrowRight, FolderOpen } from 'lucide-react'
import { Button } from '@/components/ui/Button'

export function WorkdirStep({
  workdir,
  onChoose,
  onBack,
  onNext,
}: {
  workdir: string
  onChoose: () => void
  onBack: () => void
  onNext: () => void
}) {
  return (
    <>
      <h1 tabIndex={-1} className="text-lg text-fg-primary">
        选个工作目录
      </h1>
      <p className="mt-1.5 text-dense leading-relaxed text-fg-secondary">
        不选也行，会用软件自带的 workspace。
      </p>
      <div className="mt-4 flex items-center gap-2">
        <div className="min-w-0 flex-1 truncate rounded-base border border-line-hairline bg-bg-surface px-3 py-2 font-mono text-2xs text-fg-secondary">
          {workdir || '（用默认 workspace）'}
        </div>
        <Button variant="secondary" size="sm" icon={<FolderOpen size={13} />} onClick={onChoose}>
          选目录
        </Button>
      </div>
      <div className="mt-5 flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onBack}>
          上一步
        </Button>
        <Button variant="primary" size="sm" icon={<ArrowRight size={13} />} onClick={onNext}>
          下一步
        </Button>
      </div>
    </>
  )
}
