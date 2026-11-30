'use strict'

const { Menu, shell, dialog, clipboard } = require('electron')
const store = require('./store')
const windows = require('./windows')
const manage = require('./manage')
const pure = require('../shared/pure')

let revealMenuItem = null
let localModelMenuItem = null

function accountLabel(account) {
  if (!account || account === 'default') return '默认窗口'
  const a = (store.snapshot().accounts || []).find((x) => x.id === account)
  return a ? a.name : account
}

// 设置窗口要按这个结果决定按钮上写什么；它只读，不改任何东西。
// 传 win 就用那个窗口（顶栏菜单知道自己属于谁），否则取当前活动站点窗口。
function currentPageTarget(win) {
  const target = win && !win.isDestroyed() ? win : windows.activeSiteWindow()
  if (!target) return null
  const siteWc = windows.siteContentsOf(target)
  if (!siteWc) return null
  const hit = pure.targetOfUrl(siteWc.getURL())
  if (!hit) return null
  const entry = windows.registry.get(siteWc.id)
  return {
    kind: hit.kind,
    id: hit.id,
    title: target.getTitle(),
    url: siteWc.getURL(),
    account: entry ? entry.account : 'default'
  }
}

// hostWin：对话框挂在哪个窗口上。从设置窗口里点就挂过去，
// 否则弹在用户没在看的那个窗口上，像是点错了地方。
function blockCurrentPage(hostWin) {
  const site = windows.activeSiteWindow()
  const target = currentPageTarget(hostWin)
  if (!target) {
    dialog.showMessageBoxSync(hostWin || site || undefined, {
      type: 'info',
      message: site ? '站点窗口当前不在项目页或用户页上，没有可屏蔽的对象。' : '还没有打开的站点窗口。'
    })
    return null
  }
  const choice = dialog.showMessageBoxSync(hostWin || site, {
    type: 'question',
    buttons: ['屏蔽', '取消'],
    defaultId: 1,
    cancelId: 1,
    title: '加入屏蔽名单',
    message: (target.kind === 'project' ? '屏蔽项目 ' : '屏蔽用户 ') + target.id + '？',
    detail: target.title + '\n' + target.url
  })
  if (choice !== 0) return null
  const res = target.kind === 'project'
    ? store.addProject({ id: target.id, name: target.title, url: target.url })
    : store.addUser({ id: target.id, url: target.url })
  if (res && !res.ok) dialog.showMessageBoxSync(hostWin || site, { type: 'warning', message: res.error })
  return res
}

function toggleRevealAll() {
  const next = !(store.snapshot().reveal && store.snapshot().reveal.all)
  store.setRevealAll(next)
  if (revealMenuItem) revealMenuItem.checked = next
}

function localModelSettings() {
  const s = store.snapshot().settings
  return (s && s.unsloth) || { enabled: false }
}

// 开/关本机模型转发：改完立刻重登记 document-start 脚本并下发到已开页面，
// 不用去设置页翻一遍。返回值给菜单项同步勾选状态。
function toggleLocalModel() {
  const cur = localModelSettings()
  const next = !(cur.enabled === true)
  store.updateSettings({ unsloth: { enabled: next } })
  if (localModelMenuItem) localModelMenuItem.checked = next
  try {
    // 重登记 + 下发，两边都要，缺一个就会出现「这次生效、下次重载又变回旧开关」
    require('./injector').refreshLocalModelAll().catch(() => {})
  } catch (e) {
    console.error('[菜单] 下发本机模型配置失败', e)
  }
  return next
}

// ---------------------------------------------------------------------------
// 顶栏按钮弹出的菜单
//
// 这里刻意不走「应用菜单整体 popup」：那份菜单有 文件 / 屏蔽 / 视图 / 窗口 / 帮助
// 五层，弹出来是一串嵌套子菜单，而顶栏已经有后退 / 前进 / 刷新 / 主页四个按钮，
// 菜单里的「视图」「窗口」基本是重复的。这个菜单是给「点一下就要找到东西」用的，
// 所以做平，只按「改东西 / 去别处 / 开发者」三段分。
// ---------------------------------------------------------------------------
function toolbarTemplate(win) {
  const snap = store.snapshot()
  const u = localModelSettings()
  const items = []

  // 屏蔽相关的入口不放在这儿：设置窗口里已经有「从当前页面屏蔽」和「临时显示」，
  // 顶栏再放一遍就是同一件事出现两次。
  items.push({
    label: '本机模型',
    type: 'checkbox',
    checked: u.enabled === true,
    click: toggleLocalModel
  })

  // —— 去别处 ——
  items.push({ type: 'separator' })
  items.push({ label: '设置…', accelerator: 'CmdOrCtrl+Shift+B', click: () => manage.openManageWindow() })

  const accounts = snap.accounts || []
  if (accounts.length) {
    items.push({
      label: '打开账号窗口',
      submenu: [{ label: '默认窗口', click: () => windows.createSiteWindow({}) }].concat(
        accounts.map((a) => ({ label: a.name, click: () => windows.createSiteWindow({ account: a.id }) }))
      )
    })
  } else {
    items.push({ label: '新建窗口', accelerator: 'CmdOrCtrl+Shift+W', click: () => windows.createSiteWindow({}) })
  }

  // —— 第四段：开发者与出口 ——
  items.push({ type: 'separator' })
  items.push({
    label: '开发者工具',
    accelerator: 'CmdOrCtrl+Alt+I',
    click: () => {
      if (!win || win.isDestroyed()) return
      // 注入引擎占用了 CDP 会话，开 DevTools 前必须先让出，否则会打不开
      const siteWc = windows.siteContentsOf(win)
      if (!siteWc) return
      require('./injector').detachForDevTools(siteWc)
      siteWc.toggleDevTools()
    }
  })
  items.push({
    label: '在浏览器中打开',
    click: () => {
      const siteWc = windows.siteContentsOf(win)
      shell.openExternal(siteWc ? siteWc.getURL() : 'https://paratranz.cn/')
    }
  })

  items.push({ type: 'separator' })
  items.push({ label: '退出', accelerator: 'CmdOrCtrl+Q', click: () => require('electron').app.quit() })

  return items
}

// 顶栏右端按钮点下去就调这个
function popupForToolbar(win) {
  if (!win || win.isDestroyed()) return
  Menu.buildFromTemplate(toolbarTemplate(win)).popup({ window: win })
}

// 页面里的右键菜单：按普通浏览器那一套来。
//
// 这里刻意不放假东西 —— 屏蔽、本机模型这些都在设置窗口里，右键菜单只负责
// 浏览器本来该有的操作（导航、复制粘贴、链接、图片、检查）。
function pageContextMenu(win, params) {
  if (!win || win.isDestroyed()) return
  // 站点跑在 WebContentsView 里，窗口自己的 webContents 是顶栏
  const wc = windows.siteContentsOf(win)
  if (!wc) return
  const p = params || {}
  const items = []
  const sep = () => {
    if (items.length && items[items.length - 1].type !== 'separator') items.push({ type: 'separator' })
  }

  // —— 导航 ——
  // Electron 44 起 webContents.canGoBack / goBack 挪到了 navigationHistory，
  // 老写法在新版上根本不存在，所以两种都探一下。
  const hist = wc.navigationHistory
  const call = (a, b) => {
    if (hist && typeof hist[a] === 'function') return hist[a]()
    if (typeof wc[b] === 'function') return wc[b]()
    return false
  }
  items.push({
    label: '后退',
    enabled: !!call('canGoBack', 'canGoBack'),
    click: () => call('goBack', 'goBack')
  })
  items.push({
    label: '前进',
    enabled: !!call('canGoForward', 'canGoForward'),
    click: () => call('goForward', 'goForward')
  })
  items.push({ label: '重新加载', click: () => wc.reload() })

  // —— 链接 ——
  if (p.linkURL) {
    sep()
    items.push({ label: '在新窗口打开链接', click: () => windows.createSiteWindow({ url: p.linkURL }) })
    items.push({ label: '在浏览器中打开链接', click: () => shell.openExternal(p.linkURL) })
    items.push({ label: '复制链接地址', click: () => clipboard.writeText(p.linkURL) })
  }

  // —— 图片 ——
  if (p.mediaType === 'image' && p.srcURL) {
    sep()
    items.push({ label: '复制图片', click: () => wc.copyImageAt(p.x, p.y) })
    items.push({ label: '复制图片地址', click: () => clipboard.writeText(p.srcURL) })
    items.push({ label: '图片另存为…', click: () => wc.downloadURL(p.srcURL) })
  }

  // —— 编辑 ——
  const flags = p.editFlags || {}
  sep()
  if (p.isEditable) items.push({ label: '剪切', enabled: !!flags.canCut, role: 'cut' })
  items.push({ label: '复制', enabled: !!(flags.canCopy || p.selectionText), role: 'copy' })
  if (p.isEditable) items.push({ label: '粘贴', enabled: !!flags.canPaste, role: 'paste' })
  items.push({ label: '全选', enabled: flags.canSelectAll === undefined ? true : !!flags.canSelectAll, role: 'selectAll' })

  // —— 开发者 ——
  sep()
  items.push({
    label: '检查',
    click: () => {
      // 注入引擎占着 CDP 会话，开 DevTools 前必须先让出
      require('./injector').detachForDevTools(wc)
      wc.inspectElement(p.x || 0, p.y || 0)
    }
  })

  Menu.buildFromTemplate(items).popup({ window: win })
}

// ---------------------------------------------------------------------------
// 应用菜单（Alt 唤出，也供某些场景下的系统集成使用）
// 保持分栏，但把重复项收掉：视图里不再重复后退/刷新之外的导航，屏蔽栏与顶栏菜单同源。
// ---------------------------------------------------------------------------
function installAppMenu() {
  const template = [
    {
      label: '文件',
      submenu: [
        { label: '新建窗口（默认账号）', accelerator: 'CmdOrCtrl+Shift+W', click: () => windows.createSiteWindow({}) },
        { label: '设置…', accelerator: 'CmdOrCtrl+Shift+B', click: () => manage.openManageWindow() },
        { type: 'separator' },
        { label: '退出', accelerator: 'CmdOrCtrl+Q', click: () => { require('electron').app.quit() } }
      ]
    },
    {
      label: '屏蔽',
      submenu: [
        { label: '屏蔽当前项目 / 当前用户', accelerator: 'CmdOrCtrl+Shift+X', click: (item, win) => blockCurrentPage(win) },
        revealMenuItem = {
          label: '临时显示被屏蔽内容',
          type: 'checkbox',
          checked: !!store.snapshot().reveal.all,
          click: toggleRevealAll
        },
        { type: 'separator' },
        { label: '设置…', click: () => manage.openManageWindow() }
      ]
    },
    {
      label: '本机模型',
      submenu: [
        localModelMenuItem = {
          label: '允许连接本机模型服务',
          type: 'checkbox',
          checked: localModelSettings().enabled === true,
          click: toggleLocalModel
        },
        { label: '本机模型设置…', click: () => manage.openManageWindow() }
      ]
    },
    {
      label: '视图',
      submenu: [
        { label: '重新加载', accelerator: 'CmdOrCtrl+R', role: 'reload' },
        { label: '强制重新加载', role: 'forceReload' },
        {
          label: '开发者工具',
          accelerator: 'CmdOrCtrl+Alt+I',
          click: (item, win) => {
            const siteWc = win ? windows.siteContentsOf(win) : null
            if (!siteWc) return
            require('./injector').detachForDevTools(siteWc)
            siteWc.toggleDevTools()
          }
        },
        { type: 'separator' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { label: '实际大小', role: 'resetZoom' }
      ]
    },
    {
      label: '窗口',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '关闭', role: 'close' }
      ]
    },
    {
      label: '帮助',
      submenu: [
        { label: 'Paratranz 网站', click: () => shell.openExternal('https://paratranz.cn/') }
      ]
    }
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function syncMenuRevealState() {
  if (revealMenuItem) revealMenuItem.checked = !!(store.snapshot().reveal && store.snapshot().reveal.all)
  if (localModelMenuItem) localModelMenuItem.checked = localModelSettings().enabled === true
}

module.exports = {
  installAppMenu,
  popupForToolbar,
  pageContextMenu,
  syncMenuRevealState,
  toggleRevealAll,
  toggleLocalModel,
  currentPageTarget,
  blockCurrentPage
}
