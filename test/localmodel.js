'use strict'

// 本机模型转发的单元测试。
//
// 这一层只有一个职责：把「发往 127.0.0.1:<port>」的请求从页面里截走、由主进程用
// http 发出去。所以测试也围绕这一条：判定准不准、请求体有没有被动过、
// 鉴权头有没有被吃掉。
//
// 鉴权头那条是重点：上一版把 authorization 列进了丢弃名单，网站自定义模型里填的
// Key 会被吃掉。这里专门盯住它。

const shared = require('../src/shared/unsloth')
const clientLoader = require('../src/inject/localmodel-loader')

let failed = 0
let passed = 0

function check(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) passed++
  else {
    failed++
    console.log('FAIL  ' + name + '\n      expected ' + e + '\n      actual   ' + a)
  }
}

function ok(name, cond, extra) {
  if (cond) passed++
  else {
    failed++
    console.log('FAIL  ' + name + (extra === undefined ? '' : '  ' + JSON.stringify(extra)))
  }
}

// ---------------- 该截走哪些地址 ----------------
const cases = [
  ['http 本机带端口', 'http://127.0.0.1:8888/v1/chat/completions', 8888],
  ['https 本机带端口', 'https://127.0.0.1:8888/v1/chat/completions', 8888],
  ['localhost', 'http://localhost:8888/v1/models', 8888],
  ['别的本机端口（Ollama 这种）', 'http://127.0.0.1:11434/v1/chat/completions', 11434],
  ['带 query', 'http://127.0.0.1:8888/v1/models?x=1', 8888],
  ['IPv6 loopback', 'http://[::1]:8888/v1/models', 8888],
  ['云端 https 不碰', 'https://api.deepseek.com/v1/chat/completions', null],
  ['本站接口不碰', 'https://paratranz.cn/api/projects/20374', null],
  ['本机但不带端口不碰', 'http://127.0.0.1/api/x', null],
  ['局域网不碰', 'http://192.168.1.5:8888/v1/models', null],
  ['非 http 协议不碰', 'ws://127.0.0.1:8888/v1/models', null],
  ['坏地址不碰', 'not a url', null]
]
for (const [name, url, wantPort] of cases) {
  const got = shared.rewriteTarget(url)
  check(name, got ? got.port : null, wantPort)
}

check('路径与 query 原样带上',
  shared.rewriteTarget('http://127.0.0.1:8888/v1/models?a=1&b=2').path, '/v1/models?a=1&b=2')

// ---------------- 局域网放行（allowLan）----------------
// 手机连同一局域网里电脑上的模型走这条路。默认关 —— 打开等于给页面一条通往内网的通道。
check('内网：默认不放行', shared.rewriteTarget('http://192.168.10.5:8888/v1/models'), null)
check('内网：开了才放行端口', (shared.rewriteTarget('http://192.168.10.5:8888/v1/models', true) || {}).port, 8888)
check('内网：主机名带出去', (shared.rewriteTarget('http://192.168.10.5:8888/v1/models', true) || {}).host, '192.168.10.5')
check('内网：10/8', (shared.rewriteTarget('http://10.1.2.3:8888/v1/models', true) || {}).host, '10.1.2.3')
check('内网：172.16/12', (shared.rewriteTarget('http://172.20.0.9:8888/v1/models', true) || {}).host, '172.20.0.9')
check('内网：172.32 不在范围内', shared.rewriteTarget('http://172.32.0.9:8888/v1/models', true), null)
check('内网：192.169 不算', shared.rewriteTarget('http://192.169.1.1:8888/v1/models', true), null)
check('内网：169.254 不放行', shared.rewriteTarget('http://169.254.1.1:8888/v1/models', true), null)
check('内网：100.64 不放行', shared.rewriteTarget('http://100.64.0.1:8888/v1/models', true), null)
check('内网：8.8.8.8 不放行', shared.rewriteTarget('http://8.8.8.8:8888/v1/models', true), null)
check('内网：关着时公网也不放行', shared.rewriteTarget('http://8.8.8.8:8888/v1/models'), null)
// 回环不受 allowLan 影响
check('回环：开着时仍然走 127.0.0.1', (shared.rewriteTarget('http://localhost:8888/v1', true) || {}).host, '127.0.0.1')
check('回环：关着也放行', (shared.rewriteTarget('http://127.0.0.1:8888/v1') || {}).host, '127.0.0.1')

// isPrivateHost 本身
check('isPrivateHost 192.168', shared.isPrivateHost('192.168.1.1'), true)
check('isPrivateHost 10.x', shared.isPrivateHost('10.0.0.1'), true)
check('isPrivateHost 网络地址', shared.isPrivateHost('192.168.1.0'), false)
check('isPrivateHost 广播地址', shared.isPrivateHost('192.168.1.255'), false)
check('isPrivateHost 非 IP', shared.isPrivateHost('example.com'), false)
check('isPrivateHost 越界', shared.isPrivateHost('192.168.1.999'), false)

// 主进程侧复验：页面报上来的 host 不可信
check('主进程：回环放行', shared.validateUpstreamHost('127.0.0.1', false), '127.0.0.1')
check('主进程：内网需开开关', shared.validateUpstreamHost('192.168.1.5', false), null)
check('主进程：开了放行', shared.validateUpstreamHost('192.168.1.5', true), '192.168.1.5')
check('主进程：公网一律拒绝', shared.validateUpstreamHost('8.8.8.8', true), null)
check('主进程：空值拒绝', shared.validateUpstreamHost('', true), null)
// ---------------- 请求头不能吃掉鉴权 ----------------
const cleaned = shared.cleanHeaders({
  Authorization: 'Bearer sk-unsloth-abc',
  'x-api-key': 'sk-x',
  'Content-Type': 'application/json',
  host: '127.0.0.1:8888',
  origin: 'https://paratranz.cn',
  cookie: 'sid=1',
  'X-Trace': '1'
})
ok('鉴权头保留（上一版在这里有 bug）', cleaned.Authorization === 'Bearer sk-unsloth-abc', cleaned)
ok('x-api-key 保留', cleaned['x-api-key'] === 'sk-x', cleaned)
ok('业务头保留', cleaned['Content-Type'] === 'application/json' && cleaned['X-Trace'] === '1', cleaned)
ok('host 去掉（主进程要重写）', cleaned.host === undefined, cleaned)
ok('origin / cookie 去掉', cleaned.origin === undefined && cleaned.cookie === undefined, cleaned)

// ---------------- 页面里那份实现要与主进程一致 ----------------
const src = clientLoader.functionSource()
ok('切片保留 function 关键字', src.startsWith('function'), { head: src.slice(0, 40) })
ok('切片是完整函数体', src.trim().endsWith('}'))

const fn = clientLoader.loadClient()
ok('loadClient 返回函数', typeof fn === 'function')

function boot(opts) {
  const posted = []
  const listeners = {}
  const w = {
    location: { href: 'https://paratranz.cn/projects/1', origin: 'https://paratranz.cn' },
    URL: URL,
    Promise: Promise,
    Event: class { constructor(t) { this.type = t } },
    addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f) },
    removeEventListener() {},
    postMessage: (msg) => posted.push(msg),
    fetch: function () { return Promise.resolve({ status: 500, text: () => Promise.resolve('原生') }) },
    Response: class R {
      constructor(b, i) { this.body = b; this.status = (i && i.status) || 200; this.statusText = (i && i.statusText) || ''; this.headers = (i && i.headers) || {} }
      text() { return Promise.resolve(this.body) }
    },
    XMLHttpRequest: function X() { this.readyState = 0 },
    console: { log() {} }
  }
  w.XMLHttpRequest.prototype = { open() {}, send() {}, setRequestHeader() {}, dispatchEvent() {}, getAllResponseHeaders() { return '' } }
  w.window = w; w.self = w; w.top = w; w.globalThis = w

  const res = fn({
    win: w,
    config: Object.assign({ enabled: true }, opts || {}),
    handleName: '__ptLocalModelApply'
  })
  return { w, posted, listeners, res }
}

const page = boot()
ok('页面：装上成功', page.res.ok === true, page.res)
ok('页面：fetch 被包住', page.w.fetch.__ptLocalModelWrapped === true)
ok('页面：XMLHttpRequest 被包住', page.w.XMLHttpRequest.__ptLocalModelWrapped === true)
ok('页面：诊断出口挂上', typeof page.w.__ptLocalModelInfo === 'function')
ok('页面：规则句柄挂上', typeof page.w.__ptLocalModelApply === 'function')

// ---- 页面判定与主进程一致 ----
const pageCases = [
  ['http 本机带端口', 'http://127.0.0.1:8888/v1/chat/completions', true],
  ['https 本机带端口', 'https://127.0.0.1:8888/v1/chat/completions', true],
  ['云端不碰', 'https://api.deepseek.com/v1/chat/completions', false],
  ['本站不碰', 'https://paratranz.cn/api/projects/1', false],
  ['本机不带端口不碰', 'http://127.0.0.1/api/x', false]
]
for (const [name, url, want] of pageCases) {
  page.posted.length = 0
  page.w.fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
  ok('页面判定：' + name, (page.posted.length > 0) === want, { posted: page.posted.length })
}

// ---- 截走的那条：请求体原样、鉴权头原样、端口路径对 ----
page.posted.length = 0
const BODY = JSON.stringify({
  model: 'unsloth/Hy-MT2-7B-GGUF',
  stream: true,
  temperature: 1.3,
  messages: [{ role: 'system', content: '把 英语 翻成 简体中文' }, { role: 'user', content: 'hi' }]
})
page.w.fetch('http://127.0.0.1:8888/v1/chat/completions', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sk-unsloth-abc' },
  body: BODY
})
const sent = page.posted[0] || {}
check('截走：channel', sent.channel, 'pt-localmodel-request')
check('截走：端口', sent.port, 8888)
check('截走：路径', sent.path, '/v1/chat/completions')
check('截走：方法', sent.method, 'POST')
ok('截走：请求体一字未改', sent.body === BODY, sent.body && sent.body.slice(0, 60))
ok('截走：鉴权头保留了', (sent.headers || {}).Authorization === 'Bearer sk-unsloth-abc', sent.headers)
ok('截走：host 被去掉', (sent.headers || {}).host === undefined, sent.headers)

// ---- 关闭之后不再截走 ----
page.w.__ptLocalModelApply({ enabled: false })
page.posted.length = 0
page.w.fetch('http://127.0.0.1:8888/v1/chat/completions', { method: 'POST', body: '{}' })
ok('关闭后不截走', page.posted.length === 0, page.posted.length)
check('关闭后 info 报告状态', page.w.__ptLocalModelInfo().enabled, false)

// ---------------- 主进程配置 ----------------
check('配置：默认关闭', shared.normalizeConfig({}).enabled, false)
check('配置：字段齐全', Object.keys(shared.normalizeConfig({ enabled: true })), ['enabled', 'compat', 'resolveNames', 'trimPunct', 'keepWidth', 'keepHalfPunct', 'allowLan', 'rules'])
check('配置：compat 默认关', shared.normalizeConfig({ enabled: true }).compat, false)

console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
process.exit(failed ? 1 : 0)
