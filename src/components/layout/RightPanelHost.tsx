import { RightPanel } from './RightPanel'
import { ErrorBoundary } from '@/components/ErrorBoundary'
import { ResizeHandle } from '@/components/ui/ResizeHandle'
import { useRootFontScale } from '@/hooks/useRootFontScale'
import { useWindowWidth } from '@/hooks/useWindowWidth'
import { rightPanelMaxShown } from '@/lib/layoutWidth'
import { LAYOUT } from '@/constants'
import { useSettingsStore } from '@/stores/useSettingsStore'
import { cn } from '@/lib/utils'

/* ══════════════════════════════════════════════════════════════
   右侧面板 + 它的拖拽条 + 折叠按钮

   单独抽出来是因为「折叠」这件事有个必须写清楚的行为：
   **折叠时不能卸载 RightPanel** —— 一卸载，里面浏览器标签的 <webview>
   底下的 webContents 就跟着销毁，展开回来网页就重新加载了。
   所以折叠只是加 `hidden`，组件一直挂在那儿。

   附带好处：`useBrowseBridge` 挂在 RightPanel 上，折叠着的时候
   Agent 的浏览请求也有人接（以前是没人接，只能干等到超时报错）。

   折叠用 display:none 而不是把宽度设成 0：不占布局，所以「展开」按钮
   照旧贴在右边；而隐藏的 webview 不会把网页视口挤成 0（实测过，
   见 CHANGELOG 0.43.0），页面不会 reflow 成移动端。
   ══════════════════════════════════════════════════════════════ */

interface Props {
  visible: boolean
  width: number
  min: number
  max: number
  onToggle: () => void
  onResize: (width: number) => void
}

export function RightPanelHost({ visible, width, min, max, onToggle, onResize }: Props) {
  /*
   * P4-3：宽度随根字号等比缩放。
   *
   * 栏宽这个 px 是写死的，而标签等 rem 尺寸会随「字号缩放」长大 ——
   * 150% 时标签被挤出栏外、进而顶出文档横向滚动条。按「当前根字号 ÷ 16」
   * 放大栏宽即可（默认 100% 时倍率恰好为 1 → 与改动前逐像素一致）。
   *
   * 存的是**用户选的 px**（未缩放，落 localStorage），只在这里换算显示值；
   * 反过来把拖拽结果除以倍率再回存 —— 所以持久化数据形状不变、无需迁移。
   */
  const scale = useRootFontScale()

  /*
   * 上限是**动态**的：窗口实际余量（窗口 − 侧栏 − 中栏保底），不是写死的 `max`。
   * 算法唯一源在 `lib/layoutWidth.ts`；窗口宽从 `useWindowWidth()` 订阅。
   * 折叠侧栏时它按 collapsed 值算 —— 与 App 里侧栏实际占位一致。
   */
  const windowWidth = useWindowWidth()
  const sidebarWidth = useSettingsStore((s) =>
    s.settings.sidebarCollapsed ? LAYOUT.sidebar.collapsed : s.settings.sidebarWidth,
  )
  const minShown = Math.round(min * scale)
  const overlay = windowWidth > 0 && windowWidth < sidebarWidth + LAYOUT.centerReserve + minShown
  /*
   * 上限取两者较小：
   *   · 动态值 —— 窗口实际余量（见 `lib/layoutWidth.ts`）
   *   · `max * scale` —— 硬封顶（`LAYOUT.rightPanel.max`，防荒谬值）
   * 这样超宽屏上也不会大到没边，而窄窗口由动态值说了算。
   */
  const maxShown = Math.min(
    Math.round(max * scale),
    rightPanelMaxShown({
      windowWidth,
      sidebarWidth,
      reserve: LAYOUT.centerReserve,
      minShown,
    }),
  )

  /*
   * ★ 窗口变窄时，已存的宽度要跟着收 —— 否则中栏被压到保底以下。
   *
   * 只做**视觉**收缩，不回写设置：写的话会把用户原本设的宽度永久改小
   * （窗口小一次就回不去了）。窗口变宽时，`width`（用户原值）自然复原。
   */
  const shownWidth = Math.max(minShown, Math.min(Math.round(width * scale), maxShown))

  return (
    <>
      {visible && !overlay ? (
        <ResizeHandle
          side="left"
          label="调整右侧面板宽度"
          value={shownWidth}
          min={minShown}
          max={maxShown}
          onChange={(next) => onResize(Math.round(next / scale))}
        />
      ) : null}

      <div
        className={cn(
          'shrink-0',
          overlay && 'absolute inset-y-0 right-0 z-dropdown bg-bg-base shadow-modal',
          !visible && 'hidden',
        )}
        style={{ width: overlay ? Math.min(shownWidth, windowWidth) : shownWidth }}
      >
        <ErrorBoundary>
          <RightPanel />
        </ErrorBoundary>
      </div>

      {visible ? null : (
        /*
         * 收起后的「展开」长条：贴在窗口右缘、**整条**都能点（全高 + 全宽的按钮，
         * 不是一个小图标）。展开后它自己消失（`visible` 为真时整块不渲染）。
         *
         * 为什么值得单独说一句：这块以前只有一个 `‹` 文字，看着像装饰，
         * 用户不知道能点。「整条可点」意味着鼠标落在条上任何高度都行。
         */
        <button
          type="button"
          onClick={onToggle}
          className="group flex w-2.5 shrink-0 cursor-e-resize items-center justify-center border-l border-line-subtle bg-transparent transition-colors duration-fast hover:bg-bg-hover"
          aria-label="展开右侧面板"
          title="展开右侧面板"
        >
          <span className="text-2xs text-fg-tertiary transition-colors group-hover:text-fg-primary">
            ‹
          </span>
        </button>
      )}
    </>
  )
}
