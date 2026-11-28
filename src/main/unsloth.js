'use strict'

// 本地模型（Unsloth Studio）改道的主进程侧：持有 API Key、真正发请求、按账号区分。
//
// 为什么绕这一圈：渲染进程在 https 页面上，直连 http://127.0.0.1 会被 CORS 与
// 私有网络访问拦掉；而 API Key 只该留在主进程，页面里任何脚本都读不到。
//
// 页面 → postMessage → preload → IPC → 这里 node:http → Unsloth → 原路返回。

const http = require('node:http')
const https = require('node:https')
const { ipcMain, webContents } = require('electron')
const shared = require('../shared/unsloth')
const store = require('./store')

const REQ = 'unsloth:request'
const RES = 'unsloth:res'
const CHUNK = 'unsloth:chunk'

// 同一个页面里同时进行的请求；id 由页面生成，这里只按 sender 编号隔离
let seq = 0

function settings() {
  // 单测环境里 store 可能还没 load（doc 为 null），退默认值就好，不要连累注入流程
  let raw = null
  try {
    const snap = store.snapshot()
    raw = snap && snap.settings ? snap.settings.unsloth : null
  } catch (e) {
    raw = null
  }
  return shared.normalizeConfig(raw || {})
}

function reply(sender, channel, payload) {
  try {
    if (sender && !sender.isDestroyed()) sender.send(channel, payload)
  } catch (e) {}
}

// 把一次上游请求发出去，边收边把整段累计文本推回页面
function forward(sender, msg) {
  const cfg = settings()
  const id = msg && msg.id
  const path = String((msg && msg.path) || '')
  if (!path) {
    reply(sender, RES, { id: id, error: '缺少请求路径' })
    return
  }

  let base
  try {
    base = new URL(cfg.base)
  } catch (e) {
    reply(sender, RES, { id: id, error: '本地模型地址不是合法 URL：' + cfg.base })
    return
  }

  const transport = base.protocol === 'https:' ? https : http
  const headers = Object.assign({}, msg.headers || {})
  // 鉴权在代理这一侧补齐，页面传来的 Key 已经在页面里被丢掉了
  if (cfg.apiKey) {
    headers.authorization = 'Bearer ' + cfg.apiKey
    delete headers.Authorization
  }
  headers.host = base.host
  headers['accept-encoding'] = 'identity'

  let body = msg.body
  if (body != null && typeof body !== 'string') body = String(body)

  let finished = false
  let acc = ''

  const done = (payload) => {
    if (finished) return
    finished = true
    reply(sender, RES, Object.assign({ id: id }, payload))
  }

  let req
  try {
    req = transport.request({
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port || (base.protocol === 'https:' ? 443 : 80),
      path: base.pathname.replace(/\/+$/, '') + path,
      method: String(msg.method || 'GET').toUpperCase(),
      headers: headers
    }, (res) => {
      res.setEncoding('utf8')
      const headerText = Object.keys(res.headers)
        .map((k) => k + ': ' + (Array.isArray(res.headers[k]) ? res.headers[k].join(', ') : res.headers[k]))
        .join('\r\n')

      res.on('data', (chunk) => {
        if (finished) return
        acc += chunk
        reply(sender, CHUNK, { id: id, text: acc })
      })

      res.on('end', () => {
        done({
          status: res.statusCode,
          statusText: res.statusMessage || '',
          headers: headerText,
          text: acc
        })
      })

      res.on('error', (e) => done({ error: '读取响应失败：' + e.message }))
    })
  } catch (e) {
    reply(sender, RES, { id: id, error: '请求构造失败：' + e.message })
    return
  }

  req.on('error', (e) => done({ error: '连接本地模型失败（' + cfg.base + '）：' + (e.code || e.message) }))
  req.setTimeout(0)

  if (body) req.write(body)
  req.end()
}

// 页面里同一份请求可能来自多个窗口，按 sender.id 记一下，窗口销毁时不再回包
function registerIpc() {
  ipcMain.on(REQ, (event, msg) => {
    const sender = event.sender
    if (!sender || sender.isDestroyed()) return
    seq++
    forward(sender, msg)
  })
}

// 给页面下发当前配置（启用状态、模型名等），页面据此决定要不要接管
function pushConfig(wc, cfg) {
  if (!wc || wc.isDestroyed()) return
  const payload = {
    enabled: cfg.enabled,
    base: cfg.base,
    forceModel: cfg.forceModel,
    rewriteModel: cfg.rewriteModel,
    hosts: cfg.hosts
  }
  wc.executeJavaScript(
    'window.__ptUnslothApply && window.__ptUnslothApply(' + JSON.stringify(payload) + ')'
  ).catch(() => {})
}

function pushConfigAll(cfg) {
  const config = cfg || settings()
  for (const wc of webContents.getAllWebContents()) {
    if (!wc.isDestroyed()) pushConfig(wc, config)
  }
}

// 探一次本机服务，给设置页用
function probe() {
  const cfg = settings()
  return new Promise((resolve) => {
    let base
    try {
      base = new URL(cfg.base)
    } catch (e) {
      resolve({ ok: false, error: '地址不是合法 URL' })
      return
    }
    const transport = base.protocol === 'https:' ? https : http
    const headers = { 'accept-encoding': 'identity' }
    if (cfg.apiKey) headers.authorization = 'Bearer ' + cfg.apiKey

    const req = transport.request({
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port || (base.protocol === 'https:' ? 443 : 80),
      path: base.pathname.replace(/\/+$/, '') + '/v1/models',
      method: 'GET',
      headers: headers
    }, (res) => {
      res.setEncoding('utf8')
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => {
        if (res.statusCode === 200) {
          let model = ''
          try {
            model = shared.pickModel(JSON.parse(text))
          } catch (e) {}
          resolve({ ok: true, status: res.statusCode, model: model })
        } else if (res.statusCode === 401 || res.statusCode === 403) {
          resolve({ ok: false, status: res.statusCode, error: 'API Key 无效或权限不足' })
        } else {
          resolve({ ok: false, status: res.statusCode, error: '服务返回 ' + res.statusCode })
        }
      })
    })
    req.on('error', (e) => resolve({ ok: false, error: '连不上（' + (e.code || e.message) + '）' }))
    req.setTimeout(4000, () => {
      try { req.destroy() } catch (e) {}
      resolve({ ok: false, error: '连接超时' })
    })
    req.end()
  })
}

module.exports = { registerIpc, settings, probe, pushConfig, pushConfigAll, REQ, RES, CHUNK }
