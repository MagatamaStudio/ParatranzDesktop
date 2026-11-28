'use strict'

// 本地模型改道的单元测试：纯逻辑（src/shared/unsloth.js）与页面里那份实现
// （src/inject/unsloth.js）必须给出同样的判定，否则就会出现「测试全绿、客户端改不动」。
const shared = require('../src/shared/unsloth')
const clientLoader = require('../src/inject/unsloth-loader')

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

// ---------------- 判定：哪些请求该改道 ----------------
const cfg = shared.normalizeConfig({ base: 'http://127.0.0.1:8888' })

const cases = [
  ['[chat] 云端 /v1/chat/completions', 'https://api.deepseek.com/v1/chat/completions', 'chat'],
  ['[chat] 云端 裸 /chat/completions', 'https://api.openai.com/chat/completions', 'chat'],
  ['[chat] 本机 8888 /v1/chat/completions', 'http://127.0.0.1:8888/v1/chat/completions', 'chat'],
  ['[chat] 本机 不带 /v1', 'http://127.0.0.1:8888/chat/completions', 'chat'],
  ['[chat] localhost 同端口', 'http://localhost:8888/v1/chat/completions', 'chat'],
  ['[chat] anthropic /v1/messages', 'https://api.anthropic.com/v1/messages', 'chat'],
  ['[models] 云端 /v1/models', 'https://api.deepseek.com/v1/models', 'models'],
  ['[models] 本机 /v1/models', 'http://127.0.0.1:8888/v1/models', 'models'],
  ['[null] 站点自己的接口', 'https://paratranz.cn/api/projects/1', null],
  ['[null] 本机别的端口', 'http://127.0.0.1:7500/v1/chat/completions', null],
  ['[null] 无关路径', 'https://api.deepseek.com/user/balance', null],
  ['[null] 子串陷阱 /v1/modelsXYZ', 'https://api.deepseek.com/v1/modelsXYZ', null],
  ['[null] 协议不对', 'ws://api.deepseek.com/v1/chat/completions', null]
]
for (const [name, url, want] of cases) {
  check(name, shared.classify(url, cfg), want)
}

// ---------------- 路径改写 ----------------
check('路径：补 /v1',
  shared.targetPath('http://127.0.0.1:8888/chat/completions'), '/v1/chat/completions')
check('路径：保留 query',
  shared.targetPath('https://api.deepseek.com/v1/models?x=1'), '/v1/models?x=1')
check('路径：已带 v1 不动',
  shared.targetPath('https://x/v1/chat/completions'), '/v1/chat/completions')

// ---------------- 请求头 ----------------
check('头：丢掉网页自带的 Key',
  Object.keys(shared.cleanHeaders({
    Authorization: 'Bearer sk-web', 'x-api-key': 'a', 'Content-Type': 'application/json', 'X-Trace': '1'
  })).sort(),
  ['Content-Type', 'X-Trace'])

// ---------------- 模型改写 ----------------
const body = JSON.stringify({
  model: 'deepseek-chat',
  stream: true,
  temperature: 1.3,
  messages: [{ role: 'system', content: '从 英语 翻译到 简体中文' }, { role: 'user', content: 'hi' }]
})
const rewritten = shared.rewriteModel(body, 'unsloth/Qwen3-4B-GGUF')
ok('改写：标记为已改', rewritten.changed === true)
check('改写：from 是原模型', rewritten.from, 'deepseek-chat')
const parsed = JSON.parse(rewritten.text)
check('改写：model 换掉了', parsed.model, 'unsloth/Qwen3-4B-GGUF')
check('改写：stream 原样', parsed.stream, true)
check('改写：temperature 原样', parsed.temperature, 1.3)
check('改写：system prompt 原样', parsed.messages[0].content, '从 英语 翻译到 简体中文')

check('改写：非 JSON 原样返回', shared.rewriteModel('not json', 'm').text, 'not json')
check('改写：同模型不重复改', shared.rewriteModel(rewritten.text, 'unsloth/Qwen3-4B-GGUF').changed, false)
check('改写：数组 body 不动', shared.rewriteModel('[1,2]', 'm').changed, false)

// ---------------- 挑模型 ----------------
check('挑模型：优先 loaded',
  shared.pickModel({ data: [{ id: 'a', loaded: false }, { id: 'b', loaded: true }] }), 'b')
check('挑模型：status.value=loaded 也认',
  shared.pickModel({ data: [{ id: 'a' }, { id: 'b', status: { value: 'loaded' } }] }), 'b')
check('挑模型：都未标记时取第一个非 false',
  shared.pickModel({ data: [{ id: 'a', loaded: false }, { id: 'b' }] }), 'b')
check('挑模型：空列表返回空串', shared.pickModel({ data: [] }), '')
check('挑模型：脏数据不炸', shared.pickModel(null), '')

// ---------------- 页面里那份实现：判定必须与主进程一致 ----------------
const src = clientLoader.functionSource()
ok('切片保留 function 关键字', src.startsWith('function'), { head: src.slice(0, 40) })
ok('切片是完整函数体', src.trim().endsWith('}'), { tail: src.slice(-40) })

const fn = clientLoader.loadClient()
ok('loadClient 返回函数', typeof fn === 'function')

function boot() {
  const listeners = {}
  const posted = []
  const w = {
    location: { href: 'https://paratranz.cn/projects/1', origin: 'https://paratranz.cn' },
    URL: URL,
    Promise: Promise,
    Event: class { constructor(t) { this.type = t } },
    Response: class {
      constructor(body, init) { this.body = body; this.status = init.status; this.statusText = init.statusText; this.headers = init.headers }
    },
    addEventListener: (t, f) => { (listeners[t] = listeners[t] || []).push(f) },
    removeEventListener() {},
    postMessage: (msg) => { posted.push(msg) },
    fetch: function () { return Promise.resolve({ status: 200, text: () => Promise.resolve('{}') }) }
  }
  w.XMLHttpRequest = function FakeXHR() { this.readyState = 0 }
  w.XMLHttpRequest.prototype = { open() {}, send() {}, setRequestHeader() {}, dispatchEvent() {} }
  const d = { readyState: 'complete', addEventListener() {} }
  const res = fn({
    win: w,
    doc: d,
    config: { enabled: true, base: 'http://127.0.0.1:8888', hosts: shared.DEFAULT_HOSTS, rewriteModel: true },
    handleName: '__ptUnslothApply'
  })
  return { w, d, res, listeners, posted }
}

const page = boot()
ok('页面：装上成功', page.res.ok === true, page.res)
ok('页面：fetch 被包住', page.w.fetch.__ptUnslothWrapped === true)
ok('页面：XMLHttpRequest 被包住', page.w.XMLHttpRequest.__ptUnslothWrapped === true)
ok('页面：诊断出口挂上', typeof page.w.__ptUnslothInfo === 'function')
ok('页面：规则句柄挂上', typeof page.w.__ptUnslothApply === 'function')

const info = page.w.__ptUnslothInfo()
check('页面：初始 enabled', info.enabled, true)
check('页面：初始 base', info.base, 'http://127.0.0.1:8888')

// 关掉之后不再接管
page.w.__ptUnslothApply({ enabled: false })
check('页面：关掉后 classify 不认', page.w.__ptUnslothInfo().enabled, false)
page.w.__ptUnslothApply({ enabled: true, forceModel: 'unsloth/Qwen3-4B-GGUF' })
check('页面：forceModel 生效', page.w.__ptUnslothInfo().model, 'unsloth/Qwen3-4B-GGUF')

// 页面里挑模型的逻辑与主进程一致（直接拿函数里的实现比对同一批样本）
const pickSrc = src.slice(src.indexOf('function pickModel'), src.indexOf('function resolveModel'))
let pagePickModel = null
try {
  pagePickModel = new Function('return (' + pickSrc.trim().replace(/;$/, '') + ')')()
} catch (e) {
  pagePickModel = null
}
ok('页面：pickModel 可独立编译', typeof pagePickModel === 'function')
if (typeof pagePickModel === 'function') {
  const samples = [
    { data: [{ id: 'a', loaded: false }, { id: 'b', loaded: true }] },
    { data: [{ id: 'a' }, { id: 'b', status: { value: 'loaded' } }] },
    { data: [{ id: 'a', loaded: false }, { id: 'b' }] },
    { data: [] },
    null
  ]
  for (const s of samples) {
    check('页面 pickModel 与主进程一致 ' + JSON.stringify(s), pagePickModel(s), shared.pickModel(s))
  }
}

console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
process.exit(failed ? 1 : 0)
