import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/Button'
import type { PortableUpdateStatus } from '@/types/portableUpdate'
import { Row, SectionTitle } from '../parts'
import { Copy } from 'lucide-react'
import { useUIStore } from '@/stores/useUIStore'

const captions: Record<PortableUpdateStatus['sync']['state'], string> = {
  unmanaged: '此安装不在本机三版同步的管理范围内',
  clean: '未发现待恢复的同步事务',
  unknown: '更新状态无法确认，请在源码仓库核对同步记录',
  preparing: '同步在准备阶段中断',
  pending: '有待恢复的同步事务',
  'rolling-back': '回滚尚未完成',
}

export function PortableUpdatePanel() {
  const [status, setStatus] = useState<PortableUpdateStatus>()
  const [loading, setLoading] = useState(true)
  const sequence = useRef(0)
  const showToast = useUIStore((state) => state.showToast)
  async function copyCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command)
      showToast('success', '已复制恢复命令')
    } catch {
      showToast('error', '未能复制恢复命令')
    }
  }
  const refresh = useCallback(async () => {
    const version = ++sequence.current
    setLoading(true)
    try {
      const next = await window.workbench?.portableUpdateStatus?.()
      if (sequence.current === version) setStatus(next?.sync ? next : undefined)
    } catch {
      if (sequence.current === version) setStatus(undefined)
    } finally {
      if (sequence.current === version) setLoading(false)
    }
  }, [])
  useEffect(() => {
    void refresh()
    return () => {
      sequence.current += 1
    }
  }, [refresh])

  const build = status?.build
  const sync = status?.sync
  const needsAction = !loading && Boolean(sync?.actions?.length)
  return (
    <section aria-label="本地更新状态" className="flex flex-col gap-2">
      <SectionTitle hint="仅显示本地记录，不查询远程版本，也不会执行更新">更新状态</SectionTitle>
      <Row label="当前构建" hint="来自本安装的构建清单">
        {build ? (
          <dl className="space-y-0.5 break-all text-xs text-fg-secondary">
            {build.version ? <div>版本：{build.version}</div> : null}
            {build.channel ? (
              <div>类型：{build.channel === 'candidate' ? '候选包' : '正式发布包'}</div>
            ) : null}
            <details>
              <summary className="cursor-pointer text-fg-secondary">构建详情</summary>
              {build.buildTime ? (
                <div>构建时间：{new Date(build.buildTime).toLocaleString('zh-CN')}</div>
              ) : null}
              {build.gitCommit ? (
                <div>
                  源码提交：<code>{build.gitCommit.slice(0, 12)}</code>
                  {build.gitDirty ? '（含未提交改动）' : ''}
                </div>
              ) : null}
              <div>
                清单指纹：<code>{build.manifestHash.slice(0, 12)}</code>
              </div>
            </details>
          </dl>
        ) : (
          <p className="text-xs text-fg-secondary">{loading ? '读取中…' : '没有可用的构建清单'}</p>
        )}
      </Row>
      <Row label="便携同步">
        <div className="space-y-2 break-all text-xs text-fg-secondary">
          <p role="status">
            {loading
              ? '正在检查本地同步记录…'
              : sync
                ? captions[sync.state]
                : '无法读取本地同步状态'}
          </p>
          {needsAction && sync?.transaction ? (
            <p>
              待处理事务与备份：<code>{sync.transaction}</code>
            </p>
          ) : null}
          {!loading && (sync?.directory || sync?.backup || sync?.legacyBackupDirectory) ? (
            <details className="space-y-1">
              <summary className="cursor-pointer text-fg-secondary">同步详情</summary>
              {sync.directory ? (
                <p>
                  同步记录目录：<code>{sync.directory}</code>
                </p>
              ) : null}
              {sync?.backup ? (
                <p>
                  最近的程序备份：<code>{sync.backup}</code>
                </p>
              ) : null}
              {sync?.legacyBackupDirectory ? (
                <p>
                  旧版备份如存在，可在 <code>{sync.legacyBackupDirectory}</code> 的{' '}
                  <code>program-backup-*</code> 目录查找。
                </p>
              ) : null}
            </details>
          ) : null}
          {!loading && sync?.actions?.length && status?.repository ? (
            <div className="space-y-1">
              <p>
                先退出 Harbor，再从源码仓库 <code>{status.repository}</code> 执行：
              </p>
              {sync.actions.map((action) => (
                <div key={action} className="flex flex-wrap items-center gap-1.5">
                  {action === '--resume' ? '继续更新' : '恢复旧程序'}：
                  <code>node tools/sync-candidate-three.mjs {action}</code>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={action === '--resume' ? '复制继续更新命令' : '复制恢复旧程序命令'}
                    onClick={() =>
                      void copyCommand(`node tools/sync-candidate-three.mjs ${action}`)
                    }
                  >
                    <Copy size={13} aria-hidden="true" />
                  </Button>
                </div>
              ))}
            </div>
          ) : null}
          <Button size="sm" variant="secondary" disabled={loading} onClick={() => void refresh()}>
            刷新状态
          </Button>
        </div>
      </Row>
    </section>
  )
}
