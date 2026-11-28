'use strict'

const { Menu, shell, dialog } = require('electron')
const store = require('./store')
const windows = require('./windows')
const manage = require('./manage')
const pure = require('../shared/pure')

let revealMenuItem = null
let unslothMenuItem = null

function accountLabel(account) {
  if (!account || account === 'default') return '默认窗口'
  const a = (store.snapshot().accounts || []).find((x) => x.id === account)
  return a ? a.name : account
}

// 屏蔽管理窗口要按这个结果决定按钮上写什么；它只读，不改任何东西。
// 传 win 就用那个窗口（顶栏菜单知道自己属于谁），否则取当前活动站点窗口。
function currentPageTarget(win) {
  const target = win && !win.isDestroyed() ? win : windows.activeSiteWindow()
  if (!target) return null
  const hit = pure.targetOfUrl(target.webContents.getURL())
  if (!hit) return null
  const entry = windows.registry.get(target.webContents.id)
  return {
    kind: hit.kind,
    id: hit.id,
    title: target.getTitle(),
    url: target.webContents.getURL(),
    account: entry ? entry.account : 'default'
  }
}

// hostWin：对话框挂在哪个窗口上。从屏蔽管理里点就挂过去，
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

function unslothSettings() {
  const s = store.snapshot().settings
  return (s && s.unsloth) || { enabled: false, base: '', forceModel: '' }
}

// 顶栏那个按钮弹的菜单开/关本地模型改道：改完立刻下发到所有已开的页面，
// 不用去设置页翻一遍。返回值给菜单项同步勾选状态。
function toggleUnsloth() {
  const cur = unslothSettings()
  const next = !(cur.enabled === true)
  store.updateSettings({ unsloth: { enabled: next } })
  if (unslothMenuItem) unslothMenuItem.checked = next
  try {
    // 重登记 document-start 脚本 + 下发到已开页面，两边都要，缺一个就会出现
    // 「这次生效、下次重载又变回旧开关」
    require('./injector').refreshUnslothAll().catch(() => {})
  } catch (e) {
    console.error('[菜单] 下发本地模型配置失败', e)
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
  const u = unslothSettings()
  const target = currentPageTarget(win)
  const items = []

  // —— 第一段：当前页面能做的事 ——
  if (target) {
    items.push({
      label: target.kind === 'project' ? '屏蔽本项目（' + target.id + '）' : '屏蔽此用户（' + target.id + '）',
      click: () => blockCurrentPage(win)
    })
  } else {
    items.push({ label: '当前页面没有可屏蔽的对象', enabled: false })
  }

  items.push({
    label: '临时显示被屏蔽内容',
    type: 'checkbox',
    checked: !!(snap.reveal && snap.reveal.all),
    click: toggleRevealAll
  })

  // —— 第二段：本地模型 ——
  items.push({ type: 'separator' })
  items.push({
    label: '本地模型改道',
    type: 'checkbox',
    checked: u.enabled === true,
    click: toggleUnsloth
  })
  items.push({
    label: '本地模型设置…' + (u.enabled ? '' : '（未启用）'),
    click: () => manage.openManageWindow()
  })

  // —— 第三段：去别处 ——
  items.push({ type: 'separator' })
  items.push({ label: '屏蔽管理…', accelerator: 'CmdOrCtrl+Shift+B', click: () => manage.openManageWindow() })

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
      require('./injector').detachForDevTools(win.webContents)
      win.webContents.toggleDevTools()
    }
  })
  items.push({
    label: '在浏览器中打开',
    click: () => shell.openExternal(win && !win.isDestroyed() ? win.webContents.getURL() : 'https://paratranz.cn/')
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

function pageContextMenu(win, params) {
  const items = []
  const link = params.linkURL || ''
  const info = pure.parseSiteUrl(link)
  if (info.projectId !== null) {
    items.push({ label: '屏蔽项目 ' + info.projectId, click: () => store.addProject({ id: info.projectId, url: link }) })
  }
  if (info.userId !== null) {
    items.push({ label: '屏蔽用户 ' + info.userId, click: () => store.addUser({ id: info.userId, url: link }) })
  }
  if (params.selectionText) {
    const name = params.selectionText.trim().slice(0, 60)
    if (name && /^[\w\-.]{2,60}$/.test(name)) {
      items.push({ label: '屏蔽用户名「' + name + '」', click: () => store.addUser({ username: name }) })
    }
  }
  if (items.length) {
    items.push({ type: 'separator' })
  }
  items.push(
    { label: '打开屏蔽管理', click: () => manage.openManageWindow() },
    { label: '临时显示被屏蔽内容', type: 'checkbox', checked: !!store.snapshot().reveal.all, click: toggleRevealAll },
    { type: 'separator' },
    { label: '在浏览器中打开', enabled: !!params.pageURL, click: () => shell.openExternal(params.pageURL) }
  )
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
        { label: '屏蔽管理…', accelerator: 'CmdOrCtrl+Shift+B', click: () => manage.openManageWindow() },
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
        { label: '屏蔽管理…', click: () => manage.openManageWindow() }
      ]
    },
    {
      label: '本地模型',
      submenu: [
        unslothMenuItem = {
          label: '启用本地模型改道',
          type: 'checkbox',
          checked: unslothSettings().enabled === true,
          click: toggleUnsloth
        },
        { label: '本地模型设置…', click: () => manage.openManageWindow() }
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
            if (win) {
              require('./injector').detachForDevTools(win.webContents)
              win.webContents.toggleDevTools()
            }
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
  if (unslothMenuItem) unslothMenuItem.checked = unslothSettings().enabled === true
}

module.exports = {
  installAppMenu,
  popupForToolbar,
  pageContextMenu,
  syncMenuRevealState,
  toggleRevealAll,
  toggleUnsloth,
  currentPageTarget,
  blockCurrentPage
}
