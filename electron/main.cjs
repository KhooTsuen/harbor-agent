/**
 * 主进程
 *
 * 职责：
 *   ① **在 app ready 之前**把所有 Electron 的路径锁到 data/ 下（绝不写 C 盘）
 *   ② 建窗口、装配 IPC；不写具体业务（业务在 core/ 和 handlers/ 里）
 */

const path = require('node:path')
const fs = require('node:fs')
const { app, BrowserWindow, ipcMain, shell, dialog, Notification, Tray, Menu, powerMonitor } = require('electron')

const { DIRS, ensureDirs, auditNonC, markPackaged } = require('./core/paths.cjs')
const log = require('./core/log.cjs')
const config = require('./core/config.cjs')
const prewarm = require('./core/prewarm.cjs')
const bootCleanup = require('./boot-cleanup.cjs')
const { installCrashGuard } = require('./crash-guard.cjs')
const { runSelfTest, runScreenshot } = require('./selftest-report.cjs')
const { currentWorkdir, resolveWorkdir } = require('./handlers/workdir.cjs')
/* 开屏数据源（workspace:scan / task:testStatus）—— 自注册 handler，引一下就行 */
require('./handlers/workspace.cjs')
const {
  setupTray,
  destroyTray,
  showWindow,
  hideToTray,
  setQuitting,
  isQuitting,
} = require('./tray.cjs')
const windowState = require('./window-state.cjs')
const windowChrome = require('./handlers/window.cjs')

/* ★ 兜底要最早装：装晚了就抓不到启动阶段的异常 */
installCrashGuard()
const { registerHandlers } = require('./register-handlers.cjs')
let trayNotifier = null
const navigationPolicy = require('./navigation-policy.cjs')
const pluginWatcher = require('./core/plugin-watcher.cjs')
const imageHandler = require('./handlers/image.cjs')

/* ── ① 锁路径 —— 必须早于 app.whenReady() ─────────────────── */

if (app.isPackaged) {
  markPackaged(path.dirname(process.execPath))
}

ensureDirs()

/* Chromium 自己的缓存也塞进 data/，否则会跑去 C:\Users\...\AppData */
app.setPath('userData', path.join(DIRS.data, 'chromium'))
app.setPath('sessionData', path.join(DIRS.data, 'chromium'))
app.setPath('logs', DIRS.logs)
app.setPath('crashDumps', DIRS.crash)

/* 禁掉磁盘缓存之外的花销，顺便避免它往 C 盘写 GPU 着色器缓存 */
app.commandLine.appendSwitch('disk-cache-dir', path.join(DIRS.data, 'chromium', 'cache'))
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache')

/* Edge 扩展拉起的 native host：只跑 stdio 帧循环，不建窗口、不抢单实例锁。run() 同步阻塞永不返回，所以后面的窗口/IPC 代码根本没机会执行（判据 / 协议 / 实测全在 native-host.cjs 的文件头）。放这里是因为路径已经锁好、GUI 还一行没动。 */
if (require('./native-host.cjs').isHostArgv()) require('./native-host.cjs').run()

/* ── ② 窗口 ───────────────────────────────────────────────── */

const DEV_URL = process.env.VITE_DEV_SERVER_URL ?? ''
/** --self-test：无窗口启动，跑完自检打印结果然后退出（CI / 我验收用） */
const SELF_TEST = process.argv.includes('--self-test')
const SCREENSHOT = process.argv.includes('--screenshot')
/** 两个特殊模式都要跳过单实例锁，否则会被正在看的那个窗口拦住 */
const HEADLESS = SELF_TEST || SCREENSHOT

/* 错误观察哨 → data/errors，只记录不改行为（看它：`npm run errors`）。headless 模式**不装**：
   它俩跑的是真实数据目录，装了就等于把自检造的假错误写进用户数据。详见 error-observer.cjs 顶部。 */
if (!HEADLESS) require('./core/error-observer.cjs').install()

let mainWindow = null
const streams = new Map()

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#101010',
    /* 等页面画好再显示，避免白屏一闪；自检时不显示 */
    show: false,
    autoHideMenuBar: true,
    title: config.BRAND.name,
    /* 系统标题栏的背景隐藏、界面顶到窗口最上沿（见 handlers/window.cjs） */
    ...windowChrome.windowChromeOptions(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webviewTag: true,
    },
  })

  windowState.set(win)
  mainWindow = win

  win.once('ready-to-show', () => windowChrome.showAndMaximize(win, HEADLESS))

  /* 外链只走白名单（core/url-policy.cjs）+ 导航策略与 webview 加固（navigation-policy.cjs） */
  navigationPolicy.install({
    app,
    win,
    getMode: () => config.get().general.browserNavigation ?? 'ask',
    /* 网页里的 window.open / target=_blank 转成界面里的新标签页（详见 navigation-policy.cjs） */
    onPopup: (url) => send('browser:openTab', url),
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    require('./core/url-policy.cjs').openExternalSafe(shell, url, 'window-open')
    return { action: 'deny' }
  })

  if (DEV_URL) {
    void win.loadURL(DEV_URL)
    win.webContents.openDevTools({ mode: 'detach' })
  } else {
    void win.loadFile(path.join(__dirname, '..', 'dist', 'index.html'))
  }

  /* 关窗口 ≠ 退出：本地 agent 常跑长任务，点 × 就杀进程太粗暴 —— 默认藏托盘、
     任务继续跑，点托盘图标回来。自检 / 截图模式例外（那两种要能正常退出）。 */
  win.on('close', (event) => {
    if (HEADLESS || isQuitting()) return
    if (config.get().general.minimizeToTray === false) return
    event.preventDefault()
    /* 藏到托盘（第一次会补一条系统通知告诉用户「还在这儿」）—— 见 tray.cjs */
    hideToTray(win)
  })

  win.on('closed', () => {
    windowState.set(null)
    mainWindow = null
  })

  if (SELF_TEST) {
    win.webContents.once('did-finish-load', () => {
      void runSelfTest(win)
    })
  }

  if (SCREENSHOT) {
    log.info('截图模式已启用，等页面加载完')
    win.webContents.once('did-finish-load', () => {
      log.info('页面加载完成，开始截图')
      void runScreenshot(win)
    })
  }
}

/* ── 非自检时的窗口 ──────────────────────────────────────── */

/* ══════════════════════════════════════════════════════════
   ③ IPC
   ══════════════════════════════════════════════════════════ */

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

/* ── 自检：给截图/单测用 ─────────────────────────────────── */

ipcMain.handle('app:selfTest', () => {
  const audits = auditNonC()
  return {
    ok: audits.every((a) => a.ok),
    version: app.getVersion(),
    electron: process.versions.electron,
    node: process.versions.node,
    dataDir: DIRS.data,
    workdir: currentWorkdir(),
    audits,
    config: config.forRenderer(),
  }
})

/* ── 配置 ───────────────────────────────────────────────── */

ipcMain.handle('config:get', () => config.forRenderer())

ipcMain.handle('config:patch', (_event, partial) => {
  /* 界面传来的 apiKey 先搬进凭证库，落进配置的只有 credentialRef */
  const incoming = require('./core/config-secrets.cjs').absorb(partial)
  config.patch(incoming)
  log.info('配置已更新')
  return { ok: true, config: config.forRenderer() }
})

ipcMain.handle('config:reset', () => {
  config.reset()
  return { ok: true, config: config.forRenderer() }
})

/* ── ④ 生命周期 ───────────────────────────────────────────── */

/* 单实例：再点一次 exe 就聚焦已有窗口，而不是开第二个 */
const gotLock = HEADLESS || app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(() => {
    /* 装配会读配置并预热凭据：必须等 safeStorage 就绪，且早于窗口发起 IPC。 */
    const handlers = registerHandlers({
      ipcMain,
      app,
      Notification, powerMonitor,
      config,
      log,
      send,
      streams,
      setQuitting,
      showWindow,
      getMainWindow: () => mainWindow,
      workdir: { currentWorkdir, resolveWorkdir },
    })
    trayNotifier = handlers.notifier
    handlers.schedules.start()
    log.info(`启动：Electron ${process.versions.electron} / Node ${process.versions.node}`)
    log.info(`数据目录：${DIRS.data}`)
    log.info(`参数：${process.argv.slice(1).join(' ')}`)
    log.info(`模式：self-test=${SELF_TEST} screenshot=${SCREENSHOT}`)

    /* 启动自检：数据目录只要落在 C 盘就报警 */
    for (const audit of auditNonC()) {
      if (!audit.ok) log.error(`⚠ ${audit.label} 落在 C 盘：${audit.dir}`)
    }

    /* 上一轮如果是被强杀/崩溃退出的，任务会卡在 running（续不了）—— 见 boot-cleanup.cjs */
    bootCleanup.sweepStaleTasks()

    /* 经验库一次性迁移（第一阶段：候选归并与待办降噪）—— 幂等，跑过就跳过。
       放在窗口之前：界面第一眼读到的 stats 就该是迁移后的数。失败不影响启动，
       原文件不动，但要说清原因（静默失败等于下次照旧）。 */
    try {
      const r = require('./core/experience-migrate.cjs').run()
      if (!r.ok) log.warn(`经验迁移未完成（原文件未改动）：${r.error}`)
      else if (!r.skipped) log.info(`经验迁移：${r.before} → ${r.after} 条（归并 ${r.merged}、归档 ${r.archived}）`)
    } catch (error) {
      log.warn(`经验迁移异常（原文件未改动）：${error instanceof Error ? error.message : error}`)
    }

    createWindow()

    /* 托盘：自检/截图模式不需要（那两种模式要能干净退出） */
    if (!HEADLESS) setupTray({ onCreateWindow: createWindow, notify: trayNotifier?.notify })

    /* 自动备份：一天一次。便携版拷 U 盘时中途拔了，data 会残 —— 靠这个兜底 */
    try {
      const r = require('./core/backup.cjs').maybeAuto()
      log.info(r.skipped ? '自动备份：今天已经备过了' : `自动备份完成：${r.name}`)
    } catch (error) {
      log.warn(`自动备份失败：${error instanceof Error ? error.message : error}`)
    }

    /* MCP 后台启动：要 spawn 子进程并等握手（最多 20s），不能阻塞窗口显示。
       机器环境探测同理（为什么这么设计见 machine-env.cjs 的文件头）。 */
    void require('./core/mcp.cjs').boot(config).then(() => log.info('MCP 初始化完成'))
    void require('./core/machine-env.cjs').warm()
    pluginWatcher.install({ send }) // 插件热插拔：监听 data/plugins/，增删自动重扫 + 通知前端
    imageHandler.register({ send }) // 生图出图后：落盘 + 写会话 + 通知前端（见 handlers/image.cjs）
    /* token 优化：启动预热（默认关；config.cache.prewarm=true 才发一次「只带稳定前缀」的请求） */
    void prewarm.maybeRun()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  /*
   * 退出前必须把终端子进程杀干净。
   * 不杀的话每开一次窗口就漏一批 cmd.exe —— conpty 的子进程不会
   * 随着父进程退出自动结束，它们挂在 ConPTY 会话上。
   */
  app.on('will-quit', () => {
    bootCleanup.onQuit({ destroyTray })
  })
}

module.exports = { currentWorkdir, send }
