import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

/* ══════════════════════════════════════════════════════════════
   AG-009：Agent 工作期间 UI 不阻塞

   这一条的验收方式是**真的去点**（见 tmp/probe-ag009.js：跑着任务的时候
   挨个开右栏 / 看文件 / 看状态 / 开设置 / 看日志 / 新建对话 / 编辑输入 /
   切回跑着的对话，10 项全过、耗时 155–419ms）。

   但「点一遍通过」不防退化 —— 半年后有人顺手加一句同步 IPC，
   或者把 `disabled={sending}` 加上去，界面就又开始卡了。所以这里钉三条：

     ① 不许有同步 IPC（`sendSync` 会真卡住主进程 → Renderer 一起卡）
     ② `src/` 下不许直接摸 node / electron / 子进程 ——
        重活（LLM / Shell / Search / MCP / PTY / Tool / Loop）**全部住在
        electron/ 里**，Renderer 只负责画。这条是「不阻塞」的根
     ③ 没有任何 `disabled` 由「Agent 正在跑」决定 —— 跑着的时候按钮照样能点

   Composer 在任务运行时仍允许把可发送的草稿加入当前对话的队列。
   ══════════════════════════════════════════════════════════════ */

const SRC = join(__dirname, '..', '..', '..', 'src')

/** 递归列出 src 下的源文件。跳过 __tests__ / __bench__：测试跑在 node 里，用 fs 是应该的 */
function sourceFiles(dir: string = SRC): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) {
      if (name === '__tests__' || name === '__bench__') continue
      out.push(...sourceFiles(full))
    } else if (/\.(ts|tsx)$/.test(name)) {
      out.push(full)
    }
  }
  return out
}

const rel = (p: string): string => relative(SRC, p).replace(/\\/g, '/')
const FILES = sourceFiles()

/** 只取 disabled 属性表达式，避免把后面的 onClick 回调误判为禁用条件。 */
function disabledExprs(src: string): string[] {
  return [...src.matchAll(/disabled\s*=\s*\{([^}]*)\}/g)].map((match) =>
    match[1].replace(/\s+/g, ' '),
  )
}

describe('AG-009 / Renderer 不阻塞', () => {
  it('src/ 下没有人用同步 IPC（sendSync 会连主进程一起卡住）', () => {
    /*
      只认字面量。**不写 `sendSync(` 那种正则** —— 漏掉了可选链写法
      `sendSync?.(...)`，而这个项目到处都在用 `?.`（变异测试抓出来的）。
      宁可误报：注释里提到也拦。
    */
    const bad = FILES.filter((f) => /sendSync/.test(readFileSync(f, 'utf8')))
    expect(bad.map(rel)).toEqual([])
  })

  it('src/ 下没有人直接摸 node / electron / 子进程 —— 重活必须住在主进程', () => {
    const PATTERNS = [
      /from\s+['"]node:/,
      /require\(\s*['"]node:/,
      /from\s+['"]electron['"]/,
      /\bchild_process\b/,
      /\bnode-pty\b/,
      /\bipcRenderer\b/,
    ]
    const bad: string[] = []
    for (const f of FILES) {
      const src = readFileSync(f, 'utf8')
      if (PATTERNS.some((p) => p.test(src))) bad.push(rel(f))
    }
    expect(bad).toEqual([])
  })

  it('没有任何 disabled 由「Agent 正在跑」决定（跑着也要能点）', () => {
    const bad: string[] = []
    for (const f of FILES) {
      for (const expr of disabledExprs(readFileSync(f, 'utf8'))) {
        if (/sending|isActivePhase|useAgentActive|agentActive/.test(expr)) {
          bad.push(`${rel(f)} → ${expr}`)
        }
      }
    }
    expect(bad).toEqual([])
  })

  it('发送不再拿 sending 卡住 —— 跑着时排队（AG-025）', () => {
    /* canSend 的推导搬到了 composer/useComposerState.ts（Composer.tsx 贴到 300 行红线）—— 两份拼起来扫 */
    const src =
      readFileSync(join(SRC, 'components', 'chat', 'Composer.tsx'), 'utf8') +
      readFileSync(join(SRC, 'components', 'chat', 'composer', 'useComposerState.ts'), 'utf8')
    expect(src).toMatch(
      /const sendBlock = sendBlockOf\(\{[^]*?\}\)\s*\/\*[^]*?\*\/[^]*?const canSend = sendBlock === null/,
    )
    const sendProps = src.match(/<SendControls\s+([\s\S]*?)onSend=\{submit\}/)?.[1]
    expect(sendProps).toContain('canSend={canSend}')
    const controls = readFileSync(join(SRC, 'components/chat/composer/SendControls.tsx'), 'utf8')
    expect(controls).toMatch(
      /if \(sending\)[\s\S]*?onClick=\{onSend\}\s+disabled=\{!canSend\}\s+aria-label="排队发送"/,
    )
  })

  it('列表类视图在跑的时候不被卸载（子任务 AG-001 家族的老教训）', () => {
    /* 这里只钉住最容易退化的一条：右栏 host 不能用条件渲染包住面板 */
    const src = readFileSync(join(SRC, 'components', 'layout', 'RightPanelHost.tsx'), 'utf8')
    expect(src).not.toMatch(/rightPanelVisible\s*\?[^:]*<RightPanel/)
  })
})
