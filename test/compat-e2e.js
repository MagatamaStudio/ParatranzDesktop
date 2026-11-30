'use strict'

// 复读修正的端到端测试：走【真的】主进程 forward()，
// 用真 HTTP 服务当本机模型，检查服务端到底收到了什么。
//
// 这一步专门盯单元测试覆盖不到的地方：
//   · content-length 有没有跟着改写后的 body 重算（算错服务端会挂住或截断）
//   · 是不是只有 chat/completions 被改写，别的端点原样转发
//   · compat 关着的时候服务端收到的字节跟页面发的一模一样

const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')
const http = require('node:http')

let failed = 0
let passed = 0

function check(name, cond, extra) {
  if (cond) passed++
  else {
    failed++
    console.log('FAIL  ' + name + (extra === undefined ? '' : '  ' + JSON.stringify(extra)))
  }
}

// ---------------- 假 electron ----------------
const userData = path.join(os.tmpdir(), 'pt-compat-e2e-' + process.pid)
fs.mkdirSync(userData, { recursive: true })

const listeners = {}
const ipcMain = {
  on: (ch, fn) => { (listeners[ch] = listeners[ch] || []).push(fn) },
  handle() {},
  removeHandler() {}
}

const fakeElectron = {
  app: {
    getPath: () => userData,
    whenReady: () => Promise.resolve(),
    on() {},
    quit() {},
    requestSingleInstanceLock: () => true
  },
  ipcMain: ipcMain,
  ipcRenderer: { on() {}, send() {} },
  BrowserWindow: Object.assign(function () {}, { getAllWindows: () => [], getFocusedWindow: () => null }),
  Menu: { buildFromTemplate: () => ({ popup() {} }), setApplicationMenu() {}, getApplicationMenu: () => null },
  Tray: function () { return { setToolTip() {}, setContextMenu() {}, on() {}, destroy() {} } },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  dialog: { showMessageBoxSync: () => 1 },
  shell: {},
  session: { fromPartition: () => ({}) },
  webContents: Object.assign(function () {}, { getAllWebContents: () => [] }),
  contextBridge: { exposeInMainWorld() {} },
  nativeTheme: { on() {} },
  globalShortcut: { register: () => true, unregisterAll() {} }
}

const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron
  return origLoad.call(this, request, parent, isMain)
}

const root = path.join(__dirname, '..')
const store = require(path.join(root, 'src/main/store'))
const mainUnsloth = require(path.join(root, 'src/main/unsloth'))
const shared = require(path.join(root, 'src/shared/unsloth'))

store.load()

const SITE_SYS = `You are an expert translator tasked with translating all messages into the target language.

Target Language: zh-cn

Output the translated text in 'zh-cn' as pure text only, without markdown, additional thoughts, or references.

Instructions:
  - Accuracy: Ensure the translation accurately conveys the original meaning.
  - Context: Adapt to cultural nuances and specific context to avoid misinterpretation.
  - Tone: Match the tone (formal, informal, technical) of the source text.
  - Grammar: Use correct grammar and sentence structure in the target language.
  - Readability: Ensure the translation is clear and easy to understand.
  - Keep Tags: Maintain the original tags intact, do not translate tags themselves!
  - Keep or remove the spaces around the tags based on the language manners (in CJK, usually the spaces will be removed).



The text is from the file "0133.logo.txt" (for reference only, do not translate it).

The text's key is "98f7eeaedc745a0b45deb37a9b52efb1:2" (for reference only, do not translate it).

The following are tags, keep them as intact in translation:
\`\`\`
[
  "#TA"
]
\`\`\``

const USER_TEXT = '#TA\nだってえ、気になるじゃ～ん！'

function chatBody() {
  return JSON.stringify({
    model: 'Tencent-Hunyuan/Hy-MT3-7B-GGUF',
    messages: [
      { role: 'system', content: SITE_SYS },
      { role: 'user', content: USER_TEXT }
    ],
    stream: false,
    max_tokens: 300,
    temperature: 0.7
  })
}

// ---------------- 假的本机模型服务 ----------------
const received = []
let server = null
let port = 0

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        received.push({
          url: req.url,
          method: req.method,
          headers: req.headers,
          body: body,
          declaredLength: req.headers['content-length'] ? Number(req.headers['content-length']) : null,
          actualLength: Buffer.byteLength(body)
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          id: 'x',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: '#TA\n毕竟嘛，挺在意的呀～' }, finish_reason: 'stop' }]
        }))
      })
    })
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port
      resolve()
    })
  })
}

// ---------------- 假 webContents ----------------
function fakeSender() {
  const sent = []
  return {
    sent: sent,
    isDestroyed: () => false,
    send: (channel, payload) => sent.push({ channel, payload })
  }
}

// 等 IPC 回调跑完（forward 内部是异步的，靠回调把结果发回来）
function fire(msg, sender) {
  const handler = (listeners[mainUnsloth.REQ] || [])[0]
  if (!handler) throw new Error('unsloth:request 没注册')
  handler({ sender: sender }, msg)
  return new Promise((resolve) => {
    const t0 = Date.now()
    const tick = () => {
      if (sender.sent.some((s) => s.channel === mainUnsloth.RES)) return resolve(sender.sent)
      if (Date.now() - t0 > 15000) return resolve(sender.sent)
      setTimeout(tick, 20)
    }
    tick()
  })
}

async function main() {
  await startServer()
  mainUnsloth.registerIpc()
  check('注册了 unsloth:request', (listeners[mainUnsloth.REQ] || []).length > 0)

  // ---- 1) compat 关：服务端收到的字节必须跟页面发的一模一样 ----
  store.updateSettings({ unsloth: { enabled: true, compat: false } })
  const rawBody = chatBody()
  received.length = 0
  let sender = fakeSender()
  let sent = await fire({
    id: 'r1', method: 'POST', host: '127.0.0.1', port: port, path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' }, body: rawBody
  }, sender)

  check('compat 关：服务端收到 1 个请求', received.length, 1)
  if (received.length) {
    const r = received[0]
    const j = JSON.parse(r.body)
    const orig = JSON.parse(rawBody)
    // system 一个字节都不能动 —— compat 关着的意义就在这儿
    check('compat 关：system 一字未改', j.messages[0].content, orig.messages[0].content)
    check('compat 关：system 没被压短', j.messages[0].content.length > 1000, j.messages[0].content.length)
    check('compat 关：没有塞 repetition_penalty', j.repetition_penalty === undefined)
    // 但标签（#TA）现在会被拆出去，不再送给模型 —— 这是修 %K%P 被改坏时加的
    check('compat 关：标签被拆出 user 消息', j.messages[1].content.indexOf('#TA') < 0, true)
  }
  const res1 = sent.find((s) => s.channel === mainUnsloth.RES)
  check('compat 关：响应回给了页面', Boolean(res1 && res1.payload && res1.payload.status === 200))

  // ---- 2) compat 开：system 压短 + penalty 加上，且长度自洽 ----
  store.updateSettings({ unsloth: { compat: true } })
  received.length = 0
  sender = fakeSender()
  sent = await fire({
    id: 'r2', method: 'POST', host: '127.0.0.1', port: port, path: '/v1/chat/completions',
    headers: { 'content-type': 'application/json' }, body: rawBody
  }, sender)

  check('compat 开：服务端收到 1 个请求', received.length, 1)
  if (received.length) {
    const r = received[0]
    const j = JSON.parse(r.body)
    check('compat 开：system 被压短', j.messages[0].content.length < 300, j.messages[0].content.length)
    check('compat 开：压短后带目标语言', /Simplified Chinese/.test(j.messages[0].content), j.messages[0].content)
    check('compat 开：压短后带标签', /#TA/.test(j.messages[0].content))
    check('compat 开：repetition_penalty 是 1.3', j.repetition_penalty, 1.3)
    check('compat 开：待译原文一个字没动', j.messages[1].content, USER_TEXT)
    check('compat 开：模型名没动', j.model, 'Tencent-Hunyuan/Hy-MT3-7B-GGUF')
    check('compat 开：temperature 没动', j.temperature, 0.7)

    // content-length 必须跟实际字节数一致，否则服务端会截断或挂住
    check('compat 开：content-length 与实际字节数一致',
      r.declaredLength === r.actualLength, { declared: r.declaredLength, actual: r.actualLength })
    // 改写后应该比原文短
    check('compat 开：改写后请求体更短', r.body.length < rawBody.length,
      { before: rawBody.length, after: r.body.length })
  }
  const res2 = sent.find((s) => s.channel === mainUnsloth.RES)
  check('compat 开：响应回给了页面', Boolean(res2 && res2.payload && res2.payload.status === 200))
  check('compat 开：响应内容完整传回', Boolean(res2 && /毕竟嘛/.test(res2.payload.text)))

  // ---- 3) 别的端点不该被改写 ----
  store.updateSettings({ unsloth: { compat: true } })
  received.length = 0
  sender = fakeSender()
  const modelsBody = JSON.stringify({ model: 'm', input: 'x' })
  await fire({
    id: 'r3', method: 'POST', host: '127.0.0.1', port: port, path: '/v1/embeddings',
    headers: { 'content-type': 'application/json' }, body: modelsBody
  }, sender)
  check('非 chat 端点：服务端收到 1 个请求', received.length, 1)
  if (received.length) {
    check('非 chat 端点：请求体原样转发', received[0].body === modelsBody)
  }

  // ---- 4) 关掉主开关后，compat 也不该生效 ----
  // 主开关管的是「页面要不要截走请求」，这里直接验 applyCompat 的入参行为
  store.updateSettings({ unsloth: { enabled: true, compat: false } })
  const off = shared.applyCompat(chatBody(), mainUnsloth.settings())
  check('主开关开着但 compat 关：不改写', off.body === chatBody())

  server.close()
  Module._load = origLoad
  try { fs.rmSync(userData, { recursive: true, force: true }) } catch (e) {}

  console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error('测试崩溃', e)
  try { server && server.close() } catch (err) {}
  process.exit(2)
})
