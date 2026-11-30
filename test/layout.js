'use strict'

// 窗口结构的回归测试。
//
// 背景：顶栏原来是「往页面里塞一条 position:fixed 的条，再给 body 加 padding-top」，
// 视口没变小，100vh 仍等于整个窗口高度，页面底部被顶出可视区
// （实测视口 907、main 底边 938、分页条底部 923，全被切掉 20~31px）。
// 现在顶栏占窗口自己的 webContents，站点放进下沉 NAV_HEIGHT 的 WebContentsView。

const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const Module = require('node:module')

let failed = 0
let passed = 0
function check(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) passed++
  else { failed++; console.log('FAIL  ' + name + '\n      expected ' + e + '\n      actual   ' + a) }
}
function ok(name, cond, extra) {
  if (cond) passed++
  else { failed++; console.log('FAIL  ' + name + (extra === undefined ? '' : '  ' + JSON.stringify(extra))) }
}

const userData = path.join(os.tmpdir(), 'pt-layout-' + process.pid)
fs.mkdirSync(userData, { recursive: true })

// ---- 假 electron：记录 setBounds / addChildView ----
const created = []
const addedViews = []

function FakeWc(id) {
  return {
    id: id,
    destroyed: false,
    isDestroyed() { return this.destroyed },
    getURL: () => 'https://paratranz.cn/projects/1',
    send() { (this.sent = this.sent || []).push(Array.from(arguments)) },
    on() {},
    once() {},
    loadURL() {},
    reload() {},
    executeJavaScript: () => Promise.resolve(),
    toggleDevTools() {},
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    setWindowOpenHandler() {},
    session: {}
  }
}

let nextWcId = 100
function FakeWebContentsView() {
  this.webContents = FakeWc(nextWcId++)
  this.bounds = null
  this.setBounds = (b) => { this.bounds = b }
  created.push(this)
}

function FakeBrowserWindow(opts) {
  this.opts = opts
  this.destroyed = false
  this.handlers = {}
  this.contentView = { addChildView: (v) => addedViews.push(v) }
  this.webContents = FakeWc(1)
  this.loadFile = (f) => { this.loadedFile = f }
  this.getContentBounds = () => ({ x: 0, y: 0, width: 1280, height: 860 })
  this.isDestroyed = () => this.destroyed
  this.on = (ev, fn) => { (this.handlers[ev] = this.handlers[ev] || []).push(fn) }
  this.show = () => {}
  this.focus = () => {}
  this.getTitle = () => 'Paratranz'
  created.push(this)
}
FakeBrowserWindow.getAllWindows = () => []
FakeBrowserWindow.getFocusedWindow = () => null
FakeBrowserWindow.fromWebContents = () => null

const fakeElectron = {
  app: { getPath: (n) => (n === 'userData' ? userData : path.join(userData, n)), whenReady: () => Promise.resolve(), on() {}, quit() {}, requestSingleInstanceLock: () => true },
  BrowserWindow: FakeBrowserWindow,
  WebContentsView: FakeWebContentsView,
  ipcMain: { on() {}, handle() {} },
  ipcRenderer: { on() {}, send() {} },
  Menu: { buildFromTemplate: () => ({ popup() {} }), setApplicationMenu() {}, getApplicationMenu: () => null },
  Tray: function () { return { setToolTip() {}, setContextMenu() {}, on() {}, destroy() {} } },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  dialog: { showMessageBoxSync: () => 1 },
  shell: {},
  session: { fromPartition: () => ({ webRequest: { onBeforeRequest() {} }, setPermissionRequestHandler() {} }) },
  webContents: Object.assign(function () {}, { getAllWebContents: () => [], fromId: () => null }),
  contextBridge: { exposeInMainWorld() {} },
  nativeTheme: { on() {} },
  globalShortcut: { register: () => true, unregisterAll() {} }
}

const origLoad = Module._load
Module._load = function (r, p, m) { return r === 'electron' ? fakeElectron : origLoad.call(this, r, p, m) }

const root = path.join(__dirname, '..')
require(path.join(root, 'src/main/store')).load()
const windows = require(path.join(root, 'src/main/windows'))
const NAV = windows.NAV_HEIGHT

// ---- 1) 常量 ----
check('顶栏高度是 34', NAV, 34)

// ---- 2) 建窗口 ----
const win = windows.createSiteWindow({ account: 'default' })
ok('建出了窗口', Boolean(win))

const view = addedViews[addedViews.length - 1]
ok('站点是 WebContentsView', Boolean(view) && typeof view.setBounds === 'function')

// ---- 3) 站点视图下沉 NAV，高度是窗口高度减 NAV ----
const b = view && view.bounds
check('站点视图从顶栏下面开始', b && b.y, NAV)
check('站点视图高度 = 窗口内容高度 − 顶栏', b && b.height, 860 - NAV)
check('站点视图宽度铺满', b && b.width, 1280)

// ---- 4) 顶栏加载的是自己的页面，不是站点 ----
ok('顶栏加载了 toolbar.html', /toolbar\.html$/.test(String(win.loadedFile)), win.loadedFile)
ok('顶栏 preload 指向 toolbar.js', /toolbar\.js$/.test(String(win.opts.webPreferences.preload)), win.opts.webPreferences.preload)

// ---- 5) 窗口自己的 webContents 不是站点，反查能拿到站点 ----
ok('窗口 webContents ≠ 站点 webContents', win.webContents !== view.webContents)
check('siteContentsOf 返回站点视图', windows.siteContentsOf(win) === view.webContents, true)

// ---- 6) 缩放窗口后重新铺 ----
const resize = (win.handlers.resize || [])[0]
ok('监听了窗口 resize', typeof resize === 'function')
win.getContentBounds = () => ({ x: 0, y: 0, width: 1000, height: 700 })
if (resize) resize()
check('resize 后高度跟着变', view.bounds.height, 700 - NAV)
check('resize 后宽度跟着变', view.bounds.width, 1000)
check('resize 后仍然下沉 NAV', view.bounds.y, NAV)

// ---- 7) 窗口很矮时高度不能变负 ----
win.getContentBounds = () => ({ x: 0, y: 0, width: 800, height: 20 })
if (resize) resize()
check('窗口比顶栏还矮时高度钳到 0', view.bounds.height, 0)

// ---- 8) 反查不到就返回 null ----
check('null 窗口返回 null', windows.siteContentsOf(null), null)

Module._load = origLoad
try { fs.rmSync(userData, { recursive: true, force: true }) } catch (e) {}

console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
process.exit(failed ? 1 : 0)
