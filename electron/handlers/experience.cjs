/**
 * 经验（自我纠错闭环）的 IPC —— 设置页「经验与规则」那一页用
 *
 * 三个通道，都只读 + 一个「人做决定」：
 *   · `experience:list`   管理视图（看全库），每条带 `injectable` / `pending`
 *   · `experience:stats`  状态分布（空库时界面要说「还没有」而不是白屏）
 *   · `experience:review` 批准 / 驳回 / 恢复 —— **唯一**能让人改变状态的路
 *
 * 判据全在 `core/experience-*.cjs`，这里只做形状搬运：
 * handler 里**不许**出现 `status === 'verified'` 这类判断（那是 schema 的事，
 * 两边各写一份必然漂 —— 2026-10 栽过四次，见约束机制说明）。
 */
const store = require('../core/experience-store.cjs')
const archive = require('../core/experience-archive.cjs')

function register({ ipcMain }) {
  /*
   * 管理视图：**不传 projectId** = 看全库（语义同 memory-scope，见那边文件头）。
   * 设置页本来就是「我要管所有经验」的地方，按项目过滤反而看不到该批的那条。
   *
   * 每条带 `triage`（五类分流），`stats` 之外多给一份 `summary`：
   * 界面角标只认 `summary.needsUser` —— 候选总数不是「等你处理」的数量。
   *
   * ★ `archive` 是**真实归档索引**（第二阶段验收第 6 条）：总数 / 按原因 / 代表信息
   *   （含原 id、归档时间、原因，文本截断）。它读的是归档文件本身，不是活跃库。
   *   **不新增 IPC 通道** —— 挂在同一个 list 返回里，随刷新一起更新。
   */
  ipcMain.handle('experience:list', (_event, options = {}) => ({
    ok: true,
    items: store.listForReview({
      status: String(options?.status ?? ''),
      includeClosed: options?.includeClosed === true,
    }),
    stats: store.stats(),
    summary: store.summary(),
    archive: archive.index({ limit: 50 }),
  }))

  ipcMain.handle('experience:stats', () => ({ ok: true, stats: store.stats(), summary: store.summary() }))

  ipcMain.handle('experience:review', (_event, payload = {}) => {
    const result = store.review(String(payload?.id ?? ''), {
      action: String(payload?.action ?? ''),
      actionText: String(payload?.actionText ?? ''),
      note: String(payload?.note ?? ''),
    })
    /*
     * 失败的三种原因原样往上报（界面要能说清「为什么不让我批」）：
     * `needs_action`（没有可注入的做法）、`blocked`（状态不允许）、`no_such_item`。
     */
    return result.ok
      ? { ok: true, item: store.describeForReview(result.item), stats: store.stats() }
      : { ok: false, error: result.error, reason: result.reason ?? '', stats: store.stats() }
  })
}

module.exports = { register }
