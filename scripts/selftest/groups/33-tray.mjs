import { join, require, ROOT } from '../env.mjs'
import { check, group } from '../harness.mjs'
import { readFileSync } from 'node:fs'
import Module from 'node:module'

/* ══════════════════════════════════════════════════════════════
   托盘（关窗口 ≠ 退出）

   用户报「点 × 就退出了」「右下角图标右键没菜单」——查下来是同一件事：
   点 × 其实好好地藏到了托盘（用 WM_CLOSE 复现验证过），但**右键弹不出菜单**
   就再也叫不回来，看着就像退出。

   这一组用假 electron 真跑一遍托盘逻辑（tray.cjs 在模块加载时就 require
   electron，纯 Node 里必须先挂假的）：
     · 右键 → 真的调 popUpContextMenu（不是只挂在 setContextMenu 上）
     · 左键 → 显示窗口
     · 菜单里有「显示窗口」和「退出」
     · 藏到托盘会隐藏窗口，并且**只提示一次**「我还在这儿」
   ══════════════════════════════════════════════════════════════ */

/** 假 electron：Tray / Menu / app 都记下被怎么用了 */
function fakeElectron({ failMenu = false } = {}) {
  const trays = []
  const menus = []
  class FakeTray {
    constructor(icon) {
      this.icon = icon
      this.handlers = new Map()
      this.popped = 0
      this.tooltip = ''
      this.destroyed = 0
      trays.push(this)
    }
    /* 真的 Tray 有 destroy；退出时要靠它把图标摘掉（用户报过「退出后还在」） */
    destroy() {
      this.destroyed += 1
    }
    isDestroyed() {
      return this.destroyed > 0
    }
    setToolTip(text) {
      this.tooltip = text
    }
    setContextMenu(menu) {
      this.contextMenu = menu
    }
    popUpContextMenu(menu) {
      this.popped += 1
      this.poppedWith = menu
    }
    on(event, handler) {
      this.handlers.set(event, handler)
    }
    emit(event) {
      this.handlers.get(event)?.()
    }
  }
  class FakeMenu {
    static buildFromTemplate(template) {
      if (failMenu) throw new Error('fixture menu failure')
      const menu = { template }
      menus.push(menu)
      return menu
    }
  }
  const app = {
    quitCalls: 0,
    quit() {
      this.quitCalls += 1
    },
  }
  return { FakeTray, FakeMenu, app, trays, menus }
}

/** 用假 electron 加载一次 tray.cjs（模块加载时就 require electron，必须挂假的） */
function loadTray(fake) {
  const originalLoad = Module._load
  Module._load = function (request, ...rest) {
    if (request === 'electron') return { app: fake.app, Tray: fake.FakeTray, Menu: fake.FakeMenu }
    return originalLoad.call(this, request, ...rest)
  }
  try {
    /* 每次都拿一份干净的：删掉缓存，避免上一组留下的 tray 单例 */
    for (const key of Object.keys(require.cache ?? {})) {
      if (key.includes('tray.cjs') || key.includes('window-state.cjs')) delete require.cache[key]
    }
    return require(join(ROOT, 'electron/tray.cjs'))
  } finally {
    Module._load = originalLoad
  }
}

function fakeWindow() {
  const calls = []
  return {
    calls,
    win: {
      isMinimized: () => false,
      show: () => calls.push('show'),
      focus: () => calls.push('focus'),
      hide: () => calls.push('hide'),
    },
  }
}

/* 品牌名从配置读 —— 断言里别再写死，不然改名时会和实现一起错 */
const brandName = require(join(ROOT, 'electron/core/config-defaults.cjs')).BRAND.name

export async function run() {
  group('托盘 / 菜单与显示窗口')

  const fake = fakeElectron()
  const tray = loadTray(fake)
  /* windowState.get() 拿不到窗口时走 createWindowHook —— 这里塞一个真窗口 */
  const { calls, win } = fakeWindow()
  const windowState = require(join(ROOT, 'electron/window-state.cjs'))
  windowState.set(win)

  /*
   * ★ 打包布局：build-portable 把 build/ 拷进 resources/app/，而托盘原来只找
   *   resources/build/ —— 路径对不上，**打包版的托盘图标一直是坏的**。
   *   这里直接按打包后的目录结构造一遍，确认候选里有那一条。
   */
  const traySrc = readFileSync(join(ROOT, 'electron/tray.cjs'), 'utf8')
  check(
    '★ 托盘图标候选包含打包后的位置（resources/app/build）',
    traySrc.includes("'app', 'build', 'icon-128.png'"),
  )


  check(
    '★ will-quit 里显式销毁托盘（不指望 Electron 自动清理）',
    /*
     * 退出清理后来搬到了 boot-cleanup.cjs（main.cjs 贴 300 行上限了），
     * 所以两个文件**合起来看** —— 关心的是「行为还在不在」，
     * 不该因为搬了个家就白红（这个项目里已经有过一次同样的教训）。
     */
    /will-quit'[\s\S]{0,400}?onQuit\(/.test(
      readFileSync(join(ROOT, 'electron/main.cjs'), 'utf8'),
    ) &&
      /destroyTray\?\.\(\)/.test(
        readFileSync(join(ROOT, 'electron/boot-cleanup.cjs'), 'utf8'),
      ),
  )

  const shownNotices = []
  tray.setupTray({ notify: (payload) => shownNotices.push(payload) })

  check('托盘创建了', fake.trays.length === 1)
  if (fake.trays.length === 0) {
    /* ★ 曾经在这里直接崩过：干净 clone 里没有图标文件 → 托盘不创建 →
       下一行访问 fake.trays[0].tooltip 抛 TypeError，整组测试挂掉。
       现在给出人话就早退，免得后来人对着一个 TypeError 猜半天。 */
    check('托盘图标文件在（build/icon.png 必须进仓库）', false)
    return
  }
  const icon = fake.trays[0]
  check('设了 tooltip（跟着品牌走）', icon.tooltip === brandName)

  /*
   * ★ 窗口标题也得跟着品牌走 —— 这条漂过：改名 Harbor 之后 `index.html` 的 <title>
   *   还写着 Personal Agent，于是 OS 窗口标题、任务栏、Alt+Tab 里都是旧名
   *   （截图探针读 document.title 时逮到的）。
   */
  const html = readFileSync(join(ROOT, 'index.html'), 'utf8')
  check(
    '★ 窗口标题（index.html）跟品牌一致',
    html.includes(`<title>${brandName}</title>`),
    (html.match(/<title>([^<]*)<\/title>/) ?? [])[1],
  )


  const labels = (fake.menus[0]?.template ?? []).map((item) => item.label ?? `(${item.type})`)
  check('菜单里有「显示窗口」和「退出」', labels.includes('显示窗口') && labels.includes('退出'), labels.join(', '))

  /* ★ 右键：必须真的弹菜单（这是用户报的那个问题） */
  check('注册了右键处理', typeof icon.handlers.get('right-click') === 'function')
  check('没有只靠 setContextMenu（Windows 上要显式弹）', icon.contextMenu === undefined)
  icon.emit('right-click')
  check('★ 右键真的调了 popUpContextMenu', icon.popped === 1, String(icon.popped))
  check('弹的就是那份菜单', icon.poppedWith === fake.menus[0])

  /* 左键 / 双击 → 显示窗口 */
  calls.length = 0
  icon.emit('click')
  icon.emit('double-click')
  check('左键和双击都显示窗口', calls.filter((c) => c === 'show').length === 2, calls.join(','))

  /*
   * 菜单项：两项都要在，而且点了真有用。
   * 用 find + 可选调用（不是 find(...).click()）—— 后者的写法在菜单项缺失时
   * 会直接抛异常把整组测试带崩，那样虽然也是红，但看不出是缺了哪一项。
   */
  const showItem = fake.menus[0].template.find((item) => item.label === '显示窗口')
  const quitItem = fake.menus[0].template.find((item) => item.label === '退出')
  check('菜单两项都在', Boolean(showItem) && Boolean(quitItem))

  calls.length = 0
  showItem?.click()
  check('菜单「显示窗口」能叫回来', calls.includes('show'))

  quitItem?.click()
  check('菜单「退出」真的退出', fake.app.quitCalls === 1 && tray.isQuitting() === true)

  group('托盘 / 藏起来的提示')
  calls.length = 0
  tray.hideToTray(win)
  check('藏到托盘 = 隐藏窗口', calls.includes('hide'))
  check('★ 第一次会提示「我还在这儿」（否则用户以为退出了）', shownNotices.length === 1, String(shownNotices.length))
  check('提示里说明怎么回来', /托盘/.test(shownNotices[0]?.body ?? ''))

  tray.hideToTray(win)
  check('第二次不再提示（避免骚扰）', shownNotices.length === 1, String(shownNotices.length))

  group('托盘 / 接线')
  const mainSrc = readFileSync(join(ROOT, 'electron/main.cjs'), 'utf8')
  check('★ 点 × 只有成功藏到托盘才取消关窗', mainSrc.includes('if (hideToTray(win)) event.preventDefault()'))
  check('二次启动走能恢复并显示隐藏窗口的入口', /second-instance[^\n]*showWindow\(\)/.test(mainSrc))
  check('托盘拿到了通知器（提示复用同一套系统通知）', mainSrc.includes('notify: trayNotifier?.notify'))
  const handlersSrc = readFileSync(join(ROOT, 'electron/register-handlers.cjs'), 'utf8')
  /* 通知器**在**交回去的清单里就行 —— 清单里后来还多了别的东西（如 schedules），
     钉死 `return { notifier }` 会把「多交一样」误判成「没交」。 */
  check('注册清单把通知器交回去了', /return \{ notifier/.test(handlersSrc))

  /*
   * ★ 退出时托盘图标要消失（用户报过「退出后图标还挂着」）。
   *   这里真调一次 destroyTray，看假托盘有没有收到 destroy。
   */
  const trayModule = require(join(ROOT, 'electron/tray.cjs'))
  const before = fake.trays[0]?.destroyed ?? 0
  trayModule.destroyTray()
  check(
    '★ destroyTray 真的销毁了托盘图标',
    (fake.trays[0]?.destroyed ?? 0) === before + 1,
    `${before} → ${fake.trays[0]?.destroyed}`,
  )
  check('销毁后再调不报错（幂等）', (trayModule.destroyTray(), true))

  const brokenElectron = fakeElectron({ failMenu: true })
  const broken = loadTray(brokenElectron)
  const hidden = fakeWindow()
  broken.setupTray()
  check('初始化中途失败清理托盘，且不能藏窗', brokenElectron.trays[0]?.destroyed === 1 && broken.hideToTray(hidden.win) === false && hidden.calls.length === 0)
}
