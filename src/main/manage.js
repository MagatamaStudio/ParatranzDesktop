'use strict'

const fs = require('fs')
const path = require('path')
const { BrowserWindow, ipcMain, dialog } = require('electron')
const store = require('./store')
const windows = require('./windows')

const PRELOAD = path.join(__dirname, '..', 'preload', 'manage.js')
// 设置页里只留一句「使用说明」，细节都在 wiki。地址写死在这里，
// 不让渲染进程传 URL 进来 —— 少一个能 openExternal 任意地址的口子。
const WIKI_URL = 'https://github.com/MagatamaStudio/ParatranzDesktop/wiki'
let manageWin = null

function openManageWindow() {
  if (manageWin && !manageWin.isDestroyed()) {
    manageWin.show()
    manageWin.focus()
    return manageWin
  }
  manageWin = new BrowserWindow({
    width: 880,
    height: 680,
    minWidth: 560,
    minHeight: 420,
    title: '设置',
    backgroundColor: '#1b1b1b',
    autoHideMenuBar: true,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      sandbox: false,
      nodeIntegration: false
    }
  })
  manageWin.loadFile(path.join(__dirname, '..', 'ui', 'manage.html'))
  manageWin.on('closed', () => { manageWin = null })
  return manageWin
}

function sendAll(channel, payload) {
  if (manageWin && !manageWin.isDestroyed()) manageWin.webContents.send(channel, payload)
}

function registerManageIpc() {
  store.onChange((snap) => {
    windows.applyRules(snap)
    sendAll('manage:changed', snap)
  })

  ipcMain.handle('manage:get', () => store.snapshot())

  ipcMain.handle('manage:add-project', (e, entry) => store.addProject(entry))
  ipcMain.handle('manage:remove-project', (e, id) => store.removeProject(id))
  ipcMain.handle('manage:add-user', (e, entry) => store.addUser(entry))
  ipcMain.handle('manage:remove-user', (e, key) => store.removeUser(key))

  ipcMain.handle('manage:reveal-project', (e, id) => { store.revealProject(id); return store.snapshot() })
  ipcMain.handle('manage:reveal-user', (e, key) => { store.revealUser(key); return store.snapshot() })
  ipcMain.handle('manage:reveal-all', (e, on) => { store.setRevealAll(on); return store.snapshot() })
  ipcMain.handle('manage:settings', (e, patch) => { store.updateSettings(patch); return store.snapshot() })

  // 「屏蔽当前页面」和菜单里那条命令是同一条路径；对话框挂在设置窗口上，
  // 不然确认框弹在用户没在看的那个窗口上。menu 反向依赖 manage，这里延迟引入。
  ipcMain.handle('manage:current-target', () => require('./menu').currentPageTarget())
  ipcMain.handle('manage:block-current', (e) => {
    require('./menu').blockCurrentPage(BrowserWindow.fromWebContents(e.sender))
    return store.snapshot()
  })

  ipcMain.handle('manage:open-site', (e, opts) => {
    windows.createSiteWindow(opts || {})
    return { ok: true }
  })

  ipcMain.handle('app:open-wiki', () => {
    require('electron').shell.openExternal(WIKI_URL)
    return { ok: true }
  })

  ipcMain.handle('manage:account-add', (e, name) => {
    const id = 'acct-' + Date.now().toString(36)
    const res = store.upsertAccount({ id: id, name: name || id })
    return res.ok ? store.snapshot() : res
  })

  ipcMain.handle('manage:account-rename', (e, msg) => {
    store.upsertAccount({ id: msg.id, name: msg.name })
    return store.snapshot()
  })

  ipcMain.handle('manage:account-remove', (e, id) => {
    for (const win of windows.windowsFor(id)) win.close()
    store.removeAccount(id)
    return store.snapshot()
  })

  ipcMain.handle('plugins:list', () => require('./plugins').list())
  ipcMain.handle('plugins:toggle', (e, msg) => {
    const res = require('./plugins').toggle(msg.file, msg.enabled)
    require('./injector').refreshPluginsAll()
    return res
  })
  ipcMain.handle('plugins:open-folder', () => require('./plugins').openFolder())

  // ---------- 本机模型（https → http 改写）----------
  ipcMain.handle('unsloth:probe', (e, port) => require('./unsloth').probe(port))
  // 翻译范围规则预览：纯计算，不调模型、不发网络请求
  ipcMain.handle('unsloth:preview', (e, payload) => {
    const rules = require('../shared/rules')
    const p = payload || {}
    return rules.preview(p.text, p.rules, Array.isArray(p.terms) ? p.terms : [])
  })
  ipcMain.handle('unsloth:save', (e, patch) => {
    store.updateSettings({ unsloth: patch || {} })
    // 开关变了要重登记 document-start 脚本，否则之后新开/重载的页面拿到的还是旧快照；
    // 已经打开的页面靠 pushLocalModelConfig 当场生效
    require('./injector').refreshLocalModelAll().catch(() => {})
    return store.snapshot()
  })

  // ---- 共享给局域网 ----
  ipcMain.handle('lanshare:get', () => {
    const snap = store.snapshot()
    const cfg = snap.settings.lanShare || {}
    const share = require('./lanshare')
    return {
      settings: cfg,
      status: share.status(),
      command: share.firewallCommand(cfg.port)
    }
  })

  ipcMain.handle('lanshare:set', async (e, patch) => {
    store.updateSettings({ lanShare: patch || {} })
    const snap = store.snapshot()
    const cfg = snap.settings.lanShare
    const share = require('./lanshare')
    if (cfg.enabled) {
      await share.start({ port: cfg.port, targetPort: (snap.settings.unsloth || {}).port || 8888 })
    } else {
      share.stop()
    }
    return { settings: store.snapshot().settings.lanShare, status: share.status(), command: share.firewallCommand(cfg.port) }
  })

  ipcMain.handle('lanshare:firewall', (e, port) => require('./lanshare').ensureFirewall(port))
  ipcMain.handle('login:token', (e, msg) => require('./login').loginWithToken((msg && msg.account) || 'default', msg && msg.token))
  ipcMain.handle('login:whoami', (e, account) => require('./login').whoami(account || 'default'))
  ipcMain.handle('login:open-token-page', () => require('./login').openTokenPage())

  ipcMain.handle('manage:export', async () => {
    const snap = store.snapshot()
    const body = JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), blocklist: snap.blocklist }, null, 2)
    const res = await dialog.showSaveDialog({
      title: '导出屏蔽名单',
      defaultPath: 'paratranz-blocklist.json',
      filters: [{ name: 'JSON', extensions: ['json'] }]
    })
    if (res.canceled) return { ok: false, error: '已取消' }
    fs.writeFileSync(res.filePath, body, 'utf8')
    return { ok: true, path: res.filePath }
  })

  ipcMain.handle('manage:import', async () => {
    const res = await dialog.showOpenDialog({
      title: '导入屏蔽名单',
      filters: [{ name: 'JSON', extensions: ['json'] }],
      properties: ['openFile']
    })
    if (res.canceled || !res.filePaths[0]) return { ok: false, error: '已取消' }
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(res.filePaths[0], 'utf8'))
    } catch (e) {
      return { ok: false, error: '文件不是合法 JSON' }
    }
    const list = parsed.blocklist || parsed
    if (!list || (!Array.isArray(list.projects) && !Array.isArray(list.users))) {
      return { ok: false, error: '文件里没有 blocklist 结构' }
    }
    let added = 0
    for (const p of list.projects || []) if (store.addProject(p).ok) added++
    for (const u of list.users || []) if (store.addUser(u).ok) added++
    return { ok: true, added: added }
  })
}

module.exports = { openManageWindow, registerManageIpc }
