'use strict'

const path = require('path')
const { BrowserWindow, ipcMain, dialog, session, webContents, WebContentsView } = require('electron')
const pure = require('../shared/pure')
const injector = require('./injector')
const store = require('./store')

const SITE = 'https://paratranz.cn/'
const PRELOAD = path.join(__dirname, '..', 'preload', 'shield.js')
const TOOLBAR_PRELOAD = path.join(__dirname, '..', 'preload', 'toolbar.js')
const TOOLBAR_PAGE = path.join(__dirname, '..', 'ui', 'toolbar.html')

// 顶栏高度。站点放在它下面的 WebContentsView 里，所以页面的 100vh
// 天然等于「窗口高度 − 顶栏高度」，不需要给 body 加 padding 去凑。
const NAV_HEIGHT = 34

// 站点内容按 webContents.id 登记；窗口另存一份反查表，因为窗口自己的
// webContents 现在是顶栏，不是站点。
const registry = new Map()
const byWindow = new Map()
let focusedAccount = 'default'

function partitionFor(account) {
  return 'persist:pt-' + (account || 'default')
}

function rulesState() {
  return store.snapshot().rulesState
}

let currentRules = pure.normalizeRules({})
let quitting = false
let contextMenuHandler = null

function setContextMenuHandler(fn) {
  contextMenuHandler = fn
}

function setQuitting(on) {
  quitting = !!on
}

function applyRules(snapshot) {
  const prev = currentRules
  currentRules = pure.normalizeRules({
    projects: snapshot.blocklist.projects,
    users: snapshot.blocklist.users,
    reveal: snapshot.reveal
  })
  const state = snapshot.rulesState || rulesState()
  for (const wc of siteContents()) {
    const url = wc.getURL()
    const wasWalled = !!pure.pageWallKey(prev, url)
    const isWalled = !!pure.pageWallKey(currentRules, url)
    injector.pushRules(wc, state).then((ok) => {
      if (!ok || !wasWalled || isWalled || wc.isDestroyed()) return
      // 从墙变成不墙：这个窗口的数据当初根本没取到，必须重新加载才算真放开
      wc.reload()
    })
  }
}

function sessionFor(account) {
  return session.fromPartition(partitionFor(account))
}

function installNetworkBackstop(ses) {
  if (ses.__ptBackstop) return
  ses.__ptBackstop = true
  const { webRequest } = ses
  webRequest.onBeforeRequest({ urls: ['*://paratranz.cn/api/*', '*://*.paratranz.cn/api/*'] }, (details, callback) => {
    const hit = pure.urlTargetsBlockedProject(currentRules, details.url)
    callback(hit ? { cancel: true } : {})
  })
}

function applyContextGuard(ses) {
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    callback(false)
  })
}

function createSiteWindow(options) {
  const opts = options || {}
  const account = opts.account || 'default'
  focusedAccount = account

  // 顶栏不走「往页面里塞一条固定条、再把内容整体下移」那种做法 ——
  // 那样 100vh 仍然等于整个窗口高度，页面底部会被顶出可视区
  // （实测视口 907、main 底边 938，分页条底部 923 被切掉）。
  // 这里让顶栏占住窗口自己的 webContents，站点放进一个 WebContentsView，
  // 视口天然就是「窗口高度 − 顶栏高度」，一条 CSS 补丁都不用。
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    backgroundColor: '#f4f5f7',
    title: 'Paratranz',
    autoHideMenuBar: true,
    webPreferences: {
      preload: TOOLBAR_PRELOAD,
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
      devTools: true
    }
  })

  const view = new WebContentsView({
    webPreferences: {
      preload: PRELOAD,
      partition: partitionFor(account),
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false,
      spellcheck: false,
      devTools: true
    }
  })
  win.contentView.addChildView(view)

  const wc = view.webContents
  const entry = { win: win, view: view, wc: wc, account: account, kind: 'site' }
  registry.set(wc.id, entry)
  byWindow.set(win, entry)

  // 窗口尺寸一变就把站点视图重新铺一遍，顶栏高度始终留给窗口自己
  const layout = () => {
    if (win.isDestroyed() || wc.isDestroyed()) return
    const b = win.getContentBounds()
    view.setBounds({
      x: 0,
      y: NAV_HEIGHT,
      width: Math.max(0, b.width),
      height: Math.max(0, b.height - NAV_HEIGHT)
    })
  }
  layout()
  win.on('resize', layout)
  win.on('maximize', layout)
  win.on('unmaximize', layout)
  win.on('enter-full-screen', layout)
  win.on('leave-full-screen', layout)

  const ses = sessionFor(account)
  installNetworkBackstop(ses)
  applyContextGuard(ses)

  wc.on('did-finish-load', () => {
    injector.pushRules(wc, rulesState())
    injector.upgradeCdp(wc, rulesState())
  })
  wc.on('dom-ready', () => pushNavState(wc))
  wc.on('did-navigate', () => pushNavState(wc))
  win.on('focus', () => { focusedAccount = account })
  win.on('close', (e) => {
    if (quitting) return
    if (store.snapshot().settings.closeToTray) {
      e.preventDefault()
      win.hide()
      require('./tray').hintHidden()
    }
  })
  win.on('closed', () => {
    registry.delete(wc.id)
    byWindow.delete(win)
  })

  guardNavigation(win, wc)
  if (contextMenuHandler) {
    wc.on('context-menu', (event, params) => contextMenuHandler(win, params))
  }

  win.loadFile(TOOLBAR_PAGE)

  const target = opts.url || SITE
  injector.install(wc, rulesState()).then(() => {
    if (win.isDestroyed() || wc.isDestroyed()) return
    wc.loadURL(target)
  })
  return win
}

// 从窗口反查站点内容 —— 窗口自己的 webContents 给了顶栏，不是站点。
function siteContentsOf(win) {
  if (!win || win.isDestroyed()) return null
  const entry = byWindow.get(win)
  if (entry && entry.wc && !entry.wc.isDestroyed()) return entry.wc
  // 兜底：不是 createSiteWindow 建的窗口（测试桩、或登记之前的一瞬间）
  // 就退回它自己的 webContents。正常运行下这个分支不会走到。
  return win.webContents || null
}

function guardNavigation(win, wc) {
  const denyIfBlocked = (rawUrl, retry) => {
    const hit = pure.urlTargetsBlockedProject(currentRules, rawUrl)
    if (!hit) return false
    const info = pure.parseSiteUrl(rawUrl)
    const label = info.projectId !== null ? '项目 ' + info.projectId : '地址'
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons: ['临时显示', '保持屏蔽'],
      defaultId: 1,
      cancelId: 1,
      title: '已被屏蔽',
      message: label + ' 已被本客户端屏蔽。',
      detail: rawUrl
    })
    if (choice === 0) {
      store.revealProject(hit)
      if (retry) retry()
    }
    return true
  }

  wc.on('will-navigate', (event, url) => {
    if (denyIfBlocked(url, () => {
      event.preventDefault()
      wc.loadURL(url)
    })) event.preventDefault()
  })

  wc.setWindowOpenHandler(({ url }) => {
    if (denyIfBlocked(url, () => { wc.loadURL(url) })) return { action: 'deny' }
    if (/^https:\/\/paratranz\.cn\//.test(url)) {
      createSiteWindow({ url: url, account: registry.get(wc.id) ? registry.get(wc.id).account : 'default' })
      return { action: 'deny' }
    }
    return { action: 'allow' }
  })
}

function siteContents() {
  const out = []
  for (const id of registry.keys()) {
    const entry = registry.get(id)
    const wc = webContents.fromId(id)
    if (!entry) continue
    if (!wc || wc.isDestroyed() || !entry.win || entry.win.isDestroyed()) {
      registry.delete(id)
      continue
    }
    if (entry.kind === 'site') out.push(wc)
  }
  return out
}

// 隐藏到托盘后，窗口对象还活着但不可见；这里把还活着的站点窗口都捞出来，
// 顺带清掉已经销毁的登记，避免调用方拿到一个僵尸窗口。
function liveSiteWindows() {
  const out = []
  for (const id of Array.from(registry.keys())) {
    const entry = registry.get(id)
    if (!entry || entry.kind !== 'site') continue
    if (!entry.win || entry.win.isDestroyed()) {
      registry.delete(id)
      continue
    }
    out.push(entry.win)
  }
  return out
}

// 用户说的「当前页面」是哪个窗口：站点窗口自己有焦点时就是它；焦点在设置这类
// 辅助窗口上时，用最近聚焦过的那个账号的窗口；都不行才退回第一个站点窗口。
function activeSiteWindow() {
  const focused = BrowserWindow.getFocusedWindow()
  if (focused && !focused.isDestroyed()) {
    const entry = byWindow.get(focused)
    if (entry && entry.kind === 'site') return focused
  }
  for (const entry of registry.values()) {
    if (entry && entry.kind === 'site' && entry.account === focusedAccount && entry.win && !entry.win.isDestroyed()) return entry.win
  }
  // 退回到第一个活着的站点窗口。这里不能再用 wc.getBrowserWindow() ——
  // 站点跑在 WebContentsView 里，那个方法拿不到宿主窗口。
  for (const entry of registry.values()) {
    if (entry && entry.kind === 'site' && entry.win && !entry.win.isDestroyed()) return entry.win
  }
  return null
}

function windowsFor(account) {
  const list = []
  for (const entry of registry.values()) {
    if (entry.account === account && !entry.win.isDestroyed()) list.push(entry.win)
  }
  return list
}

function registerIpc() {
  ipcMain.on('shield:intent', (event, msg) => handleIntent(event, msg))
  ipcMain.on('app:menu', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win || win.isDestroyed()) return
    // 顶栏那个按钮弹的是「平铺的快捷菜单」，不是应用菜单那份五层嵌套。
    // 导航按钮已经占了后退/前进/刷新/主页，再弹一份带视图和窗口的应用菜单只是噪音。
    require('./menu').popupForToolbar(win)
  })
  ipcMain.on('nav:action', (event, action) => {
    // 这个 IPC 现在来自顶栏（窗口自己的 webContents），要转给下面的站点视图
    const win = BrowserWindow.fromWebContents(event.sender)
    const wc = siteContentsOf(win)
    if (!wc || wc.isDestroyed()) return
    // 站点是 SPA，大部分前进后退只是同文档 history，Electron 的
    // navigationHistory 看不到这类记录，交给页面自己的 history 执行。
    if (action === 'back') wc.executeJavaScript('history.back()', true).catch(() => {})
    else if (action === 'forward') wc.executeJavaScript('history.forward()', true).catch(() => {})
    else if (action === 'reload') wc.reload()
    else if (action === 'home') wc.loadURL(SITE)
  })
}

// 导航按钮的可用状态推给顶栏（窗口自己的 webContents），不是推给站点。
function pushNavState(wc) {
  if (!wc || wc.isDestroyed()) return
  const entry = registry.get(wc.id)
  if (!entry || !entry.win || entry.win.isDestroyed()) return
  const bar = entry.win.webContents
  if (!bar || bar.isDestroyed()) return
  bar.send('nav:state', {
    canGoBack: wc.navigationHistory.canGoBack(),
    canGoForward: wc.navigationHistory.canGoForward()
  })
}

function handleIntent(event, msg) {
  const win = BrowserWindow.fromWebContents(event.sender)
  if (!win) return
  const payload = msg.payload || {}
  if (msg.type === 'activity') {
    // 页面里的 socket 帧说「有新东西」，立刻为该账号拉一次，不等轮询
    const entry = registry.get(event.sender.id)
    require('./notifications').pollAccountNow((entry && entry.account) || 'default')
    return
  }
  if (msg.type === 'block') {
    const isProject = payload.kind === 'project'
    const label = isProject ? '项目 ' + payload.id : '用户 ' + payload.id
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons: ['屏蔽', '取消'],
      defaultId: 1,
      cancelId: 1,
      title: '加入屏蔽名单',
      message: '屏蔽' + label + '？',
      detail: (payload.title || '') + '\n' + (payload.url || '')
    })
    if (choice !== 0) return
    const res = isProject
      ? store.addProject({ id: payload.id, name: payload.title || '', url: payload.url || '' })
      : store.addUser({ id: payload.id, username: String(payload.username || ''), url: payload.url || '' })
    if (!res.ok) dialog.showMessageBoxSync(win, { type: 'warning', message: res.error })
    return
  }
  if (msg.type === 'reveal') {
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons: ['临时显示', '继续屏蔽'],
      defaultId: 1,
      cancelId: 1,
      title: '临时解除屏蔽',
      message: '临时显示' + (payload.kind === 'project' ? '该项目' : '该用户') + '？',
      detail: '临时解除只维持到本次运行，重启后恢复屏蔽。'
    })
    if (choice !== 0) return
    if (payload.kind === 'project') store.revealProject(payload.id)
    else store.revealUser(payload.id)
  }
}

module.exports = {
  registerIpc,
  createSiteWindow,
  siteContents,
  siteContentsOf,
  liveSiteWindows,
  NAV_HEIGHT,
  windowsFor,
  activeSiteWindow,
  applyRules,
  sessionFor,
  registry,
  setQuitting,
  setContextMenuHandler,
  SITE
}
