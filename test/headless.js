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
  'src/inject/localmodel-loader',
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

// ---------------- store 的本机模型开关 ----------------
const store = loaded['src/main/store']
if (store) {
  try {
    store.load()
    const snap = store.snapshot()
    check('store: 有 unsloth 设置块', Boolean(snap.settings.unsloth), snap.settings && Object.keys(snap.settings))
    check('store: 默认关闭', snap.settings.unsloth.enabled === false)
    check('store: 复读修正默认关', snap.settings.unsloth.compat === false)
    check('store: 字段就这八个', JSON.stringify(Object.keys(snap.settings.unsloth)), '["enabled","compat","port","resolveNames","trimPunct","keepWidth","keepHalfPunct","rules"]')
    check('store: 人名解析默认关', snap.settings.unsloth.resolveNames === false)
    check('store: 规则默认空', Array.isArray(snap.settings.unsloth.rules) && snap.settings.unsloth.rules.length === 0)

    store.updateSettings({ unsloth: { enabled: true } })
    const snap2 = store.snapshot()
    check('store: 能写入 enabled', snap2.settings.unsloth.enabled === true)

    store.updateSettings({ unsloth: { compat: true } })
    check('store: 能写入 compat', store.snapshot().settings.unsloth.compat, true)
    check('store: 写 compat 不影响 enabled', store.snapshot().settings.unsloth.enabled, true)

    // 只传一半字段时不能把其余字段抹成 undefined
    store.updateSettings({ unsloth: {} })
    const snap3 = store.snapshot()
    check('store: 空更新不关掉开关', snap3.settings.unsloth.enabled, true)
    check('store: 空更新不关掉复读修正', snap3.settings.unsloth.compat, true)

    // 老版本设置里带了 base / apiKey / forceModel，升级上来应当被丢掉
    store.updateSettings({ unsloth: { enabled: true, base: 'http://x', apiKey: 'k', forceModel: 'm' } })
    const snap4 = store.snapshot()
    check('store: 旧字段被丢弃', JSON.stringify(Object.keys(snap4.settings.unsloth)), '["enabled","compat","port","resolveNames","trimPunct","keepWidth","keepHalfPunct","rules"]')

    // 回归：勾上「复读修正」→ 保存 → 勾选框得留住。
    // 这条链路是 表单 → buildSavePatch → store.updateSettings，跟界面上点一下等价。
    const sharedCfg = loaded['src/shared/unsloth']
    store.updateSettings({ unsloth: { enabled: true, compat: false } })
    const patchOn = sharedCfg.buildSavePatch({ enabled: true, compat: true, port: '8888' })
    store.updateSettings({ unsloth: patchOn })
    check('勾上复读修正后确实存进去了', store.snapshot().settings.unsloth.compat === true, store.snapshot().settings.unsloth.compat)
    check('勾上复读修正不影响本机模型开关', store.snapshot().settings.unsloth.enabled === true)

    store.updateSettings({ unsloth: sharedCfg.buildSavePatch({ enabled: true, compat: false }) })
    check('再点一下能取消', store.snapshot().settings.unsloth.compat === false, store.snapshot().settings.unsloth.compat)
  } catch (e) {
    check('store 读写', false, String(e && e.message ? e.message : e))
  }
}

// ---------------- 本机模型客户端的注入源码可编译 ----------------
try {
  const lmLoader = require(path.join(root, 'src/inject/localmodel-loader'))
  const src = lmLoader.functionSource()
  check('localmodel 注入源码是函数字面量', src.startsWith('function'))
  const fn = new Function('return (' + src + ')')()
  check('localmodel 注入源码可编译', typeof fn === 'function')
} catch (e) {
  check('localmodel 注入源码', false, String(e && e.message ? e.message : e))
}

// ---------------- 主进程侧能注册 IPC ----------------
try {
  const lm = loaded['src/main/unsloth']
  if (lm) {
    lm.registerIpc()
    check('localmodel: 注册了 unsloth:request', (listeners['unsloth:request'] || []).length > 0)
    const cfg = lm.settings()
    check('localmodel: settings 返回合法配置', typeof cfg.enabled === 'boolean', cfg)
    check('localmodel: 导出了 probe', typeof lm.probe === 'function')
  }
} catch (e) {
  check('localmodel IPC 注册', false, String(e && e.message ? e.message : e))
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
    check('injector: 导出了 pushLocalModelConfig', typeof injector.pushLocalModelConfig === 'function')
    check('injector: 导出了 refreshLocalModel', typeof injector.refreshLocalModel === 'function')
    check('injector: 导出了 refreshLocalModelAll', typeof injector.refreshLocalModelAll === 'function')
  }
} catch (e) {
  check('injector: install', false, String(e && e.message ? e.message : e))
}

// ---------------- 管理页 DOM 里的新元素 id 都存在 ----------------
try {
  const html = fs.readFileSync(path.join(root, 'src/ui/manage.html'), 'utf8')

  // 页面里引用的本地脚本 / 样式必须真实存在。
  // 路径写错时浏览器只是静默 404，界面上表现为「功能没生效」，极难发现 ——
  // 0.2.17 的 i18n 就是栽在这上面（文件在 src/shared，script 却按 src/ui 相对找）。
  const refs = []
  for (const m of html.matchAll(/(?:src|href)=\"([^\"#]+\.(?:js|css))\"/g)) refs.push(m[1])
  check('页面至少引用了 2 个本地资源', refs.length >= 2, refs)
  for (const ref of refs) {
    if (/^https?:/.test(ref)) continue
    check('页面资源存在: ' + ref, fs.existsSync(path.join(root, 'src/ui', ref)))
  }
  const ids = ['unslothOn', 'unslothCompat', 'unslothPort', 'unslothProbe', 'unslothState']
  for (const id of ids) check('manage.html 有 #' + id, html.includes('id="' + id + '"'))

  const js = fs.readFileSync(path.join(root, 'src/ui/manage.js'), 'utf8')
  for (const id of ids) check('manage.js 用到 #' + id, js.includes("$('" + id + "')"))

  const preload = fs.readFileSync(path.join(root, 'src/preload/manage.js'), 'utf8')
  check('manage preload 暴露了 unslothProbe', preload.includes('unslothProbe'))
  check('manage preload 暴露了 unslothSave', preload.includes('unslothSave'))
  // 0.2.4 的勾选框弹回去：页面把旧设置铺在新值后面。换算挪到 preload 了，
  // 这里盯住「页面不再自己拼补丁」和「preload 走的是 buildSavePatch」。
  check('本机模型换算在 preload 里做', preload.includes('buildSavePatch'))
  check('设置页不再自己拼补丁', !/saveUnsloth[\s\S]{0,400}Object\.assign/.test(js))
  check('设置页不再把旧设置铺进补丁', !/settings\.unsloth\)\s*\|\|\s*\{\}\)[\s\S]{0,200}Object\.assign/.test(js))

  const shield = fs.readFileSync(path.join(root, 'src/preload/shield.js'), 'utf8')
  check('shield preload 转发 pt-localmodel-request', shield.includes('pt-localmodel-request'))
  check('shield preload 回传 pt-localmodel-response', shield.includes('pt-localmodel-response'))
  // 本机模型只做一次请求一次响应，没有流式分流那条通道了
  check('shield preload 不再有 chunk 分流', !shield.includes('pt-localmodel-chunk'))

  // ---------------- 左侧分节导航 ----------------
  // 窗口从「屏蔽管理」改叫「设置」之后装了 8 节，靠左边这一列跳转。
  // 导航指向的 id 必须真的存在，否则点了没反应（静默失效，最难发现）。
  // 文案改成 data-i18n 挂 key 了，这里只验「元素存在且指向 app.title」
  check('manage.html 标题挂到了 app.title', /<title[^>]*data-i18n="app\.title"/.test(html))
  check('manage.html 有一级标题且挂到 app.title', /<h1[^>]*data-i18n="app\.title"/.test(html))
  check('manage.html 有左侧导航', html.includes('class="side"'))
  const navTargets = []
  for (const m of html.matchAll(/data-sec="([A-Za-z]+)"/g)) navTargets.push(m[1])
  check('导航至少 7 个分节', navTargets.length >= 7, navTargets)
  for (const t of navTargets) check('导航指向的 #' + t + ' 存在', html.includes('id="' + t + '"'))
  // 每一节都要能挂上导航（除了头部那种不是小节的东西）
  const sectionIds = []
  for (const m of html.matchAll(/<section id="([A-Za-z]+)"/g)) sectionIds.push(m[1])
  check('每一节都出现在导航里', sectionIds.every((id) => navTargets.indexOf(id) >= 0),
    sectionIds.filter((id) => navTargets.indexOf(id) < 0))
  check('manage.js 有 scrollIntoView 实现跳转', js.includes('scrollIntoView'))
  check('manage.js 有滚动高亮', js.includes("addEventListener('scroll'"))
} catch (e) {
  check('管理页与 preload 检查', false, String(e && e.message ? e.message : e))
}

function finish() {
  Module._load = origLoad
  try { fs.rmSync(userData, { recursive: true, force: true }) } catch (e) {}

  console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
  process.exit(failed ? 1 : 0)
}

// ---------------- document-start 脚本的容错与配置同步 ----------------
// 这一组盯的是两个真实踩过的坑：
//   1. 引擎在页面里抛错时，后面的插件和本地模型客户端不该一起被废掉（现在各自独立 try）
//   2. 本地模型开关烤在 CDP 脚本里，改开关必须重登记，否则重载回来的页面是旧状态
try {
  const injector = loaded['src/main/injector']
  const storeMod = loaded['src/main/store']

  const wc = new FakeWebContents()
  const cmds = []
  const evaluated = []
  wc.executeJavaScript = function (code) {
    evaluated.push(code)
    return Promise.resolve(true)
  }
  wc.debugger = {
    attached: false,
    attach() { this.attached = true },
    detach() { this.attached = false },
    on() {},
    isAttached() { return this.attached },
    sendCommand(method, params) {
      cmds.push({ method: method, identifier: params && params.identifier, source: params && params.source })
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return Promise.resolve({ identifier: 's1' })
      return Promise.resolve({})
    }
  }
  wc.isDevToolsOpened = () => false
  wc.removeListener = () => {}

  storeMod.updateSettings({ unsloth: { enabled: true, base: 'http://127.0.0.1:8888' } })

  injector.install(wc, { projectIds: [], userIds: [], revealAll: false, showPageFab: true })
    .then(() => {
      const src = (cmds.find((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument') || {}).source || ''
      check('bootstrap: 非空', src.length > 100, true)
      // 引擎和客户端都被包在括号里：(function shieldEngine(...) ...
      check('bootstrap: 引擎有独立的 try', src.indexOf('try{(function shieldEngine') >= 0, true)
      check('bootstrap: 本地模型客户端有独立的 try', src.indexOf('try{(function localModelClient') >= 0, true)
      check('bootstrap: 本地模型出错单独记录', src.indexOf('__ptLocalModelBootError') >= 0, true)
      check('bootstrap: 烤进了当前开关（enabled:true）', /"enabled":true/.test(src), true)

      const before = cmds.length
      const evalBefore = evaluated.length
      storeMod.updateSettings({ unsloth: { enabled: false } })
      return injector.refreshLocalModel(wc).then(() => {
        const added = cmds.slice(before)
        const rereg = added.filter((c) => c.method === 'Page.addScriptToEvaluateOnNewDocument')
        check('refreshLocalModel: 重新注册了一份脚本', rereg.length === 1, rereg.length)
        check('refreshLocalModel: 新脚本是关闭状态', /"enabled":false/.test(rereg[0].source), true)
        check('refreshLocalModel: 也注销了旧脚本', added.some((c) => c.method === 'Page.removeScriptToEvaluateOnNewDocument'), true)
        check('refreshLocalModel: 下发到了当前文档', evaluated.slice(evalBefore).some((c) => c.indexOf('__ptLocalModelApply') >= 0), true)

        return injector.refreshLocalModel(new FakeWebContents()).then((r) => {
          // 没有会话的窗口：返回 false，且不抛
          check('refreshLocalModel: 未安装窗口返回 falsy 不抛', !r, r)
          finish()
        })
      })
    })
    .catch((e) => {
      check('注入器异步流程', false, String(e && e.message ? e.message : e))
      finish()
    })
} catch (e) {
  check('注入器配置同步', false, String(e && e.message ? e.message : e))
  finish()
}
