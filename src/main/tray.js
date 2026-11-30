'use strict'

const fs = require('fs')
const path = require('path')
const { Tray, Menu, nativeImage, globalShortcut, BrowserWindow } = require('electron')
const store = require('./store')
const windows = require('./windows')
const manage = require('./manage')
const menu = require('./menu')
const i18n = require('../shared/i18n')

// 界面语言由 index.js 在启动时设好；这里只负责取词。
const t = (key, params) => i18n.t(key, params)

let tray = null

function iconCandidates() {
  return [
    path.join(__dirname, '..', '..', 'build', 'icon.ico'),
    path.join(process.resourcesPath || '', 'build', 'icon.ico')
  ]
}

function trayIcon() {
  // 优先用 ico 文件：程序化位图在部分 Windows 上会被画成空白，托盘看起来就是"没有图标"
  for (const file of iconCandidates()) {
    if (file && fs.existsSync(file)) {
      const img = nativeImage.createFromPath(file)
      if (!img.isEmpty()) {
        const sized = img.resize({ width: 16, height: 16 })
        if (!sized.isEmpty()) return sized
        return img
      }
    }
  }
  console.warn('[托盘] 找不到 ico，退回位图绘制')
  return bitmapIcon()
}

// 找不到 ico 时的兜底：画一个 16px 的双气泡，形状跟 build/icon.ico 一致
// （只是缩到 16px 后细节全塌成两块）。仍然是灰阶、红蓝通道同值 ——
// BGRA / RGBA 的字节序在不同机器上不一致，带色会画歪。
function bitmapIcon() {
  const size = 16
  const buf = Buffer.alloc(size * size * 4)
  // 左气泡（暗一点，原文）占 x2..8 / y3..8；右气泡（最亮，译文）压在上层 x7..13 / y8..12
  const inBox = (x, y, x0, y0, x1, y1) => x >= x0 && x <= x1 && y >= y0 && y <= y1
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let v = 0
      if (inBox(x, y, 2, 3, 8, 8)) v = 200
      if (inBox(x, y, 7, 8, 13, 12)) v = 255
      if (x === 2 && y === 9) v = 200
      if (x === 9 && y === 13) v = 255
      const i = (y * size + x) * 4
      buf[i] = v
      buf[i + 1] = v
      buf[i + 2] = v
      buf[i + 3] = v ? 255 : 0
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size })
}

// 窗口藏在托盘后面时，Windows 的前台锁可能让 focus() 落空，
// 于是用户以为"再点一次没反应"。这里先恢复可见，再走一次最小化-还原把前台抢回来。
function raise(win) {
  try {
    if (win.isMinimized()) win.restore()
    if (!win.isVisible()) win.show()
    if (typeof win.moveTop === 'function') win.moveTop()
    win.focus()
    if (!win.isFocused()) {
      win.minimize()
      win.restore()
      win.focus()
    }
  } catch (e) {
    console.error('[托盘] 唤回窗口失败', e)
  }
}

// 任务栏角标：一个红点，套在白边上，深色浅色任务栏都能看见
function badgeIcon() {
  const size = 16
  const buf = Buffer.alloc(size * size * 4)
  const c = (size - 1) / 2
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4
      const d = Math.hypot(x - c, y - c)
      if (d <= 5.4) {
        buf[i] = 216; buf[i + 1] = 56; buf[i + 2] = 48; buf[i + 3] = 255
      } else if (d <= 7.0) {
        buf[i] = 245; buf[i + 1] = 245; buf[i + 2] = 245; buf[i + 3] = 255
      } else {
        buf[i + 3] = 0
      }
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size })
}

function focusMain() {
  const list = windows.liveSiteWindows()
  const visible = list.filter((win) => win.isVisible() && !win.isMinimized())
  if (!list.length) {
    windows.createSiteWindow({})
    return
  }
  raise(visible.length ? visible[0] : list[0])
}

function buildMenu() {
  const snap = store.snapshot()
  const u = (snap.settings && snap.settings.unsloth) || { enabled: false }
  const template = [
    { label: t('tray.show'), click: focusMain },
    { label: '设置…', click: () => manage.openManageWindow() },
    {
      label: t('tray.reveal'),
      type: 'checkbox',
      checked: !!(snap.reveal && snap.reveal.all),
      click: () => menu.toggleRevealAll()
    },
    {
      label: t('tray.localModel'),
      type: 'checkbox',
      checked: u.enabled === true,
      click: () => menu.toggleLocalModel()
    },
    { type: 'separator' }
  ]
  for (const a of snap.accounts) {
    template.push({ label: '打开账号「' + a.name + '」', click: () => windows.createSiteWindow({ account: a.id }) })
  }
  if (snap.accounts.length) template.push({ type: 'separator' })
  template.push({ label: t('tray.quit'), click: () => require('electron').app.quit() })
  return Menu.buildFromTemplate(template)
}

function refresh() {
  if (tray) tray.setContextMenu(buildMenu())
  menu.syncMenuRevealState()
}

function iconInfo() {
  const img = trayIcon()
  const used = iconCandidates().find((f) => f && fs.existsSync(f))
  return { fromFile: used || null, empty: img.isEmpty(), width: img.getSize().width, height: img.getSize().height }
}

function installTray() {
  tray = new Tray(trayIcon())
  tray.setToolTip('Paratranz Desktop')
  tray.setContextMenu(buildMenu())
  tray.on('click', focusMain)
  tray.on('double-click', focusMain)
  store.onChange(refresh)
  return tray
}

function installShortcuts() {
  const map = {
    'CommandOrControl+Alt+P': focusMain,
    'CommandOrControl+Alt+B': () => manage.openManageWindow(),
    'CommandOrControl+Alt+R': () => menu.toggleRevealAll()
  }
  const failed = []
  for (const key of Object.keys(map)) {
    if (!globalShortcut.isRegistered(key)) globalShortcut.register(key, map[key])
    if (!globalShortcut.isRegistered(key)) failed.push(key)
  }
  return failed
}

function removeShortcuts() {
  globalShortcut.unregisterAll()
}

// 第一次关窗隐藏时告诉他东西去哪了，别让他以为程序死了
function hintHidden() {
  if (!tray) return
  const s = store.snapshot().settings
  if (s.trayHintShown) return
  store.updateSettings({ trayHintShown: true })
  try {
    tray.displayBalloon({
      title: t('tray.minimizedTitle'),
      content: '窗口收进了右下角托盘（可能被折叠进溢出区，点那个小箭头能看到）。再次运行本程序也会把窗口唤回来。想让它关窗就真退出，在「设置」里取消勾选「关闭主窗口时留在托盘」。',
      iconType: 'info',
      duration: 8000
    })
  } catch (e) {
    console.error('[托盘] 提示气泡失败', e)
  }
}

function destroyTray() {
  if (tray) {
    tray.destroy()
    tray = null
  }
}

module.exports = { installTray, iconInfo, installShortcuts, removeShortcuts, destroyTray, focusMain, hintHidden, badgeIcon }
