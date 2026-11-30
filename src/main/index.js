'use strict'

const { app, BrowserWindow } = require('electron')
const store = require('./store')
const windows = require('./windows')
const manage = require('./manage')
const menu = require('./menu')
const tray = require('./tray')
const notifications = require('./notifications')
const unsloth = require('./unsloth')
const lanshare = require('./lanshare')

const gotLock = app.requestSingleInstanceLock()

if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => tray.focusMain())

  app.whenReady().then(() => {
    app.setAppUserModelId('cn.paratranz.desktop')
    store.load()
    windows.applyRules(store.snapshot())
    windows.setContextMenuHandler(menu.pageContextMenu)
    windows.registerIpc()
    manage.registerManageIpc()
    unsloth.registerIpc()
    menu.installAppMenu()
    tray.installTray()
    const failedShortcuts = tray.installShortcuts()
    if (failedShortcuts.length) console.warn('全局快捷键被占用:', failedShortcuts.join(', '))
    notifications.start()

    if (process.argv.includes('--selftest')) {
      require('./selftest').run().then((report) => {
        windows.setQuitting(true)
        app.exit(report.pass ? 0 : 1)
      }).catch((e) => {
        console.error('selftest crashed', e)
        app.exit(2)
      })
      return
    }

    windows.createSiteWindow({})

    // 上次退出时共享是开着的，就接着开
    const lanCfg = store.snapshot().settings.lanShare || {}
    if (lanCfg.enabled) {
      lanshare.start({ port: lanCfg.port, targetPort: store.snapshot().settings.unsloth.port })
        .then((st) => {
          if (st && st.error) console.warn('[共享] ' + st.error)
          else if (st && st.running) console.log('[共享] ' + st.address)
        })
        .catch(() => {})
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) windows.createSiteWindow({})
    })
  })

  app.on('before-quit', () => {
    windows.setQuitting(true)
    lanshare.stop()
    tray.removeShortcuts()
    tray.destroyTray()
  })

  app.on('window-all-closed', () => {
    app.quit()
  })

  process.on('uncaughtException', (e) => {
    console.error('[未捕获异常]', e)
  })
}
