'use strict'

// 无头冒烟测试：用假的 electron 模块把主进程各模块 require 一遍，
// 确认没有「加载即崩」的语法/依赖错误。GUI 跑不起来的环境（CI、沙箱）靠这个兜底。
const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs')

let failed = 0
let passed = 0

function check(name, cond, extra) {
  if (cond) passed++
  else {
    failed++
    console.log('FAIL  ' + name + (extra === undefined ? '' : '  ' + JSON.stringify(extra)))
  }
}

// ---------------- 假 electron ----------------
const userData = path.join(require('node:os').tmpdir(), 'pt-headless-' + process.pid)
fs.mkdirSync(userData, { recursive: true })

const listeners = {}
const handlers = {}
const ipcMain = {
  on: (ch, fn) => { (listeners[ch] = listeners[ch] || []).push(fn) },
  handle: (ch, fn) => { handlers[ch] = fn },
  removeHandler: (ch) => { delete handlers[ch] }
}
const ipcRenderer = {
  on() {}, send() {}, invoke: () => Promise.resolve(null)
}

function FakeWebContents() {
  this.id = 1
  this.isDestroyed = () => false
  this.executeJavaScript = () => Promise.resolve(true)
  this.send = () => {}
  this.getURL = () => 'https://paratranz.cn/'
  this.on = () => {}
}
FakeWebContents.getAllWebContents = () => [new FakeWebContents()]

const fakeElectron = {
  app: {
    getPath: (name) => (name === 'userData' ? userData : path.join(userData, name)),
    whenReady: () => Promise.resolve(),
    on: () => {},
    quit: () => {},
    requestSingleInstanceLock: () => true,
    setAppUserModelId: () => {},
    disableHardwareAcceleration: () => {},
    exit: () => {}
  },
  BrowserWindow: Object.assign(function BrowserWindow() {
    this.webContents = new FakeWebContents()
    this.isDestroyed = () => false
    this.on = () => {}
    this.loadURL = () => Promise.resolve()
    this.loadFile = () => Promise.resolve()
    this.show = () => {}
    this.focus = () => {}
  }, {
    getAllWindows: () => [],
    getFocusedWindow: () => null,
    fromWebContents: () => null
  }),
  BrowserWindowConstructorOptions: {},
  Menu: { setApplicationMenu: () => {}, buildFromTemplate: () => ({ popup: () => {} }), getApplicationMenu: () => null },
  Tray: function Tray() { return { setToolTip() {}, setContextMenu() {}, on() {}, destroy() {} } },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  ipcMain: ipcMain,
  ipcRenderer: ipcRenderer,
  dialog: { showMessageBoxSync: () => 1, showSaveDialog: () => Promise.resolve({ canceled: true }), showOpenDialog: () => Promise.resolve({ canceled: true }) },
  shell: { openExternal: () => Promise.resolve(), openPath: () => Promise.resolve('') },
  session: { fromPartition: () => ({ fetch: () => Promise.resolve({ text: () => Promise.resolve('') }), webRequest: { onBeforeRequest: () => {} }, setPermissionRequestHandler: () => {} }) },
  webContents: FakeWebContents,
  contextBridge: { exposeInMainWorld: () => {} },
  nativeTheme: { on: () => {}, shouldUseDarkColors: false },
  Notification: function Notification() { return { show() {}, on() {} } },
  powerMonitor: { on: () => {} },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1920, height: 1080 } }) },
  globalShortcut: { register: () => true, unregisterAll: () => {} }
}

const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron
  return origLoad.call(this, request, parent, isMain)
}

const root = path.join(__dirname, '..')

// ---------------- 逐个 require ----------------
const modules = [
  'src/shared/pure',
  'src/shared/notify',
  'src/shared/userscript',
  'src/shared/unsloth',
  'src/main/store',
  'src/inject/loader',
  'src/inject/unsloth-loader',
  'src/main/injector',
  'src/main/plugins',
  'src/main/unsloth',
  'src/main/windows',
  'src/main/manage',
  'src/main/menu',
  'src/main/login',
  'src/main/notifications',
  'src/main/tray'
]
const loaded = {}
for (const m of modules) {
  try {
    loaded[m] = require(path.join(root, m))
    check('require ' + m, true)
  } catch (e) {
    check('require ' + m, false, String(e && e.message ? e.message : e))
  }
}

// ---------------- store 的 unsloth 默认值与归一化 ----------------
const store = loaded['src/main/store']
if (store) {
  try {
    store.load()
    const snap = store.snapshot()
    check('store: 有 unsloth 设置块', Boolean(snap.settings.unsloth), snap.settings && Object.keys(snap.settings))
    check('store: 默认关闭', snap.settings.unsloth.enabled === false)
    check('store: 默认地址', snap.settings.unsloth.base, 'http://127.0.0.1:8888')

    store.updateSettings({ unsloth: { enabled: true, base: 'http://127.0.0.1:9999', apiKey: 'sk-x' } })
    const snap2 = store.snapshot()
    check('store: 能写入 enabled', snap2.settings.unsloth.enabled === true)
    check('store: 能写入 base', snap2.settings.unsloth.base, 'http://127.0.0.1:9999')
    check('store: 能写入 apiKey', snap2.settings.unsloth.apiKey, 'sk-x')
    check('store: 未传的字段补默认（rewriteModel 仍为 true）', snap2.settings.unsloth.rewriteModel === true)

    // 只传一半字段时不能把其余字段抹成 undefined
    store.updateSettings({ unsloth: { enabled: false } })
    const snap3 = store.snapshot()
    check('store: 半更新不抹掉 base', snap3.settings.unsloth.base, 'http://127.0.0.1:9999')
    check('store: 半更新不抹掉 apiKey', snap3.settings.unsloth.apiKey, 'sk-x')
  } catch (e) {
    check('store 读写', false, String(e && e.message ? e.message : e))
  }
}

// ---------------- 改道客户端的注入源码可编译 ----------------
try {
  const uLoader = require(path.join(root, 'src/inject/unsloth-loader'))
  const src = uLoader.functionSource()
  check('unsloth 注入源码是函数字面量', src.startsWith('function'))
  const fn = new Function('return (' + src + ')')()
  check('unsloth 注入源码可编译', typeof fn === 'function')
} catch (e) {
  check('unsloth 注入源码', false, String(e && e.message ? e.message : e))
}

// ---------------- 主进程侧能注册 IPC ----------------
try {
  const unsloth = loaded['src/main/unsloth']
  if (unsloth) {
    unsloth.registerIpc()
    check('unsloth: 注册了 unsloth:request', (listeners['unsloth:request'] || []).length > 0)
    const cfg = unsloth.settings()
    check('unsloth: settings 返回合法配置', typeof cfg.base === 'string' && typeof cfg.enabled === 'boolean', cfg)
  }
} catch (e) {
  check('unsloth IPC 注册', false, String(e && e.message ? e.message : e))
}

// ---------------- manage 的 IPC 都挂上了 ----------------
try {
  const manage = loaded['src/main/manage']
  if (manage) {
    manage.registerManageIpc()
    check('manage: unsloth:probe 已注册', typeof handlers['unsloth:probe'] === 'function')
    check('manage: unsloth:save 已注册', typeof handlers['unsloth:save'] === 'function')
    check('manage: 原有的 manage:get 仍在', typeof handlers['manage:get'] === 'function')
  }
} catch (e) {
  check('manage IPC 注册', false, String(e && e.message ? e.message : e))
}

// ---------------- 注入器能拼出完整 bootstrap ----------------
try {
  const injector = loaded['src/main/injector']
  if (injector) {
    const wc = new FakeWebContents()
    injector.install(wc, { projectIds: [], userIds: [], revealAll: false, showPageFab: true }).then(() => {})
    check('injector: install 不抛错', true)
    check('injector: 导出了 pushUnslothConfig', typeof injector.pushUnslothConfig === 'function')
  }
} catch (e) {
  check('injector: install', false, String(e && e.message ? e.message : e))
}

// ---------------- 管理页 DOM 里的新元素 id 都存在 ----------------
try {
  const html = fs.readFileSync(path.join(root, 'src/ui/manage.html'), 'utf8')
  const ids = ['unslothOn', 'unslothBase', 'unslothKey', 'unslothModel', 'unslothRewrite', 'unslothProbe', 'unslothSave', 'unslothState']
  for (const id of ids) check('manage.html 有 #' + id, html.includes('id="' + id + '"'))

  const js = fs.readFileSync(path.join(root, 'src/ui/manage.js'), 'utf8')
  for (const id of ids) check('manage.js 用到 #' + id, js.includes("$('" + id + "')"))

  const preload = fs.readFileSync(path.join(root, 'src/preload/manage.js'), 'utf8')
  check('manage preload 暴露了 unslothProbe', preload.includes('unslothProbe'))
  check('manage preload 暴露了 unslothSave', preload.includes('unslothSave'))

  const shield = fs.readFileSync(path.join(root, 'src/preload/shield.js'), 'utf8')
  check('shield preload 转发 pt-unsloth-request', shield.includes('pt-unsloth-request'))
  check('shield preload 回传 pt-unsloth-response', shield.includes('pt-unsloth-response'))
  check('shield preload 回传 pt-unsloth-chunk', shield.includes('pt-unsloth-chunk'))
} catch (e) {
  check('管理页与 preload 检查', false, String(e && e.message ? e.message : e))
}

Module._load = origLoad
try { fs.rmSync(userData, { recursive: true, force: true }) } catch (e) {}

console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
process.exit(failed ? 1 : 0)
