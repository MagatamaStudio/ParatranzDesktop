'use strict'

// 把页面里发往「本机带端口的地址」的请求转成 http 发出去。
//
// 主职责只有这一条：换传输通道。模型名、API Key、Base URL 都由网站自己的
// 「自定义模型」设置负责，这里不碰、不改响应、不动鉴权头。
//
// 唯一的例外是「复读修正」（compat，默认关）：Hy-MT3 这类专用翻译模型拿到站点
// 那段一千多字的 system 会照抄原文，需要在请求体里压短 system 并抬 repetition_penalty。
// 逻辑在 src/shared/unsloth.js 的 applyCompat，那里有实测数据。
//
// 页面 → postMessage → preload → IPC → 这里 node:http → 本机模型服务 → 原路返回。

const http = require('node:http')
const { ipcMain } = require('electron')
const shared = require('../shared/unsloth')
const store = require('./store')

const REQ = 'unsloth:request'
const RES = 'unsloth:res'

function settings() {
  let raw = null
  try {
    const snap = store.snapshot()
    raw = snap && snap.settings ? snap.settings.unsloth : null
  } catch (e) {
    raw = null
  }
  return shared.normalizeConfig(raw || {})
}

// 只有 chat/completions 值得修；别的端点（embeddings、models）原样转发
function isChatPath(path) {
  return /\/chat\/completions(\?|$)/i.test(String(path || ''))
}

function reply(sender, channel, payload) {
  try {
    if (sender && !sender.isDestroyed()) sender.send(channel, payload)
  } catch (e) {}
}

function forward(sender, msg) {
  const id = msg && msg.id
  const port = Number(msg && msg.port)
  const path = String((msg && msg.path) || '')

  if (!path) return reply(sender, RES, { id: id, error: '缺少请求路径' })
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    return reply(sender, RES, { id: id, error: '端口不合法：' + msg.port })
  }

  const headers = Object.assign({}, msg.headers || {})
  headers.host = '127.0.0.1:' + port
  headers['accept-encoding'] = 'identity'

  let body = msg.body
  if (body != null && typeof body !== 'string') body = String(body)

  // 复读修正：只改 system 和 repetition_penalty，改完要重算 content-length
  if (body && isChatPath(path)) {
    const fixed = shared.applyCompat(body, settings())
    if (fixed && fixed.body && fixed.body !== body) {
      body = fixed.body
      if (fixed.note) console.log('[本机模型] 复读修正：' + fixed.note)
      delete headers['content-length']
      headers['content-length'] = Buffer.byteLength(body)
    }
  }

  let finished = false
  let acc = ''
  const done = (payload) => {
    if (finished) return
    finished = true
    reply(sender, RES, Object.assign({ id: id }, payload))
  }

  let req
  try {
    req = http.request({
      hostname: '127.0.0.1',
      port: port,
      path: path,
      method: String(msg.method || 'GET').toUpperCase(),
      headers: headers
    }, (res) => {
      res.setEncoding('utf8')
      res.on('data', (chunk) => { if (!finished) acc += chunk })
      res.on('end', () => {
        done({
          status: res.statusCode,
          statusText: res.statusMessage || '',
          headers: Object.keys(res.headers)
            .map((k) => k + ': ' + (Array.isArray(res.headers[k]) ? res.headers[k].join(', ') : res.headers[k]))
            .join('\r\n'),
          text: acc
        })
      })
      res.on('error', (e) => done({ error: '读取响应失败：' + e.message }))
    })
  } catch (e) {
    return reply(sender, RES, { id: id, error: '请求构造失败：' + e.message })
  }

  req.on('error', (e) => done({
    error: '连接 127.0.0.1:' + port + ' 失败（' + (e.code || e.message) + '）。本机模型服务开着吗？端口填对了吗？'
  }))
  req.setTimeout(0)

  if (body) req.write(body)
  req.end()
}

function registerIpc() {
  ipcMain.on(REQ, (event, msg) => {
    const sender = event.sender
    if (!sender || sender.isDestroyed()) return
    forward(sender, msg)
  })
}

// 探一次本机服务，给设置页用。port 不传就挨个试常见的几个。
function probe(portArg) {
  const ports = Number(portArg) > 0
    ? [Number(portArg)]
    : [8888, 11434, 8000, 1234]

  const tryOne = (port) => new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port: port,
      path: '/v1/models',
      method: 'GET',
      headers: { 'accept-encoding': 'identity' }
    }, (res) => {
      res.setEncoding('utf8')
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => {
        if (res.statusCode === 200) {
          let ids = []
          try {
            const j = JSON.parse(text)
            ids = (j && Array.isArray(j.data) ? j.data : []).filter((m) => m && m.id).map((m) => m.id)
          } catch (e) {}
          resolve({ ok: true, port: port, status: 200, models: ids })
        } else if (res.statusCode === 401 || res.statusCode === 403) {
          // 连上了但要鉴权：服务是活的，Key 由网站自定义模型那栏负责
          resolve({ ok: true, port: port, status: res.statusCode, models: [], note: '要求 API Key（在网站的自定义模型里填）' })
        } else {
          resolve({ ok: false, port: port, status: res.statusCode, error: '返回 ' + res.statusCode })
        }
      })
    })
    req.on('error', (e) => resolve({ ok: false, port: port, error: '连不上（' + (e.code || e.message) + '）' }))
    req.setTimeout(2500, () => {
      try { req.destroy() } catch (e) {}
      resolve({ ok: false, port: port, error: '连接超时' })
    })
    req.end()
  })

  return (async () => {
    const results = []
    for (const p of ports) {
      const r = await tryOne(p)
      if (r.ok) return Object.assign(r, { tried: results })
      results.push({ port: p, error: r.error })
    }
    return { ok: false, error: '试过 ' + ports.join(' / ') + ' 都没连上', tried: results }
  })()
}

module.exports = { registerIpc, settings, probe, REQ, RES }
