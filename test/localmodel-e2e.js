'use strict'

// 本机模型转发的端到端测试：起一个真的 HTTP 服务冒充本机模型服务，
// 走「页面 → preload → IPC → 主进程 node:http」整条链路。
//
// 盯三件事：
//   1. 填 http:// 能通（混合内容那条路）
//   2. 填 https:// 也能通（TLS 那条路）—— 两者在页面里都改成走 IPC
//   3. 网站填的 Key 原样到达服务端，请求体一字未动

const http = require('node:http')
const clientLoader = require('../src/inject/localmodel-loader')
const shared = require('../src/shared/unsloth')

let failed = 0
let passed = 0

function check(name, cond, extra) {
  if (cond) passed++
  else {
    failed++
    console.log('FAIL  ' + name + (extra === undefined ? '' : '  ' + JSON.stringify(extra)))
  }
}

const seen = []
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    seen.push({ url: req.url, method: req.method, headers: req.headers, body: body })
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'unsloth/Hy-MT2-7B-GGUF' }, { id: 'Tencent-Hunyuan/Hy-MT3-7B-GGUF' }] }))
      return
    }
    if (req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
})

// 复刻主进程的转发逻辑（src/main/unsloth.js 的 forward）
function bridge(msg, emit) {
  const port = Number(msg.port)
  const headers = Object.assign({}, msg.headers || {})
  headers.host = '127.0.0.1:' + port
  const req = http.request({
    hostname: '127.0.0.1', port: port, path: msg.path,
    method: msg.method || 'GET', headers: headers
  }, (res) => {
    res.setEncoding('utf8')
    let acc = ''
    const hdr = Object.keys(res.headers).map((k) => k + ': ' + res.headers[k]).join('\r\n')
    res.on('data', (c) => { acc += c })
    res.on('end', () => emit({
      channel: 'pt-localmodel-response', id: msg.id,
      status: res.statusCode, statusText: res.statusMessage, headers: hdr, text: acc
    }))
  })
  req.on('error', (e) => emit({ channel: 'pt-localmodel-response', id: msg.id, error: e.message }))
  if (msg.body) req.write(msg.body)
  req.end()
}

function bootPage(bridgeFn) {
  const listeners = {}
  const posted = []
  const w = {
    location: { href: 'https://paratranz.cn/projects/1', origin: 'https://paratranz.cn' },
    URL: URL,
    Promise: Promise,
    Event: class { constructor(t) { this.type = t } },
    addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f) },
    removeEventListener() {},
    postMessage: (msg) => {
      posted.push(msg)
      bridgeFn(msg, (out) => {
        setTimeout(() => {
          for (const f of listeners.message || []) f({ source: w, data: out })
        }, 0)
      })
    },
    fetch: function () { return Promise.resolve({ status: 500, text: () => Promise.resolve('原生') }) },
    Response: class R {
      constructor(b, i) {
        this.body = b
        this.status = (i && i.status) || 200
        this.statusText = (i && i.statusText) || ''
        this.headers = (i && i.headers) || {}
      }
      text() { return Promise.resolve(this.body) }
      json() { return Promise.resolve(JSON.parse(this.body)) }
    },
    XMLHttpRequest: function X() { this.readyState = 0 },
    console: { log() {} }
  }
  w.XMLHttpRequest.prototype = { open() {}, send() {}, setRequestHeader() {}, dispatchEvent() {}, getAllResponseHeaders() { return '' } }
  w.window = w; w.self = w; w.top = w; w.globalThis = w

  clientLoader.loadClient()({
    win: w,
    config: { enabled: true },
    handleName: '__ptLocalModelApply'
  })
  return { w, posted }
}

async function main() {
  const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
  const page = bootPage(bridge)

  const BODY = JSON.stringify({
    model: 'unsloth/Hy-MT2-7B-GGUF',
    stream: true,
    temperature: 1.3,
    messages: [
      { role: 'system', content: '你是游戏本地化译者。将 英语(en) 翻译成 简体中文(zh-CN)，保留 {name}。' },
      { role: 'user', content: 'Welcome back, {name}!' }
    ]
  })

  // ---- 1) 网站填 http:// ----
  const r1 = await page.w.fetch('http://127.0.0.1:' + port + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-unsloth-test' },
    body: BODY
  })
  check('填 http:// 能通', r1.status === 200, r1.status)
  const t1 = await r1.text()
  check('拿回响应内容', /你好/.test(t1), t1.slice(0, 60))

  const hit1 = seen.filter((s) => s.url === '/v1/chat/completions').pop()
  check('上游收到请求', Boolean(hit1))
  if (hit1) {
    check('请求体一字未改', hit1.body === BODY, hit1.body.slice(0, 80))
    check('网站填的 Key 原样到达（上一版会吃掉）',
      hit1.headers.authorization === 'Bearer sk-unsloth-test', hit1.headers.authorization)
    const j = JSON.parse(hit1.body)
    check('模型名用网站填的那个', j.model === 'unsloth/Hy-MT2-7B-GGUF', j.model)
    check('system prompt 原样', j.messages[0].content.indexOf('游戏本地化译者') >= 0)
    check('stream 原样', j.stream === true)
  }

  // ---- 2) 网站填 https:// 也要能通 ----
  const r2 = await page.w.fetch('https://127.0.0.1:' + port + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'm', stream: false, messages: [] })
  })
  check('填 https:// 也能通', r2.status === 200, r2.status)

  // ---- 3) /v1/models 原样转发（不再伪造列表）----
  const r3 = await page.w.fetch('http://127.0.0.1:' + port + '/v1/models')
  const j3 = await r3.json()
  check('/v1/models 拿到的是真实列表', (j3.data || []).some((m) => m.id === 'Tencent-Hunyuan/Hy-MT3-7B-GGUF'),
    (j3.data || []).map((m) => m.id))

  // ---- 4) 云端地址不碰 ----
  const before = seen.length
  const r4 = await page.w.fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
  })
  check('云端地址没被截走（拿到的是原生假响应）', r4.status === 500, r4.status)
  check('上游没收到云端那条', seen.length === before)

  // ---- 5) XHR 路径 ----
  const xhr = new page.w.XMLHttpRequest()
  const done = new Promise((resolve) => {
    xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText })
    xhr.onerror = () => resolve({ status: 0, text: '' })
  })
  xhr.open('POST', 'http://127.0.0.1:' + port + '/v1/chat/completions')
  xhr.setRequestHeader('Content-Type', 'application/json')
  xhr.send(JSON.stringify({ model: 'm2', stream: false, messages: [{ role: 'user', content: 'x' }] }))
  const xr = await done
  check('XHR 也能通', xr.status === 200, xr.status)
  check('XHR 拿回内容', /你好/.test(xr.text))

  server.close()
  console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error('测试崩溃', e)
  try { server.close() } catch (err) {}
  process.exit(2)
})
