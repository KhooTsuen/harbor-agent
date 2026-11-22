/**
 * IPC 处理器注册清单
 *
 * 从 `main.cjs` 拆出来的 —— 加一条通道就撞 300 行上限（AG-029 加系统通知时
 * 已经拆无可拆，只能把整块清单搬出来）。搬出来还有个好处：**「谁注册了哪些通道」一眼看得全**。
 * 这里少注册一个不会报错、只会「点那个按钮没反应」，所以
 * `electron/ipc-channels.cjs` 那份写死的通道清单在自检里挨个点名（`channelsMissing`），漏一个就会红。
 *
 * 不在这个清单里的两个（它们有各自的时机）：
 *   · `handlers/workdir.cjs` —— 自己在模块加载时注册（main.cjs 顶部就 require 了）
 *   · `handlers/image.cjs`   —— 在 app ready 之后注册（要用窗口的 send）
 *
 * 依赖一律注入，这个文件自己不 require electron。
 */

const log = require('./core/log.cjs')
const actions = require('./core/log-actions.cjs')
const observer = require('./core/error-observer.cjs')

/**
 * 慢调用阈值：超过它的成功调用也写一行主日志。
 * 定 1 秒是因为「界面点了没反应」基本都发生在秒级；几百毫秒的那种属于正常。
 */
const SLOW_IPC_MS = 1000

/**
 * IPC 来源判据（SEC-007 / SEC-011）：只接受**应用主窗口**发来的调用。
 *
 * 当前只有主窗口带 preload，网页标签（webview）没有 → 本来也发不出 IPC。
 * 这一层是纵深防御：万一以后给某个 webContents 加了桥，非主窗口的调用会被拒并留痕。
 *
 * ★ SEC-011：窗口**不存在**时**拒绝**（fail-closed）。渲染层 IPC 只可能来自某个
 * webContents，没有主窗口就没有合法渲染层。旧版是「拿不到就放行」，那样窗口一销毁，
 * 旧引用 / 残留 renderer 都能继续使唤主进程。
 *
 * 判据是纯函数（注入 `getMainWindow`），安全套件能拿假窗口真跑，不必起 Electron。
 *
 * @param {() => ({ isDestroyed?: () => boolean, webContents?: object } | null | undefined)} getMainWindow
 * @param {{ sender?: object } | null | undefined} event
 * @returns {boolean}
 */
function trustedSender(getMainWindow, event) {
  const win = getMainWindow?.()
  if (!win || typeof win.isDestroyed !== 'function' || win.isDestroyed()) return false
  const sender = event?.sender
  if (!sender || sender !== win.webContents) return false
  /* 主窗口还在，但它自己的 webContents 已经销毁（窗口正在拆）→ 同样不信 */
  if (typeof sender.isDestroyed === 'function' && sender.isDestroyed()) return false
  return true
}

/**
 * 把 `ipcMain.handle` 包一层 —— **所有通道的兜底**。
 *
 * 为什么要它：一个通道抛异常，以前渲染层会收到错误、弹个 toast，
 * 而 `data/logs` 里**一个字都没有**（真机上就吃过这个亏：「消息发不出去」
 * 却查不到任何线索）。包在这里是最省事、也最全的位置 —— 加新通道自动被包上。
 *
 * 记两份：成败/耗时进**动作流水**（机器看），失败和慢调用另外进**主日志**（人看）。
 *
 * ── 安全清单 SEC-007：IPC sender 来源校验 ──
 * 传了 `isTrusted` 时，非受信来源（不是应用主窗口发来的）一律拒绝并留痕，
 * 再进 handler。不传时保持旧行为（自检 / 单测直接调它时不做来源限制）——
 * 调用方在 `registerHandlers` 里注入「只信主窗口」的判据。
 */
function wrapInvokeHandlers(ipcMain, isTrusted) {
  const raw = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (channel, listener) =>
    raw(channel, async (event, ...args) => {
      if (typeof isTrusted === 'function' && !isTrusted(event)) {
        actions.record({ kind: 'ipc', name: channel, ok: false, ms: 0, detail: '来源不受信，拒绝' })
        log.warn(`通道 ${channel}：来源不受信，已拒绝`)
        throw new Error(`IPC 来源不受信，已拒绝：${channel}`)
      }
      const at = Date.now()
      try {
        const result = await listener(event, ...args)
        const ms = Date.now() - at
        actions.record({ kind: 'ipc', name: channel, ok: true, ms })
        if (ms >= SLOW_IPC_MS) log.warn(`慢调用 ${channel}：${ms}ms`)
        return result
      } catch (error) {
        const ms = Date.now() - at
        const message = error instanceof Error ? error.message : String(error)
        actions.record({ kind: 'ipc', name: channel, ok: false, ms, detail: message })
        log.error(`通道失败 ${channel}（${ms}ms）：${message}`)
        /*
         * 观察哨就挂在这儿：一个通道抛错以前只有这一行日志，没人汇总。
         * 包在 `ipcMain.handle` 这一层 = **139 个通道一处全覆盖**，加新通道自动被记上。
         * 它自己不抛、不改流程（见 error-observer.cjs 顶部三条底线）。
         */
        observer.record(error, { source: 'ipc', location: channel, raw: message })
        throw error
      }
    })
}

function registerHandlers(deps) {
  const { ipcMain, app, Notification, config, log, send, streams, getMainWindow } = deps
  /*
   * AG-053 批③：`powerMonitor` 只用来判「人还在不在」（澄清卡的超时）。
   * 谁注入的、为什么注入：见 main.cjs 里那行与 handlers/clarify-watch.cjs 的文件头。
   */
  const { powerMonitor } = deps
  const { currentWorkdir, resolveWorkdir } = deps.workdir

  /* 先包一层，后面所有 register() 注册的通道都自动在网里（含来源校验，见 SEC-007 / SEC-011） */
  const isTrustedEvent = (event) => trustedSender(getMainWindow, event)
  wrapInvokeHandlers(ipcMain, isTrustedEvent)

  /* 错误清单（右栏「错误」标签，只读；见 handlers/errors.cjs） */
  require('./handlers/errors.cjs').register({ ipcMain })
  /* 自我纠错闭环的审批档位（设置页「经验与规则」）：看全库 / 人批准 · 驳回 · 恢复 */
  require('./handlers/experience.cjs').register({ ipcMain })

  /* 窗口外观 + 显示/退出（见 handlers/window.cjs） */
  require('./handlers/window.cjs').register({
    ipcMain,
    app,
    setQuitting: deps.setQuitting,
    showWindow: deps.showWindow,
    getMainWindow,
  })

  /* AG-029：任务结束的通知（系统通知 + 推给渲染层显示应用内提示） */
  const notifier = require('./handlers/notify.cjs').createTaskNotifier({
    Notification,
    app,
    showWindow: deps.showWindow,
    getMainWindow,
  })
  /*
   * P1-3：「需要你确认」（澄清卡 / 权限确认）也走同一个通知器 ——
   * 卡弹出来时如果窗口不在前台，用户根本不知道任务在等他。
   */
  require('./handlers/confirm-notify.cjs').setNotifier(notifier)
  /* 「Agent 在动网页而你没在看」也走同一个通知器（收尾第一步）：一条对话最多一条 */
  require('./handlers/browse-notify.cjs').setNotifier(notifier)

  require('./handlers/log.cjs').register({ ipcMain })
  require('./handlers/compact.cjs').register({ ipcMain })
  /*
   * 侧边栏发消息（Phase 3b）：主进程**不自己跑**那一轮 —— 落盘只在渲染层，
   * 自己跑就没有 replyPersistence（见 core/ext-chat.cjs 的文件头）。
   * 所以这里建一个 relay，把「渲染层跑起来」这件事转出去，并旁听事件喂侧边栏。
   */
  const chatRelay = require('./core/ext-chat.cjs').createChatRelay({
    streams,
    getMainWindow,
    send,
    log,
  })
  require('./handlers/chat.cjs').register({
    ipcMain,
    config,
    log,
    /*
     * ★ 给 chat.cjs 的 `send` 包一层（Phase 3b）—— **不新增参数、不改 chat.cjs 逻辑**：
     *   一轮里每条 `chat:event`（含 content/reasoning，**已经过 50ms 合批**）
     *   复制一份给扩展通道（只读旁听，见 core/ext-chat.cjs）。
     *   包在这里而不是 chat.cjs 里，是因为那边**正好 300 行贴线**。
     */
    send: (channel, payload) => {
      if (channel === 'chat:event') chatRelay.onChatEvent(payload)
      send(channel, payload)
    },
    streams,
    getWorkdir: currentWorkdir,
    resolveWorkdir,
    taskEnd: notifier.onRunEnd,
  })
  require('./handlers/session.cjs').register({ ipcMain })
  require('./handlers/provider.cjs').register({ ipcMain })
  require('./handlers/special-model.cjs').register({ ipcMain })
  /*
   * 浏览器扩展桥（Phase 2）。Edge 拉起的 native host 是**独立进程**，它把
   * 「读当前页」的结果经命名管道送回主进程，由这里包装并落进会话。
   * 装配放这儿而不是 main.cjs —— main.cjs 已 298 行贴 300 红线（一行动不动最好）。
   */
  const extBridge = require('./core/ext-bridge.cjs').createBridge()
  /*
   * M04：**下行指令**（主进程 → 扩展，并等回执）—— click / verify 走它。
   * `getBridge` 用闭包延迟取（extBridge 在这行之后才装配，调用时早已就绪）。
   * `land` 把「操作结果」交给桥 → ops 那唯一一份落盘实现（见 ext-bridge.landAction）。
   */
  const extCommand = require('./core/ext-command.cjs').createCommand({
    getBridge: () => extBridge,
    log,
    land: (kind, result, meta) => extBridge.landAction(kind, result, meta),
    /*
     * ★ M04-3：敏感操作确认 —— 复用 Harbor 既有确认卡（`chat-confirm.askUser`）。
     *   「要不要问」的判定在 `core/ext-gate.cjs`；这里只提供「怎么问」。
     *   `getSessionId` 用渲染层上报的当前会话（见 handlers/ext-confirm.cjs 的文件头）。
     */
    confirm: require('./handlers/ext-confirm.cjs').createExtConfirm({
      send,
      getSessionId: () => extBridge.getActiveSession(),
      log,
    }),
  })
  extBridge.start({
    dataDir: require('./core/paths.cjs').DIRS.data,
    send,
    session: require('./core/session.cjs'),
    audit: require('./core/audit.cjs'),
    wrap: require('./core/tools/_web-note.cjs').wrapWebText,
    log,
    /* Phase 3b：侧边栏发消息那条路进分派表 */
    chat: chatRelay,
    /* M04：下行指令的回执配对入口（page:result 分派到它） */
    command: extCommand,
  })
  /* 互相依赖所以晚绑：relay 要用 bridge 的 push 与 activeSession（见 ext-chat.cjs） */
  chatRelay.setBridge(extBridge)
  const extHandler = require('./handlers/ext.cjs')
  extHandler.register({ ipcMain, bridge: extBridge })
  /*
   * ★ 把 extCommand 存成**模块级单例**：`core/tools/edge-*.cjs` 那一族工具不在装配链上
   *   （按需 require），要靠它取到**同一个**指令实例 —— 自建一个的话回执配对就配不上。
   */
  extHandler.setCommand(extCommand)
  /* Codex MCP 桥：默认关（未启用时零副作用），见 core/codex-mcp-lifecycle.cjs */
  require('./core/codex-mcp-lifecycle.cjs').install({ app, log, resolveWorkdir })
  /* 它的设置与权限状态；项目测试与协作的设置各见其 handlers（默认全关） */
  require('./handlers/codex-mcp.cjs').register({ ipcMain })
  require('./handlers/project-tests.cjs').register({ ipcMain })
  require('./handlers/collab.cjs').register({ ipcMain, getMainWindow })
  /* 让主进程能驱动渲染层那个内嵌浏览器（<webview> 在主进程碰不到） */
  require('./handlers/browser.cjs').register()
  require('./handlers/export.cjs').register({ ipcMain, getMainWindow })
  require('./handlers/skills.cjs').register({ ipcMain })
  require('./handlers/extras.cjs').register({ ipcMain })
  require('./handlers/fs.cjs').register({ ipcMain })
  /* 「附加文件」：任何格式（PDF/Word/Excel/PPT/压缩包/二进制），见 handlers/file-attach.cjs */
  require('./handlers/file-attach.cjs').register({ ipcMain })
  /* 图片查看器的「另存为 / 在文件夹显示 / 复制到剪贴板」（见 handlers/image-file.cjs） */
  require('./handlers/image-file.cjs').register({ ipcMain, getMainWindow })
  require('./handlers/shell.cjs').register({ ipcMain })
  require('./handlers/scene.cjs').register({ ipcMain })
  require('./handlers/data-location.cjs').register({ ipcMain })
  require('./handlers/usage.cjs').register({ ipcMain })
  require('./handlers/diagnostics.cjs').register({ ipcMain })
  /* 终端（真 PTY）：单独一组通道，和 shell.cjs 的「一次性执行」并存 */
  require('./handlers/pty.cjs').register({ ipcMain, send, getWorkdir: currentWorkdir })
  /* 安全 / 可靠相关：审计、路径授权、任务、改动事务、凭证状态 */
  require('./handlers/safety.cjs').register({ ipcMain })
  /* 凭证库明文 → 系统加密升级（第 17 项） */
  require('./handlers/credentials-upgrade.cjs').register({ credentials: require('./core/credentials.cjs') })
  /* 成果（Artifact）：落盘 + 版本历史 + 打开文件，数据在 data/artifacts/ */
  require('./handlers/artifact.cjs').register({ ipcMain })
  /* 定时任务：台账 CRUD + 立刻跑一次。心跳不在这里起（等 app ready，由 main.cjs 调 start()） */
  const schedules = require('./handlers/schedules.cjs')
  schedules.register({ ipcMain })
  /* 下载管理器（并行分段 / 续传 / 重试 + 队列 / 限速），台账在 data/downloads.json */
  require('./handlers/downloads.cjs').register({ ipcMain, send, getWorkdir: currentWorkdir })
  /* 项目（一等实体）：登记表在 data/projects.json，见 core/projects.cjs */
  require('./handlers/projects.cjs').register({ ipcMain })
  /* 项目级规则（<工作目录>/.harbor/rules.md）：状态 / 重新加载 / 打开，逻辑在 core/project-rules.cjs */
  require('./handlers/project-rules.cjs').register({ ipcMain })
  /* 个人资料（头像 + 名字）—— 侧栏左下角那个圆 */
  require('./handlers/profile.cjs').register({ ipcMain })

  /*
   * ── AG-053 批③：澄清卡的「离场巡查」 ──
   *
   * 澄清卡是**阻塞**的（用户不答，任务就一直等）。所以用户走开太久时要：
   *   ① 按默认选项把这一轮推进下去（不然任务永远挂在那儿）
   *   ② 发一条系统通知 —— 他回来得知道「刚才我不在，它替我定了什么」
   *
   * 判据用 Electron 的 `powerMonitor.getSystemIdleTime()`（键鼠空闲秒数），
   * 状态机在 `core/clarify-timeout.cjs`（在场不计时，离场才累加）。
   * ⚠️ 起不来**不许**拦住应用：澄清只是辅助能力，缺了它还有 chat-confirm 里
   *   那个 5 分钟的兜底定时器 —— 但也不能一声不吭，所以记 error 日志。
   */
  const clarifyWatch = require('./handlers/clarify-watch.cjs')
  const { timeoutNotice, adoptedText } = require('./core/clarify-notice.cjs')
  const taskCore = require('./core/task.cjs')
  try {
    clarifyWatch.start({
      powerMonitor,
      /* 上限直接给配置模块的输出（**别在这里翻译键名**，理由见 clarify-watch.cjs 的文件头） */
      readLimits: () => require('./core/clarify-config.cjs').normalize(config.get().assistant),      onTimeout: ({ sessionId, taskId, questions }) => {
        const task = taskCore.get(taskId)
        const taskTitle = task?.title ?? ''
        /* 留痕（用户回来后能看到「当时到底替我定了什么」）：日志 + 系统通知 */
        log.info(`澄清超时：${taskTitle || '（没有标题）'} → 已按默认继续（${adoptedText(questions) || '无可用选项'}）`)
        const notice = timeoutNotice({ taskTitle, questions })
        notifier.notify({ id: String(sessionId ?? ''), title: notice.title, body: notice.body })
      },
      onMuted: ({ taskId }) => log.warn(`澄清：任务 ${taskId} 离场等待累计超上限，本任务不再弹卡`),
    })
  } catch (error) {
    log.error(`澄清超时巡查启动失败：${error instanceof Error ? error.message : error}`)
  }

  /* 交给 main.cjs：藏到托盘时用它给用户一句「我还在这儿」 */
  return { notifier, schedules }
}
module.exports = { registerHandlers, wrapInvokeHandlers, trustedSender }
