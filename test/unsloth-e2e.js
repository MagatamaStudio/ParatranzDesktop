'use strict'

// 本地模型改道的端到端测试：用真的 HTTP 服务假装 Unsloth，
// 走「页面 postMessage → preload → IPC → 主进程 node:http」整条链路。
const http = require('node:http')
const clientLoader = require('../src/inject/unsloth-loader')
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

// ---------------- 假的 Unsloth 服务 ----------------
const seen = { requests: [] }
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    seen.requests.push({ url: req.url, method: req.method, headers: req.headers, body: body })

    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        object: 'list',
        data: [
          { id: 'unsloth/Hy-MT2-7B-GGUF', loaded: false },
          { id: 'Tencent-Hunyuan/Hy-MT3-7B-GGUF', loaded: true }
        ]
      }))
      return
    }
    if (req.url === '/api/inference/loaded-models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'Tencent-Hunyuan/Hy-MT3-7B-GGUF', loaded: true }] }))
      return
    }
    if (req.url === '/v1/chat/completions') {
      // 流式：分三块吐出，验证逐块回传
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunks = [
        'data: {"choices":[{"delta":{"content":"欢迎"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"回来"}}]}\n\n',
        'data: [DONE]\n\n'
      ]
      let i = 0
      const tick = () => {
        if (i >= chunks.length) { res.end(); return }
        res.write(chunks[i++])
        setTimeout(tick, 5)
      }
      tick()
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
})

function listen() {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

// ---------------- 迷你 preload + 主进程转发 ----------------
// 复刻 src/main/unsloth.js 的转发逻辑，但用 node:http 直连假服务
function makeBridge(port, apiKey) {
  return {
    forward(msg, emit) {
      const headers = Object.assign({}, msg.headers || {})
      if (apiKey) headers.authorization = 'Bearer ' + apiKey
      headers.host = '127.0.0.1:' + port
      const req = http.request({
        hostname: '127.0.0.1', port: port, path: msg.path,
        method: msg.method || 'GET', headers: headers
      }, (res) => {
        res.setEncoding('utf8')
        let acc = ''
        const headerText = Object.keys(res.headers).map((k) => k + ': ' + res.headers[k]).join('\r\n')
        res.on('data', (c) => {
          acc += c
          emit({ channel: 'pt-unsloth-chunk', id: msg.id, text: acc })
        })
        res.on('end', () => {
          emit({
            channel: 'pt-unsloth-response', id: msg.id,
            status: res.statusCode, statusText: res.statusMessage,
            headers: headerText, text: acc
          })
        })
      })
      req.on('error', (e) => emit({ channel: 'pt-unsloth-response', id: msg.id, error: e.message }))
      if (msg.body) req.write(msg.body)
      req.end()
    }
  }
}

// ---------------- 假页面 ----------------
function bootPage(port, bridge, opts) {
  const listeners = {}
  const posted = []
  const chunks = []
  const w = {
    location: { href: 'https://paratranz.cn/projects/1', origin: 'https://paratranz.cn' },
    URL: URL,
    Promise: Promise,
    Event: class { constructor(t) { this.type = t } },
    addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f) },
    removeEventListener() {},
    postMessage: (msg) => {
      posted.push(msg)
      // preload 收到后转发给"主进程"，再把结果 message 回来
      bridge.forward(msg, (out) => {
        // 模拟异步回来
        setTimeout(() => {
          for (const fn of listeners.message || []) fn({ source: w, data: out })
        }, 0)
      })
    },
    fetch: function () { return Promise.resolve({ status: 500, text: () => Promise.resolve('{}') }) }
  }
  w.Response = class Response {
    constructor(body, init) {
      this.body = body
      this.status = (init && init.status) || 200
      this.statusText = (init && init.statusText) || ''
      this.headers = (init && init.headers) || {}
      this._text = body
    }
    text() { return Promise.resolve(this._text) }
    json() { return Promise.resolve(JSON.parse(this._text)) }
  }
  w.XMLHttpRequest = function FakeXHR() { this.readyState = 0; this.responseType = '' }
  w.XMLHttpRequest.prototype = {
    open() {}, send() {}, setRequestHeader() {}, dispatchEvent() {},
    getAllResponseHeaders() { return '' }, getResponseHeader() { return null }
  }
  const d = { readyState: 'complete', addEventListener() {} }

  const fn = clientLoader.loadClient()
  fn({
    win: w,
    doc: d,
    config: Object.assign({
      enabled: true,
      base: 'http://127.0.0.1:' + port,
      hosts: shared.DEFAULT_HOSTS,
      rewriteModel: true
    }, opts || {}),
    handleName: '__ptUnslothApply'
  })
  return { w, d, listeners, posted, chunks }
}

async function main() {
  const port = await listen()
  const bridge = makeBridge(port, 'sk-unsloth-test-key')
  const page = bootPage(port, bridge)

  // ---- 1) 模型列表拦截 ----
  const modelsRes = await page.w.fetch('https://api.deepseek.com/v1/models', { method: 'GET' })
  const modelsJson = await modelsRes.json()
  check('模型列表：返回 200', modelsRes.status === 200)
  check('模型列表：拿到了本地模型',
    modelsJson.data.some((m) => m.id === 'Tencent-Hunyuan/Hy-MT3-7B-GGUF'))

  // ---- 2) 聊天请求：改道 + 改写模型 + 保留 prompt ----
  const paratranzBody = JSON.stringify({
    model: 'deepseek-chat',
    stream: true,
    temperature: 1.3,
    messages: [
      { role: 'system', content: '你是游戏本地化译者。将 英语(en) 翻译成 简体中文(zh-CN)，保留 {name}。' },
      { role: 'user', content: 'Welcome back, {name}!' }
    ]
  })
  const chatRes = await page.w.fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-web-placeholder' },
    body: paratranzBody
  })
  check('聊天：返回 200', chatRes.status === 200)
  const chatText = await chatRes.text()
  check('聊天：拿到流式内容', /欢迎/.test(chatText), chatText.slice(0, 80))

  // ---- 3) 打到上游的请求长什么样 ----
  const hit = seen.requests.filter((r) => r.url === '/v1/chat/completions').pop()
  check('上游：路径正确', Boolean(hit))
  if (hit) {
    const sent = JSON.parse(hit.body)
    check('上游：model 被改写成本地模型',
      sent.model === 'Tencent-Hunyuan/Hy-MT3-7B-GGUF', sent.model)
    check('上游：system prompt 原样',
      sent.messages[0].content === '你是游戏本地化译者。将 英语(en) 翻译成 简体中文(zh-CN)，保留 {name}。')
    check('上游：stream 原样', sent.stream === true)
    check('上游：temperature 原样', sent.temperature === 1.3)
    check('上游：网页的占位 Key 被丢弃（换成了配置里的 Key）',
      hit.headers.authorization === 'Bearer sk-unsloth-test-key', hit.headers.authorization)
  }

  // ---- 4) 非目标请求必须原样放行 ----
  const before = seen.requests.length
  const plain = await page.w.fetch('https://paratranz.cn/api/projects/1', { method: 'GET' })
  check('放行：站点请求没被改道', seen.requests.length === before)
  check('放行：拿到的是原来的 500（假的原生 fetch）', plain.status === 500)

  // ---- 5) XHR 路径 ----
  const xhr = new page.w.XMLHttpRequest()
  const xhrDone = new Promise((resolve) => {
    xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText })
    xhr.onerror = () => resolve({ status: 0, text: '' })
  })
  xhr.open('POST', 'http://127.0.0.1:' + port + '/v1/chat/completions')
  xhr.setRequestHeader('Content-Type', 'application/json')
  xhr.send(JSON.stringify({
    model: 'gpt-4o',
    stream: false,
    messages: [{ role: 'user', content: 'hello' }]
  }))
  const xhrRes = await xhrDone
  check('XHR：status 200', xhrRes.status === 200, xhrRes.status)
  check('XHR：拿到内容', /欢迎/.test(xhrRes.text), xhrRes.text.slice(0, 60))

  // ---- 6) 诊断出口 ----
  const info = page.w.__ptUnslothInfo()
  check('诊断：fetch 已接管', info.patchedFetch === true)
  check('诊断：XHR 已接管', info.patchedXhr === true)
  check('诊断：统计到改道次数', info.stats.hijacked >= 2, info.stats)
  check('诊断：记录的模型正确', info.model === 'Tencent-Hunyuan/Hy-MT3-7B-GGUF', info.model)

  // ---- 7) 关掉之后不再接管 ----
  page.w.__ptUnslothApply({ enabled: false })
  const before2 = seen.requests.length
  await page.w.fetch('https://api.deepseek.com/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"model":"x","messages":[]}'
  })
  check('关闭后：不再往上游发', seen.requests.length === before2)

  server.close()
  console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error('测试崩溃', e)
  try { server.close() } catch (err) {}
  process.exit(2)
})
