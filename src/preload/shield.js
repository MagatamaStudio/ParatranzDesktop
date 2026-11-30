'use strict'

const { contextBridge, ipcRenderer } = require('electron')

// 引擎由主进程注入到主世界，这里只做一件事：把页面上「屏蔽 / 临时显示」按钮的点击
// 转成 IPC 请求。请求内容不可信（页面脚本也能 postMessage），所以真正的名单变更
// 一定还要过主进程的原生确认框。
window.addEventListener('message', (e) => {
  if (e.source !== window || !e.data) return

  // ---------- 本机模型：https://127.0.0.1:<port> 改走 http ----------
  // 网站的自定义模型只收 https 的 Base URL，而本机模型服务是纯 HTTP，
  // 浏览器在 TLS 握手就会失败。请求统一走这条 IPC 隧道，由主进程用 http 发出去；
  // 模型名和 API Key 都由网站自己填、自己发，我们不碰。
  if (e.data.channel === 'pt-localmodel-request') {
    ipcRenderer.send('unsloth:request', {
      id: e.data.id,
      method: e.data.method,
      host: e.data.host,
      port: e.data.port,
      path: e.data.path,
      headers: e.data.headers,
      body: e.data.body
    })
    return
  }

  // 页面把当前项目的术语表推上来（页面有 cookie，主进程拿不到）
  if (e.data.channel === 'pt-localmodel-terms') {
    ipcRenderer.send('unsloth:terms', { projectId: e.data.projectId, terms: e.data.terms })
    return
  }

  if (e.data.channel !== 'pt-shield-intent') return
  ipcRenderer.send('shield:intent', {
    type: e.data.type,
    payload: e.data.payload,
    href: location.href
  })
})

// ---------- 本机模型：主进程 → 页面 ----------
ipcRenderer.on('unsloth:res', (e, msg) => {
  if (!msg || !msg.id) return
  window.postMessage({
    channel: 'pt-localmodel-response',
    id: msg.id,
    status: msg.status,
    statusText: msg.statusText,
    headers: msg.headers,
    text: msg.text,
    error: msg.error
  }, '*')
})

contextBridge.exposeInMainWorld('ptShieldPage', { version: 1 })
// ---------- 窗口顶部工具条 ----------
// 顶栏已经挪到窗口自己的 webContents 上了（src/ui/toolbar.html），
// 页面这边不再注入任何东西 —— 之前那条做法是给 body 加 padding-top 把内容
// 整体下移，100vh 仍然等于整个窗口高度，页面底部会被顶出可视区。
// 工具条要的导航状态由主进程直接推给顶栏，不经过页面。
