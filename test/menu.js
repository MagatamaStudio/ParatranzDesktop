'use strict'

// 顶栏菜单与应用菜单的结构测试。
// 菜单是纯数据（template 数组），可以在假 electron 里构造出来逐项断言，
// 不需要真的弹出窗口——这类回归最容易在「加了新功能顺手改菜单」时被破坏。
const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

let failed = 0
let passed = 0

function check(name, cond, extra) {
  if (cond) passed++
  else {
    failed++
    console.log('FAIL  ' + name + (extra === undefined ? '' : '  ' + JSON.stringify(extra)))
  }
}

const userData = path.join(os.tmpdir(), 'pt-menu-' + process.pid)
fs.mkdirSync(userData, { recursive: true })

// ---------------- 假 electron ----------------
let lastPopup = null
let lastAppMenu = null

const fakeElectron = {
  app: {
    getPath: (n) => (n === 'userData' ? userData : path.join(userData, n)),
    whenReady: () => Promise.resolve(),
    on: () => {},
    quit: () => {},
    requestSingleInstanceLock: () => true,
    setAppUserModelId: () => {}
  },
  BrowserWindow: Object.assign(function BrowserWindow() {}, {
    getAllWindows: () => [],
    getFocusedWindow: () => null,
    fromWebContents: () => null
  }),
  Menu: {
    buildFromTemplate: (tpl) => ({ __template: tpl, popup: (opts) => { lastPopup = { template: tpl, opts: opts } } }),
    setApplicationMenu: (m) => { lastAppMenu = m },
    getApplicationMenu: () => lastAppMenu
  },
  ipcMain: { on: () => {}, handle: () => {}, removeHandler: () => {} },
  ipcRenderer: { on: () => {}, send: () => {} },
  dialog: {
    showMessageBoxSync: () => 1,
    showSaveDialog: () => Promise.resolve({ canceled: true }),
    showOpenDialog: () => Promise.resolve({ canceled: true })
  },
  shell: { openExternal: () => Promise.resolve(), openPath: () => Promise.resolve('') },
  session: { fromPartition: () => ({ fetch: () => Promise.resolve({ text: () => Promise.resolve('') }), webRequest: { onBeforeRequest: () => {} }, setPermissionRequestHandler: () => {} }) },
  webContents: Object.assign(function () {}, { getAllWebContents: () => [], fromId: () => null }),
  Tray: function Tray() { return { setToolTip() {}, setContextMenu() {}, on() {}, destroy() {}, displayBalloon() {} } },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createFromBitmap: () => ({ isEmpty: () => true }) },
  globalShortcut: { register: () => true, isRegistered: () => true, unregisterAll: () => {} },
  contextBridge: { exposeInMainWorld: () => {} },
  nativeTheme: { on: () => {}, shouldUseDarkColors: false },
  Notification: function () { return { show() {}, on() {} } }
}

const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron
  return origLoad.call(this, request, parent, isMain)
}

const root = path.join(__dirname, '..')
const store = require(path.join(root, 'src/main/store'))
const menu = require(path.join(root, 'src/main/menu'))

store.load()

// 造一个假的站点窗口
function fakeWin() {
  return {
    isDestroyed: () => false,
    webContents: {
      getURL: () => 'https://paratranz.cn/projects/10709/strings',
      toggleDevTools: () => {},
      id: 1
    },
    getTitle: () => '术语 - 测试项目'
  }
}

function labels(template) {
  return template.filter((i) => i && i.label).map((i) => i.label)
}

function flatLabels(template) {
  const out = []
  for (const item of template) {
    if (!item) continue
    if (item.label) out.push(item.label)
    if (Array.isArray(item.submenu)) for (const child of item.submenu) if (child && child.label) out.push(child.label)
  }
  return out
}

// ---------------- 1) 顶栏菜单：平铺，没有嵌套子菜单 ----------------
lastPopup = null
menu.popupForToolbar(fakeWin())
check('顶栏菜单：能弹出来', Boolean(lastPopup))

const tpl = (lastPopup && lastPopup.template) || []
const names = labels(tpl)
check('顶栏菜单：不是空菜单', names.length > 0, names)

const nested = tpl.filter((i) => i && Array.isArray(i.submenu))
const allowedNested = nested.filter((i) => /账号窗口/.test(i.label || ''))
check('顶栏菜单：除账号列表外不应有子菜单', nested.length === allowedNested.length,
  nested.map((i) => i.label))

// ---------------- 2) 顶栏菜单包含关键入口 ----------------
check('顶栏菜单：有屏蔽当前页', names.some((n) => /屏蔽本|屏蔽此/.test(n)), names)
check('顶栏菜单：有临时显示', names.some((n) => /临时显示/.test(n)))
check('顶栏菜单：有本地模型开关', names.some((n) => /本地模型改道/.test(n)), names)
check('顶栏菜单：有屏蔽管理', names.some((n) => /屏蔽管理/.test(n)))
check('顶栏菜单：有开发者工具', names.some((n) => /开发者工具/.test(n)))
check('顶栏菜单：有退出', names.some((n) => /退出/.test(n)))

// 不应该出现的噪音项：视图 / 窗口 那套在顶栏已经有按钮了
check('顶栏菜单：不该有「放大」这类视图项', !names.some((n) => /^(放大|缩小|实际大小)$/.test(n)), names)
check('顶栏菜单：不该有「最小化 / 关闭」', !names.some((n) => /^(最小化|关闭)$/.test(n)), names)
check('顶栏菜单：不该重复「重新加载」', !names.some((n) => /重新加载/.test(n)), names)

// ---------------- 3) 分隔线分组合理（不超过 4 段）----------------
const sepCount = tpl.filter((i) => i && i.type === 'separator').length
check('顶栏菜单：分隔线不超过 5 条', sepCount <= 5, sepCount)

// ---------------- 4) 本地模型开关：勾选状态跟着设置走 ----------------
const unslothItem = tpl.find((i) => i && /本地模型改道/.test(i.label || ''))
check('顶栏菜单：本地模型项是 checkbox', unslothItem && unslothItem.type === 'checkbox')
check('顶栏菜单：默认未勾选', unslothItem && unslothItem.checked === false)

store.updateSettings({ unsloth: { enabled: true, base: 'http://127.0.0.1:8888' } })
lastPopup = null
menu.popupForToolbar(fakeWin())
const tpl2 = lastPopup.template
const unslothItem2 = tpl2.find((i) => i && /本地模型改道/.test(i.label || ''))
check('顶栏菜单：开启后勾选', unslothItem2 && unslothItem2.checked === true)
// 勾选框已经表达了开关状态，标签上再挂「（已开）」是重复信息，属于要清理的杂乱
check('顶栏菜单：标签不重复表达状态', unslothItem2 && !/已开|开启|关闭/.test(unslothItem2.label), unslothItem2 && unslothItem2.label)
const settingRow = tpl2.find((i) => i && /本地模型设置/.test(i.label || ''))
check('顶栏菜单：开启后设置项不再提示未启用', settingRow && !/未启用/.test(settingRow.label), settingRow && settingRow.label)

store.updateSettings({ unsloth: { enabled: false } })
lastPopup = null
menu.popupForToolbar(fakeWin())
const settingRowOff = lastPopup.template.find((i) => i && /本地模型设置/.test(i.label || ''))
check('顶栏菜单：关闭时设置项提示未启用', settingRowOff && /未启用/.test(settingRowOff.label), settingRowOff && settingRowOff.label)
store.updateSettings({ unsloth: { enabled: true } })

// ---------------- 5) toggleUnsloth 能翻转并落库 ----------------
const before = store.snapshot().settings.unsloth.enabled
const after = menu.toggleUnsloth()
check('toggleUnsloth 返回值是翻转后的状态', after === !before, { before, after })
check('toggleUnsloth 写进了 store', store.snapshot().settings.unsloth.enabled === after)
// 翻回来，别影响后面的用例
menu.toggleUnsloth()
check('toggleUnsloth 可再次翻转', store.snapshot().settings.unsloth.enabled === before)

// ---------------- 6) 应用菜单结构 ----------------
lastAppMenu = null
menu.installAppMenu()
check('应用菜单：装上了', Boolean(lastAppMenu))
const appTpl = lastAppMenu.__template
const appNames = appTpl.map((i) => i.label)
check('应用菜单：顶层是 文件/屏蔽/本地模型/视图/窗口/帮助',
  JSON.stringify(appNames) === JSON.stringify(['文件', '屏蔽', '本地模型', '视图', '窗口', '帮助']), appNames)

const localMenu = appTpl.find((i) => i.label === '本地模型')
check('应用菜单：本地模型栏存在', Boolean(localMenu))
const localLabels = (localMenu.submenu || []).map((i) => i.label)
check('应用菜单：本地模型栏有开关', localLabels.some((n) => /启用本地模型改道/.test(n)), localLabels)
check('应用菜单：本地模型栏有设置入口', localLabels.some((n) => /设置/.test(n)), localLabels)

const allAppLabels = flatLabels(appTpl)
check('应用菜单：没有重复的「打开屏蔽管理」', allAppLabels.filter((n) => /打开屏蔽管理/.test(n)).length === 0, allAppLabels.filter((n) => /屏蔽管理/.test(n)))
check('应用菜单：屏蔽管理统一叫「屏蔽管理…」', allAppLabels.filter((n) => /屏蔽管理/.test(n)).every((n) => n === '屏蔽管理…'),
  allAppLabels.filter((n) => /屏蔽管理/.test(n)))

// ---------------- 7) 两个菜单的本地模型开关共享同一份状态 ----------------
store.updateSettings({ unsloth: { enabled: true } })
menu.syncMenuRevealState()   // 内部同时同步 unsloth 勾选
const localToggle = appTpl.find((i) => i.label === '本地模型').submenu.find((i) => /启用本地模型改道/.test(i.label))
check('应用菜单：sync 后勾选与 store 一致', localToggle.checked === true)

// ---------------- 8) 右键菜单不受影响 ----------------
lastPopup = null
menu.pageContextMenu(fakeWin(), { linkURL: 'https://paratranz.cn/projects/10709', selectionText: '', pageURL: 'https://paratranz.cn/' })
check('右键菜单：仍能弹出', Boolean(lastPopup))
const ctxNames = labels(lastPopup.template)
check('右键菜单：有屏蔽项目', ctxNames.some((n) => /屏蔽项目/.test(n)), ctxNames)
check('右键菜单：有在浏览器打开', ctxNames.some((n) => /在浏览器中打开/.test(n)), ctxNames)

Module._load = origLoad
try { fs.rmSync(userData, { recursive: true, force: true }) } catch (e) {}

console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
process.exit(failed ? 1 : 0)
