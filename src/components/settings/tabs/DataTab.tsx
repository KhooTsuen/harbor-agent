import { useState } from 'react'
import { Download, FileDown, FileJson, Stethoscope, Upload } from 'lucide-react'
import { useAppStore } from '@/stores/useAppStore'
import { useUIStore } from '@/stores/useUIStore'
import { saveText, copyDiagnostics, saveDiagnostics, pickJsonFile } from '@/lib/backend'
import { migrateImport } from '@/lib/migrations'
import { findSecretLikeValue, saveThreadMarkdown, scrubForExport } from '@/lib/dataPortExport'
import { resetAllSettings } from '@/lib/resetAllSettings'
import { Button } from '@/components/ui/Button'
import { Row, SectionTitle } from '../parts'
import { BackupPanel } from './BackupPanel'
import { DataPortPanel } from '../panels/DataPortPanel'
import { ImageSaveTab } from './ImageSaveTab'
import { DownloadSaveTab } from './DownloadSaveTab'

/* ══════════════════════════════════════════════════════════════
   设置 → 数据与隐私

   导出（Markdown / JSON）、重置设置；清空会话统一走上方删前备份入口。
   所有危险操作都走权限确认（二次确认）。
   ══════════════════════════════════════════════════════════════ */

export function DataTab() {
  const threads = useAppStore((s) => s.threads)
  const activeThreadId = useAppStore((s) => s.activeThreadId)

  const applyImport = useAppStore((s) => s.applyImport)
  const askPermission = useUIStore((s) => s.askPermission)
  const showToast = useUIStore((s) => s.showToast)

  const activeThread = threads.find((t) => t.id === activeThreadId)
  const [busy, setBusy] = useState<'copy' | 'save' | ''>('')

  /** 诊断包：生成后复制或存文件 */
  async function runDiagnostics(kind: 'copy' | 'save'): Promise<void> {
    setBusy(kind)
    if (kind === 'copy') {
      const result = await copyDiagnostics()
      setBusy('')
      if (!result.ok) {
        showToast('error', '生成失败', result.error)
        return
      }
      showToast(
        result.errorCount && result.errorCount > 0 ? 'warning' : 'success',
        '诊断信息已复制',
        result.errorCount
          ? `含 ${result.errorCount} 条 ERROR/WARN，直接粘给我就行`
          : '直接粘给我就行',
      )
      return
    }

    const result = await saveDiagnostics()
    setBusy('')
    if (result.canceled) return
    if (!result.ok) {
      showToast('error', '保存失败', result.error)
      return
    }
    showToast('success', '已保存', result.path)
  }

  async function exportCurrentThread(): Promise<void> {
    if (!activeThread) return
    const result = await saveThreadMarkdown(activeThread)
    if (result.ok) showToast('success', '已导出', result.path ?? '')
    else if (!result.canceled) showToast('error', '导出失败', result.error)
  }

  async function exportAllJson(): Promise<void> {
    const payload = {
      exportedAt: new Date().toISOString(),
      version: 1,
      threads,
    }
    const { value } = scrubForExport(payload)
    if (findSecretLikeValue(value)) {
      showToast('error', '导出失败', '内容仍含疑似凭证，未写入文件')
      return
    }
    const result = await saveText('harbor-export.json', JSON.stringify(value, null, 2))
    if (result.ok) showToast('success', '已导出', result.path ?? '')
    else if (!result.canceled) showToast('error', '导出失败', result.error)
  }

  async function importData(): Promise<void> {
    const file = await pickJsonFile()
    if (!file.ok) {
      if (!file.canceled) showToast('error', '读文件失败', file.error)
      return
    }

    let raw: unknown
    try {
      raw = JSON.parse(file.content ?? '')
    } catch {
      showToast('error', '不是合法的 JSON', '检查一下文件是不是被改坏了')
      return
    }

    const result = migrateImport(raw)
    if (result.threads.length === 0 && result.projects.length === 0) {
      showToast('error', '没有可导入的内容', result.warnings[0] ?? '文件里没有线程')
      return
    }

    const added = await applyImport({ threads: result.threads, projects: result.projects })

    if (result.warnings.length > 0) {
      showToast('warning', `导入完成，有 ${result.warnings.length} 处提示`, result.warnings[0])
    } else {
      showToast('success', '导入完成', `新增 ${added.threads} 条对话、${added.projects} 个项目`)
    }
  }

  return (
    /* gap-2 = 和 .settings-body 同一个节奏；包层不带 gap 的话卡片会贴成一片 */
    <div className="flex flex-col gap-2 py-1">
      {/*
       * 统一的「导出全部 / 删除全部」放在最前面（AG 改进清单那一项）。
       * 下面的单项导出/导入、清空对话、备份都留着 —— 它们做的是更窄的事
       * （导一条 Markdown、只清会话），但不该再让人找不着「一次导走一份」。
       */}
      <DataPortPanel />

      <SectionTitle>导出 / 导入</SectionTitle>

      <Row label="导出当前对话" hint="转成 Markdown，含思考过程和工具调用记录">
        <Button
          variant="secondary"
          size="sm"
          icon={<Download size={13} />}
          disabled={!activeThread}
          onClick={() => void exportCurrentThread()}
        >
          Markdown
        </Button>
      </Row>

      <Row label="导出全部数据" hint="所有线程打包成 JSON，方便备份或迁移">
        <Button
          variant="secondary"
          size="sm"
          icon={<FileJson size={13} />}
          onClick={() => void exportAllJson()}
        >
          JSON
        </Button>
      </Row>

      <Row label="导入数据" hint="读之前导出的 JSON。id 撞了会自动换新的，不会覆盖现有对话">
        <Button
          variant="secondary"
          size="sm"
          icon={<Upload size={13} />}
          onClick={() => void importData()}
        >
          选择文件
        </Button>
      </Row>

      <SectionTitle>危险操作</SectionTitle>

      <Row label="重置设置" hint="界面偏好和后端配置都回到默认值（对话、记忆、任务记录不受影响）">
        <Button
          variant="danger"
          size="sm"
          onClick={() =>
            askPermission({
              kind: 'clear-data',
              title: '重置所有设置？',
              description:
                '界面偏好（主题、布局宽度、开关）和后端配置（默认工作目录、权限、供应商）都会回到默认值。对话、记忆和任务记录不受影响。',
              confirmText: '重置设置',
              danger: true,
              onConfirm: () => {
                void (async () => {
                  /* 第二阶段：和设置弹窗底部同一个实现、同一句结果 —— 不再各写一套 */
                  const result = await resetAllSettings()
                  const level =
                    result.outcome === 'ok'
                      ? 'success'
                      : result.outcome === 'partial'
                        ? 'info'
                        : 'error'
                  showToast(level, result.message, result.detail)
                })()
              },
            })
          }
        >
          重置设置
        </Button>
      </Row>

      <p className="mt-3 border-t border-line-hairline pt-3 text-dense leading-relaxed text-fg-tertiary">
        主要数据保存在软件目录的 <span className="font-mono">data/</span> 下：
        <span className="font-mono">sessions/</span>（对话）、
        <span className="font-mono">config.json</span>
        （设置）。登录凭据单独加密存放；清理前请先核对备份和导出范围。
      </p>
      <SectionTitle hint="这些产物落在哪；留空各有自己的默认位置">产物存放位置</SectionTitle>

      <ImageSaveTab />

      <DownloadSaveTab />

      <SectionTitle>诊断</SectionTitle>

      <Row
        label="导出诊断信息"
        hint="导出版本、配置、日志计数和会话结构，不含消息正文或日志原文；分享前请检查内容"
      >
        <div className="flex gap-2">
          <Button
            variant="secondary"
            size="sm"
            icon={<Stethoscope size={13} />}
            loading={busy === 'copy'}
            onClick={() => void runDiagnostics('copy')}
          >
            复制到剪贴板
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<FileDown size={13} />}
            loading={busy === 'save'}
            onClick={() => void runDiagnostics('save')}
          >
            存成文件
          </Button>
        </div>
      </Row>

      <SectionTitle>备份与恢复</SectionTitle>
      <BackupPanel />
    </div>
  )
}
