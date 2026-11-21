import { useLayoutEffect, useRef, type ReactNode } from 'react'
import type { Step } from './StepDots'

export function OnboardingDialog({ step, children }: { step: Step; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    dialog.showModal()
    return () => dialog.close()
  }, [])

  useLayoutEffect(() => {
    ref.current?.querySelector<HTMLElement>('h1')?.focus()
  }, [step])

  return (
    <dialog
      ref={ref}
      aria-label="首次启动引导"
      onCancel={(event) => event.preventDefault()}
      onKeyDown={(event) => event.stopPropagation()}
      className="m-auto max-h-[92vh] w-[min(560px,92vw)] overflow-y-auto rounded-lg border border-line-subtle bg-bg-raised p-6 text-fg-primary shadow-xl backdrop:bg-bg-base/95 backdrop:backdrop-blur-sm"
    >
      {children}
    </dialog>
  )
}
