/**
 * 审批矩阵 —— 「这一件事该不该弹窗问用户」的唯一真相源
 *
 * ── 为什么要有这个文件 ──────────────────────────────────────────
 *
 * 改造前，这个问题在**五个**地方各判各的：
 *
 *   `tools/index.cjs:192`      写文件
 *   `tools/risk-gate.cjs:28`   命令风险
 *   `tools/permission.cjs:35`  路径越界
 *   `tools/mcp-gate.cjs:152`   MCP 外部进程
 *   `tools/edge-tabs.cjs:79`   关标签页
 *
 * 每处单独看都没错，合起来就变成「同一个动作在不同入口表现不同」——
 * 因为要看懂「关一个标签会不会被问」，得同时读三个文件（`registry.cjs` 的
 * `MUTATING_TOOLS` + `index.cjs` 的只读档 + `edge-tabs.cjs` 的 ask 档）。
 *
 * 这里只搬**判断**，不搬**执行**。五处仍然是各自弹卡、各自拒绝、各自的文案，
 * 但「要不要问」这句话只有这一份答案。
 *
 * ── 什么没搬（有意留着）────────────────────────────────────────
 *
 *   · **拒绝怎么办** —— 每个出口的拒绝文案和副作用不同（MCP 有 `REASONS`/`TEXTS`
 *     体系并写审计；`index.cjs` 返回一句话给模型）。抽出来会丢语义。
 *   · **记住策略** —— 那是 `approval.cjs` 的 `REMEMBERED` / `rememberKey`，
 *     与本文件正交：本文件答「要不要问」，那边答「问了之后记不记」。
 *   · **等级判定** —— `risk.cjs` 判危险度、`capability.cjs` 判路径授权，
 *     本文件只消费它们的结论（`extra.decided` / `ctx.permission`）。
 *
 * ── 改动本文件的规矩 ──────────────────────────────────────────
 *
 *   ① 任何一条判据的变化都是**产品取向变化**，要先问用户（`AGENT.md` 硬禁区 9）。
 *   ② 新增出口必须在这里登记，并在 `knownKind()` 里出现 —— 否则内核自检报红。
 *   ③ 判据必须**逐字节等价**于搬进来之前的样子，包括 `!x` 与 `x !== true` 的区别
 *      （前者对 truthy 非布尔值为 false，后者为 true，不是同一件事）。
 */

/** 五个出口的 `kind`。字符串值就是 `approvals.ask({ kind })` 传的那个，别改名。 */
const KIND = Object.freeze({
  WRITE: 'write',
  RISK: 'risk',
  PATH: 'path',
  MCP: 'mcp',
  BROWSER_ACTION: 'browser-action',
})

/**
 * 已登记的出口。用来在自检里抓「新加了个 kind 但忘了登记」。
 * 顺序与上面 `KIND` 一致，新增时两处一起加。
 *
 * ★ 显式标 `readonly string[]`：`Object.values()` 会把类型收窄成字面量联合
 *   （`"path" | "mcp" | ...`），于是 `knownKind()` 里的 `.includes(String(kind))`
 *   过不了 checkJs —— `tsc -p tsconfig.kernel.json` 报 TS2345。
 *   这里问的是「登记过没有」，入参本来就是任意字符串，用宽类型才对。
 * @type {readonly string[]}
 */
const KNOWN_KINDS = Object.freeze(Object.values(KIND))

/** 权限三档。取值原样返回，**不做归一化** —— 见下面 `tierOf` 的警告。 */
const TIER = Object.freeze({ READONLY: 'readonly', ASK: 'ask', FULL: 'full' })

/**
 * 取当前权限档。
 *
 * ★ **原样返回，绝不归一化。** 这一点踩过：第一版把「非 readonly / 非 full」
 *   一律折成 `ask`，看着更保守，实际改了行为 ——
 *
 *     `index.cjs` 原判据是 `ctx.permission === 'ask'`（严格相等），
 *     `ctx.permission` 缺失时**为假**，也就是**不问**；
 *     折成 `ask` 之后变成**问**，于是「重操作本该被拦下」的自检项
 *     （`★ 真调 tools.execute：重操作被拦下`）变成走了「没有确认界面」的分支。
 *
 *   更关键的是：**五个出口对「缺省」的解读本来就不一样**，这是既成事实，不是笔误 ——
 *
 *     write  `=== 'ask'`  → 缺省不问
 *     risk   `=== 'ask'`  → 缺省不问
 *     path   `!== 'full'` → 缺省问
 *     mcp    `!== readonly && !== full` → 缺省问（`mcp-gate.cjs` 原注释写明「缺省也要问」）
 *     browser `=== 'ask'` → 缺省不问
 *
 *   归一化会把这五种解读抹成一种，那就不是搬运了。矩阵的职责是**如实记录**。
 *
 * @param {object} ctx
 * @returns {string} 原值（可能是空串 —— 调用方按自己的判据解读）
 */
function tierOf(ctx) {
  return String(ctx?.permission ?? '')
}

/**
 * 这个 kind 登记过没有（自检用；运行时不该依赖它）。
 * @param {string} kind
 * @returns {boolean}
 */
function knownKind(kind) {
  return KNOWN_KINDS.includes(String(kind))
}

/**
 * 这一次要不要弹窗问用户。
 *
 * ★ 逐条对应搬迁前的原始表达式，改任何一条都算改行为：
 *
 *   write          `ctx.permission === 'ask' && !riskApproved && approval !== true`
 *   risk           `decided.action === 'ask' && permission === 'ask'`
 *   path           `ctx.permission !== 'full'`（`full` 档直接授权并重试）
 *   mcp            `permission !== 'readonly' && permission !== 'full'`
 *   browser-action `ctx.permission === 'ask' && typeof ctx.confirm === 'function'`
 *
 * ★ 这里刻意**不写行号**：搬完之后那五行已经变成对本函数的调用了，
 *   任何行号都会立刻过期。契约是上面这些表达式，不是它们当时在哪一行。
 *
 * @param {string} kind 见 `KIND`
 * @param {object} ctx  工具上下文（读 `permission` / `confirm`）
 * @param {{ riskApproved?: boolean, approval?: boolean, decided?: { action?: string } }} [extra]
 *        `riskApproved` —— 风险闸已经批过这次调用（避免同一动作问两遍）
 *        `approval`     —— 本轮约束闸已经放行（见 `index.cjs` 的 `approvedWriteTarget`）
 *        `decided`      —— `risk.decide()` 的结论，`action` 可能是 `allow` / `ask` / `block`
 * @returns {boolean} true = 该弹窗
 */
function shouldAsk(kind, ctx, extra = {}) {
  const tier = tierOf(ctx)
  switch (kind) {
    /*
     * 写文件：只在「需要确认」档问。
     * 只读档在上游 `index.cjs:185` 已经拒了，走不到这里；
     * 完全访问档不问。`riskApproved` / `approval` 为真时也不问 ——
     * 那是「这一步已经批过」，再问一遍就是同一个动作弹两次。
     * ★ 保留 `!x` 而不是 `x !== true`：原作者用真值语义，别在此处收窄。
     */
    case KIND.WRITE:
      return tier === TIER.ASK && !extra.riskApproved && extra.approval !== true

    /*
     * 命令风险：`risk.decide()` 说该问，且当前档位是「需要确认」。
     * 只读档不问 —— 但只读档下写类工具已被上游拒，shell 的处理见 `risk-gate.cjs` 文件头。
     */
    case KIND.RISK:
      return extra.decided?.action === 'ask' && tier === TIER.ASK

    /*
     * 路径越界：除了「完全访问」，都要问。
     * ★ 这里**没有**只读档的分支 —— 只读档下要求授权同样是问，因为用户可能愿意给。
     *   与 write / risk 的写法不同不是笔误，是原实现就不同。
     */
    case KIND.PATH:
      return tier !== TIER.FULL

    /*
     * MCP 外部进程：只读档直接拒、完全访问档不问，其余都问。
     * ★ 拒绝发生在 `mcp-gate.cjs` 自己的 `deny()` 里，不在本文件 —— 这里只答「问不问」。
     */
    case KIND.MCP:
      return tier !== TIER.READONLY && tier !== TIER.FULL

    /*
     * 关标签页：不可逆，所以「需要确认」档必须问。
     * ★ 额外要求有确认通道：这一族工具历史上没有 `confirm`，没接线时保持原样（不擅自改成拒绝）。
     */
    case KIND.BROWSER_ACTION:
      return tier === TIER.ASK && typeof ctx?.confirm === 'function'

    /*
     * 没登记过的 kind。按「需要确认」档才问 —— 与大多数出口的写法一致，
     * 但**不保证语义正确**（它没被设计过）。真正的保护是自检里那条
     * `五个出口全部登记`：新出口忘了登记会直接报红，应当补登记，而不是靠这里兜。
     */
    default:
      return tier === TIER.ASK
  }
}

module.exports = {
  KIND,
  KNOWN_KINDS,
  TIER,
  knownKind,
  shouldAsk,
  tierOf,
}
