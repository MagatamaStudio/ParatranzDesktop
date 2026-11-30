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
const rules = require('../shared/rules')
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

// ---------------- 术语表缓存 ----------------
// 页面用同源 fetch 把术语表推上来（它有 cookie，主进程不用去猜 partition）。
// 按项目 ID 分开存，切项目不会串。
let termCache = { projectId: 0, map: new Map() }

function setTerms(payload) {
  const pid = Number(payload && payload.projectId) || 0
  const list = Array.isArray(payload && payload.terms) ? payload.terms : []
  const map = new Map()
  for (const t of list) {
    if (!t || !t.term) continue
    map.set(String(t.term).trim(), String(t.translation == null ? '' : t.translation))
  }
  termCache = { projectId: pid, map: map }
  return { projectId: pid, count: map.size }
}

function termsFor(projectId) {
  const pid = Number(projectId) || 0
  if (!termCache.map.size) return new Map()
  if (pid && termCache.projectId && pid !== termCache.projectId) return new Map()
  return termCache.map
}

// ---------------- 请求体小工具 ----------------

function parseBody(body) {
  if (typeof body !== 'string' || !body) return null
  try {
    const j = JSON.parse(body)
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null
  } catch (e) {
    return null
  }
}

function lastUserIndex(json) {
  const msgs = json && Array.isArray(json.messages) ? json.messages : null
  if (!msgs) return -1
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i] && msgs[i].role === 'user' && typeof msgs[i].content === 'string') return i
  }
  return -1
}

// 上游可能在 JSON 里回，也可能在 SSE 里回。两种都抠出正文。
function extractContent(text) {
  const raw = String(text || '')
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed[0] === '{') {
    try {
      const j = JSON.parse(trimmed)
      const c = j.choices && j.choices[0]
      return (c && c.message && c.message.content) || ''
    } catch (e) {
      return ''
    }
  }
  let acc = ''
  for (const line of raw.split(/\r?\n/)) {
    if (line.indexOf('data:') !== 0) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const j = JSON.parse(payload)
      const c = j.choices && j.choices[0]
      const d = c && (c.delta || c.message)
      if (d && typeof d.content === 'string') acc += d.content
    } catch (e) {}
  }
  return acc
}

function buildJsonReply(content, model) {
  return JSON.stringify({
    id: 'chatcmpl-ptlocal',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || 'local',
    choices: [{ index: 0, message: { role: 'assistant', content: content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  })
}

function buildSseReply(content, model) {
  const base = {
    id: 'chatcmpl-ptlocal',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: model || 'local'
  }
  const head = Object.assign({}, base, { choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })
  // 整段一次吐完：分段翻译本来就得等全部回来才能拼，硬拆成逐字反而没意义
  const bodyChunk = Object.assign({}, base, { choices: [{ index: 0, delta: { content: content }, finish_reason: null }] })
  const tail = Object.assign({}, base, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
  return 'data: ' + JSON.stringify(head) + '\n\n' +
    'data: ' + JSON.stringify(bodyChunk) + '\n\n' +
    'data: ' + JSON.stringify(tail) + '\n\n' +
    'data: [DONE]\n\n'
}

function postUpstream(host, port, path, headers, bodyText) {
  return new Promise((resolve, reject) => {
    const h = Object.assign({}, headers)
    delete h['content-length']
    h['content-length'] = Buffer.byteLength(bodyText)
    let req
    try {
      req = http.request({
        hostname: host, port: port, path: path, method: 'POST', headers: h
      }, (res) => {
        res.setEncoding('utf8')
        let t = ''
        res.on('data', (c) => { t += c })
        res.on('end', () => resolve({ status: res.statusCode, statusText: res.statusMessage || '', text: t }))
        res.on('error', reject)
      })
    } catch (e) {
      return reject(e)
    }
    req.on('error', reject)
    req.setTimeout(180000, () => { try { req.destroy() } catch (e) {} reject(new Error('翻译超时')) })
    req.write(bodyText)
    req.end()
  })
}

// ---------------- 按规则切开、只送捕获组、再拼回去 ----------------

/**
 * 规划一次分段翻译。返回 null 表示「不适用」，走原来的整句转发。
 * 适用条件：有启用且非空的规则、请求体是 JSON、找得到 user 消息、规则命中。
 */
function planSplit(body, cfg, projectId) {
  const rulesList = (cfg.rules || []).filter((r) => r.enabled && r.pattern)

  const json = parseBody(body)
  if (!json) return null
  const ui = lastUserIndex(json)
  if (ui < 0) return null

  // system 里列出来的标签（%K%P、{user} 这类）一律不进模型 ——
  // 提示词要求保留也不保险，实测会被改成 |%K%||%P| 或者吃掉一半。
  const sysIdx = json.messages.findIndex((m) => m && m.role === 'system')
  const tags = sysIdx >= 0 ? shared.extractTags(String(json.messages[sysIdx].content || '')) : []

  const original = json.messages[ui].content
  // 除了 system 里声明的标签，还要按形状看正文本身有没有机器标记。
  // 只看声明清单的话，站点措辞一变就整条放弃，%K%P 照样被拆成 |%K%||%P|。
  const shapeTags = rules.findShapeTags(original)
  if (!rulesList.length && !tags.length && !shapeTags.length) return null
  // 术语表先替换到位：命中的人名直接换成译名，模型连看都看不到
  const terms = cfg.resolveNames ? termsFor(projectId) : new Map()
  const replaced = cfg.resolveNames ? rules.substituteNames(original, terms) : original

  const res = rules.splitWithTags(replaced, rulesList, tags)
  // 接管条件只有两种：
  //   1. 用户规则命中了；
  //   2. 规则没命中（或压根没配），但标签被拆出来了 —— 这时整段（去掉标签）照翻。
  // 之前写成「有规则且没命中就放弃」，结果配了引号规则之后，没引号的词条
  // 整条被放弃、标签保护也跟着丢了，%K%P 照样被模型拆成 |%K%||%P|。
  const hasProtected = res.segments.some((s) => s.translate === false)
  if (!res.matched && !hasProtected) return null

  const texts = res.segments.filter((s) => s.translate).map((s) => s.text)
  if (!texts.length) return null

  return {
    json: json,
    userIndex: ui,
    segments: res.segments,
    texts: texts,
    ruleId: res.ruleId,
    substituted: replaced !== original,
    stream: json.stream === true,
    model: json.model
  }
}

function withUserContent(json, ui, text, forceNoStream) {
  const copy = JSON.parse(JSON.stringify(json))
  copy.messages[ui] = Object.assign({}, copy.messages[ui], { content: text })
  if (forceNoStream) copy.stream = false
  return JSON.stringify(copy)
}

function stitch(segments, translations) {
  let i = 0
  return segments.map((s) => {
    if (!s.translate) return s.text
    const t = translations[i]
    i += 1
    return t == null ? '' : t
  }).join('')
}

async function forwardSplit(sender, id, msg, path, host, port, headers, body, cfg, plan) {
  const done = (payload) => reply(sender, RES, Object.assign({ id: id }, payload))

  try {
    let translations = null

    if (plan.texts.length === 1) {
      const r = await postUpstream(host, port, path, headers, withUserContent(plan.json, plan.userIndex, plan.texts[0], true))
      if (r.status >= 400) throw new Error('上游返回 ' + r.status)
      const content = extractContent(r.text)
      if (!content) throw new Error('上游没有给出译文')
      translations = [content]
    } else {
      // 多段：用换行隔开一次送过去，回来必须还是那么多行，否则宁可整句重来
      const joined = plan.texts.join('\n')
      const r = await postUpstream(host, port, path, headers, withUserContent(plan.json, plan.userIndex, joined, true))
      if (r.status >= 400) throw new Error('上游返回 ' + r.status)
      const content = extractContent(r.text).replace(/\r\n/g, '\n')
      const parts = content.split('\n').map((s) => s.trim()).filter((s) => s !== '')
      if (parts.length !== plan.texts.length) {
        throw new Error('段落数对不上：要 ' + plan.texts.length + ' 段，回来 ' + parts.length + ' 段')
      }
      translations = parts
    }

    // 逐段做两件事：去掉模型自己补的结尾标点；把源文用全角写的字母数字还原成全角
    {
      let ti = 0
      translations = translations.map((t) => {
        const srcSeg = plan.texts[ti]
        ti += 1
        let v = t
        if (cfg.trimPunct !== false) v = rules.matchEndPunctuation(srcSeg, v)
        if (cfg.keepWidth !== false) v = rules.matchCharWidth(srcSeg, v)
        if (cfg.keepHalfPunct === true) v = rules.matchHalfPunct(srcSeg, v)
        return v
      })
    }

    const text = stitch(plan.segments, translations)
    console.log('[本机模型] 分段翻译：规则 ' + plan.ruleId + '，送翻 ' + plan.texts.length + ' 段' +
      (plan.substituted ? '，术语表替换了人名' : ''))
    done({
      status: 200,
      statusText: 'OK',
      headers: 'content-type: ' + (plan.stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8'),
      text: plan.stream ? buildSseReply(text, plan.model) : buildJsonReply(text, plan.model)
    })
  } catch (e) {
    // 分段失败就把整句原样再发一次 —— 宁可退化成整句翻译，也不能让用户拿不到结果
    console.log('[本机模型] 分段翻译失败，退回整句：' + (e && e.message ? e.message : e))
    forwardPlain(sender, id, msg, path, host, port, headers, body)
  }
}

function forward(sender, msg) {
  const id = msg && msg.id
  const port = Number(msg && msg.port)
  const path = String((msg && msg.path) || '')

  if (!path) return reply(sender, RES, { id: id, error: '缺少请求路径' })
  if (!Number.isFinite(port) || port <= 0 || port > 65535) {
    return reply(sender, RES, { id: id, error: '端口不合法：' + msg.port })
  }

  // 页面报上来的 host 不可信（页面脚本能伪造 postMessage），主进程再验一次。
  // 默认只允许回环，开了 allowLan 才允许私有网段。
  const cfg = settings()
  const host = shared.validateUpstreamHost(msg && msg.host, cfg.allowLan === true)
  if (!host) {
    return reply(sender, RES, {
      id: id,
      error: '不允许转发到 ' + ((msg && msg.host) || '（空地址）') + '。要连局域网内的模型，请在设置里打开「允许连接局域网」'
    })
  }

  const headers = Object.assign({}, msg.headers || {})
  headers.host = host + ':' + port
  headers['accept-encoding'] = 'identity'
  delete headers['content-length']

  let body = msg.body
  if (body != null && typeof body !== 'string') body = String(body)

  const isChat = isChatPath(path)

  // 复读修正：只改 system 和 repetition_penalty
  if (body && isChat) {
    const fixed = shared.applyCompat(body, cfg)
    if (fixed && fixed.body && fixed.body !== body) {
      body = fixed.body
      if (fixed.note) console.log('[本机模型] 复读修正：' + fixed.note)
    }
  }

  // 翻译范围规则：命中就只把捕获组送上去，回来再拼
  if (body && isChat) {
    const plan = planSplit(body, cfg, msg && msg.projectId)
    if (plan) return forwardSplit(sender, id, msg, path, host, port, headers, body, cfg, plan)
  }

  forwardPlain(sender, id, msg, path, host, port, headers, body)
}

// 整句模式下也把结尾标点对齐一下。
// 只有 JSON 响应能干净地改；SSE 就把分块拼起来改完再重新发一遍（页面本来就整段收）。
function fixPlainResponse(text, sourceUser, cfg) {
  if (!sourceUser) return text
  if (cfg.trimPunct === false && cfg.keepWidth === false && cfg.keepHalfPunct !== true) return text
  const raw = String(text || '')
  const trimmed = raw.trim()
  if (!trimmed) return text

  if (trimmed[0] === '{') {
    let j = null
    try { j = JSON.parse(trimmed) } catch (e) { return text }
    const c = j.choices && j.choices[0]
    const msgObj = c && c.message
    if (!msgObj || typeof msgObj.content !== 'string') return text
    let fixed = rules.matchEndPunctuation(sourceUser, msgObj.content)
    if (cfg.keepWidth !== false) fixed = rules.matchCharWidth(sourceUser, fixed)
    if (cfg.keepHalfPunct === true) fixed = rules.matchHalfPunct(sourceUser, fixed)
    if (fixed === msgObj.content) return text
    msgObj.content = fixed
    return JSON.stringify(j)
  }

  const content = extractContent(raw)
  if (!content) return text
  let fixed = rules.matchEndPunctuation(sourceUser, content)
  if (cfg.keepWidth !== false) fixed = rules.matchCharWidth(sourceUser, fixed)
  if (fixed === content) return text
  return buildSseReply(fixed, null)
}

function forwardPlain(sender, id, msg, path, host, port, headers, body) {
  let finished = false
  let acc = ''
  // 整句模式下要拿源文来对齐结尾标点
  let sourceUser = ''
  if (body) {
    const j = parseBody(body)
    const ui = j ? lastUserIndex(j) : -1
    if (ui >= 0) sourceUser = j.messages[ui].content
  }
  const done = (payload) => {
    if (finished) return
    finished = true
    reply(sender, RES, Object.assign({ id: id }, payload))
  }

  if (body) headers['content-length'] = Buffer.byteLength(body)

  let req
  try {
    req = http.request({
      hostname: host,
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
          text: fixPlainResponse(acc, sourceUser, settings())
        })
      })
      res.on('error', (e) => done({ error: '读取响应失败：' + e.message }))
    })
  } catch (e) {
    return reply(sender, RES, { id: id, error: '请求构造失败：' + e.message })
  }

  req.on('error', (e) => done({
    error: '连接 ' + host + ':' + port + ' 失败（' + (e.code || e.message) + '）。本机模型服务开着吗？端口填对了吗？'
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
  // 页面把当前项目的术语表推上来（它有 cookie，主进程不用猜 partition）
  ipcMain.on('unsloth:terms', (event, payload) => {
    const got = setTerms(payload)
    if (got.count) console.log('[本机模型] 收到术语表：项目 ' + got.projectId + '，' + got.count + ' 条')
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

module.exports = {
  registerIpc,
  settings,
  probe,
  REQ,
  RES,
  // 下面这些是给测试用的：把纯逻辑暴露出来，免得只能靠真网络验证
  setTerms,
  termsFor,
  planSplit,
  fixPlainResponse,
  stitch,
  extractContent,
  buildJsonReply,
  buildSseReply
}
