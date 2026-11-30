'use strict'

// 顶栏自己的 preload。它挂在窗口自身的 webContents 上，站点内容在下面的
// WebContentsView 里 —— 两者是两套 webContents，所以这里只暴露三个动作：
// 导航、弹菜单、接收导航可用状态。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('ptToolbar', {
  nav: (action) => ipcRenderer.send('nav:action', action),
  menu: () => ipcRenderer.send('app:menu'),
  onState: (fn) => {
    if (typeof fn !== 'function') return
    ipcRenderer.on('nav:state', (e, state) => {
      try { fn(state || {}) } catch (err) {}
    })
  }
})
