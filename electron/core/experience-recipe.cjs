/**
 * 修法指纹（第二阶段）—— **一次成功到底「怎么成的」**
 *
 * ── 它治的两个旧毛病 ─────────────────────────────────────────────
 *
 * ① **Shell 要求命令完全相同**。旧 `recipeOf('run_shell')` 用的是归一化后的**整条命令**，
 *    于是真实修法链（失败命令 → 改参数/改工作目录/改成脚本文件 → 跑验收命令 → 退出码 0）
 *    永远对不上：`npm test --a` 失败后 `npm test --b` 成功，被判成「不同做法」。
 *    现在取「可执行文件 + 第一个子命令」当指纹：**改参数不算换做法**，换工具才算。
 *
 * ② **文件类只有 `edit_file` / `read_file`** —— 太粗。同一文件被 `edit_file` 成功三次
 *    就被当成同一修法验证了三次，而那三次可能是三件不同的事。
 *    现在区分「先读现场再改 / 补全缺失 / 修正路径 / 新建文件」。
 *
 * ── 三条纪律 ──────────────────────────────────────────────────
 *
 *   · **不存敏感原文**：shell 只留可执行文件名与前两个 token（归一化后截断），
 *     不存完整命令、不存密钥、不存整段输出。
 *   · **不是身份键**：这里回答「怎么修的」，`experience-identity` 回答「是不是同一件事」。
 *   · **纯函数**：不读盘、不 require electron，自检直接跑。
 */
const text = require('./experience-text.cjs')

/** 变量类参数（赋值、环境开关）—— 它们变了不算换做法 */
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/

/**
 * 从一条 shell 命令里取「做法形状」：可执行文件 + 第一个非赋值子命令。
 *
 * 为什么只取两个 token：改参数是最常见的修法（加 `--reporter`、改端口），
 * 算成「换了做法」会让真修法永远验证不到；而换可执行文件（npm → pnpm）
 * 或换子命令（test → build）是真的换了做法。
 *
 * ★ 复合命令先剥掉**前置的建链动作**（`cd` / `set` / `export` 这几种）：
 *   真实修法链就是「改工作目录 → 跑验收命令」「设环境变量 → 跑命令」，
 *   不剥的话形状会变成 `cd /d`，那条修法永远匹配不上（第二阶段实测踩到）。
 *
 * @param {string} command
 * @returns {string} 形如 `npm test` / `node`（抽不出来返回空串）
 */
function shellShape(command) {
  const raw = String(command ?? '').trim()
  if (!raw) return ''
  /* 管道 / 重定向之后是「怎么用输出」，不是「做了什么」 */
  const head = raw.split(/[|>]/)[0].trim()
  /* 按 && / || / ; 切成段，跳过前置的 cd / set / export / 赋值 */
  const segments = head.split(/&&|\|\||;/).map((one) => one.trim()).filter(Boolean)
  const setup = /^(cd|chdir|pushd|set|setx|export|unset|mkdir)\b/i
  for (const seg of segments) {
    if (setup.test(seg)) continue
    const tokens = seg.split(/\s+/).filter(Boolean)
    const meaningful = tokens.filter((one) => !ASSIGN.test(one))
    if (meaningful.length === 0) continue
    const exe = String(meaningful[0]).replace(/^["']|["']$/g, '').toLowerCase()
    /* Windows 路径 / 扩展名归一：`E:\x\npm.cmd` 与 `npm` 是同一种做法 */
    const base = exe.split(/[\\/]/).pop().replace(/\.(exe|cmd|bat|ps1)$/i, '')
    const sub = meaningful[1] ? text.normalizeText(String(meaningful[1])).slice(0, 24) : ''
    return sub && !sub.startsWith('-') ? `${base} ${sub}` : base
  }
  return ''
}

/** 改参数 / 改工作目录 / 改成脚本文件 —— 这三种都算「同一条修法链上的动作」 */
function shellKind(args) {
  const data = args ?? {}
  const command = String(data.command ?? '').trim()
  /* 用解释器跑一个脚本文件（`node fix.mjs` / `python x.py`）—— 相对路径也算 */
  const scriptRun = /^(node|bash|sh|pwsh|powershell|cmd)\b[\s\S]*\.(ps1|cmd|bat|sh|mjs|cjs|js|py)\b/i
  if (scriptRun.test(command)) return 'script'
  if (data.cwd || data.workdir) return 'cwd'
  return 'command'
}

/**
 * 文件类修法细分。
 *
 * @param {{ tool?: string, args?: object|null, priorFailed?: boolean, targetExistsBefore?: boolean }} input
 * @returns {string} 修法标签（空串 = 认不出）
 */
function fileKind({ tool = '', args = null, priorFailed = false, targetExistsBefore } = {}) {
  const name = String(tool ?? '')
  const data = args ?? {}
  if (name === 'write_file') {
    /* 目标本来不存在 → 这是「创建缺失文件」，不是「改内容」 */
    return targetExistsBefore === false ? 'create_missing' : 'overwrite'
  }
  if (name === 'edit_file') {
    /* 上一次同一目标失败过 → 这次大概率是「换成当前内容再替换」 */
    return priorFailed ? 'retry_with_current' : 'precise_replace'
  }
  if (name === 'read_file' || name === 'list_dir') {
    /* 读现场本身不是修法，但它常是修法的**前置动作**；单独成一个标签便于归因 */
    return 'inspect_first'
  }
  if (name === 'browse' || name.startsWith('edge_')) return `web:${name}`
  return ''
}

/**
 * 一条修法指纹。**这是 `recipe.key` 的唯一算法**（写入 / 验证 / 比对都调它）。
 *
 * @param {{ tool?: string, args?: object|null, priorFailed?: boolean, targetExistsBefore?: boolean }} input
 * @returns {string}
 */
function fingerprintOf({ tool = '', args = null, priorFailed = false, targetExistsBefore } = {}) {
  const name = String(tool ?? '')
  if (!name) return ''
  if (name === 'run_shell' || name === 'run_project_test') {
    const data = args ?? {}
    const shape = shellShape(data.command ?? '')
    /* 认不出命令形状 → 退回工具名（此时它与「随便跑了个 shell」等价，宁可不细分） */
    if (!shape) return name
    return `${name}|${shape}|${shellKind(data)}`
  }
  if (/^(read_file|write_file|edit_file|list_dir|read_image|download)$/.test(name)) {
    const kind = fileKind({ tool: name, args, priorFailed, targetExistsBefore })
    return kind ? `${name}|${kind}` : name
  }
  if (/^browse|^edge_/.test(name)) {
    /* 站点 + 路径形状（数字抹平）—— 与旧口径一致，它本来就是对的 */
    const url = String(args?.url ?? '')
    const match = url.match(/^https?:\/\/([^/?#]+)([^?#]*)/i)
    if (!match) return name
    return `${name}|${match[1].toLowerCase()}|${text.normalizeText(match[2])}`
  }
  return name
}

module.exports = { shellShape, shellKind, fileKind, fingerprintOf }
