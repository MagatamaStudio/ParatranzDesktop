'use strict'

// 注入到页面主世界的「本地模型改道」客户端。
// 它必须排在屏蔽引擎之后：引擎先把 fetch / XMLHttpRequest 换掉，
// 这里再包一层，才能既保留屏蔽能力，又把机器翻译请求送去本机 Unsloth。
//
// 和 engine.js 一样，它会被 func.toString() 序列化后重建，所以必须自包含：
// 不 require、不引用闭包外变量。
//
// 传输：页面 → postMessage → preload → IPC → 主进程 node:http → Unsloth。
// API Key 只存在主进程，页面里任何脚本都读不到它。
module.exports = function unslothClient(config) {
  const w = config.win || globalThis
  const d = config.doc || w.document
  const REQ_IN = 'pt-unsloth-request'
  const RES_OUT = 'pt-unsloth-response'
  const RES_CHUNK = 'pt-unsloth-chunk'

  const cfg = config.config || {}
  // base / hosts 也做成可变的：设置页改端口或域名清单后，pushUnslothConfig 能当场生效，
  // 不必强迫用户重载窗口（那样会打断正在编辑的译文）。
  let BASE = String(cfg.base || 'http://127.0.0.1:8888').replace(/\/+$/, '')
  let HOSTS = Array.isArray(cfg.hosts) ? cfg.hosts.slice() : []
  let FORCE_MODEL = String(cfg.forceModel || '')
  const REWRITE = cfg.rewriteModel !== false
  let currentModel = String(cfg.model || '')
  let enabled = cfg.enabled !== false

  const CHAT_RE = /^\/(v\d+\/)?(chat\/completions|completions|messages|responses|embeddings)\/?$/
  const MODELS_RE = /^\/(v\d+\/)?models\/?$/
  const stats = { hijacked: 0, modelsServed: 0, modelRewrites: 0, failed: 0, lastModel: '' }

  function basePort() {
    try {
      const u = new w.URL(BASE)
      return u.port || (u.protocol === 'https:' ? '443' : '80')
    } catch (e) {
      return '8888'
    }
  }

  function parseUrl(raw) {
    try {
      return new w.URL(String(raw), w.location && w.location.href)
    } catch (e) {
      return null
    }
  }

  // 'chat' | 'models' | null —— 与 src/shared/unsloth.js 的 classify 同一套判定
  function classify(raw) {
    if (!enabled) return null
    const u = parseUrl(raw)
    if (!u) return null
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    const kind = CHAT_RE.test(u.pathname) ? 'chat' : MODELS_RE.test(u.pathname) ? 'models' : null
    if (!kind) return null
    const host = String(u.hostname || '').toLowerCase()
    if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1') {
      const port = u.port || (u.protocol === 'https:' ? '443' : '80')
      return port === basePort() ? kind : null
    }
    for (let i = 0; i < HOSTS.length; i++) {
      const h = String(HOSTS[i] || '').toLowerCase()
      if (h && (host === h || host.lastIndexOf('.' + h) === host.length - h.length - 1)) return kind
    }
    return null
  }

  function targetPath(raw) {
    const u = parseUrl(raw)
    if (!u) return '/v1/chat/completions'
    let p = u.pathname
    if (!/^\/v\d+\//.test(p)) p = '/v1' + (p.charAt(0) === '/' ? p : '/' + p)
    return p + (u.search || '')
  }

  // ---------------- 与主进程的往返 ----------------
  const pending = {}

  function nextId() {
    return 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  }

  w.addEventListener('message', function (e) {
    if (e.source !== w && e.source !== null) return
    const data = e.data
    if (!data || typeof data !== 'object') return

    if (data.channel === RES_CHUNK) {
      const p = pending[data.id]
      if (p && p.onChunk) {
        try { p.onChunk(String(data.text || '')) } catch (err) {}
      }
      return
    }

    if (data.channel !== RES_OUT) return
    const p = pending[data.id]
    if (!p) return
    delete pending[data.id]
    if (data.error) {
      stats.failed++
      p.reject(new Error(String(data.error)))
      return
    }
    p.resolve({
      status: Number(data.status) || 0,
      statusText: String(data.statusText || ''),
      headers: String(data.headers || ''),
      text: String(data.text || '')
    })
  })

  function call(payload, onChunk) {
    return new w.Promise(function (resolve, reject) {
      const id = nextId()
      pending[id] = { resolve: resolve, reject: reject, onChunk: onChunk }
      try {
        w.postMessage({
          channel: REQ_IN,
          id: id,
          method: payload.method || 'GET',
          path: payload.path,
          headers: payload.headers || {},
          body: payload.body == null ? null : payload.body
        }, '*')
      } catch (e) {
        delete pending[id]
        reject(new Error('无法与主进程通信'))
      }
    })
  }

  // ---------------- 模型名 ----------------
  function pickModel(json) {
    const list = json && Array.isArray(json.data) ? json.data : []
    const usable = []
    for (let i = 0; i < list.length; i++) {
      const m = list[i]
      if (m && typeof m.id === 'string' && m.id) usable.push(m)
    }
    for (let i = 0; i < usable.length; i++) {
      const m = usable[i]
      if (m.loaded === true || (m.status && m.status.value === 'loaded')) return m.id
    }
    for (let i = 0; i < usable.length; i++) if (usable[i].loaded !== false) return usable[i].id
    return ''
  }

  function resolveModel() {
    if (FORCE_MODEL) return w.Promise.resolve(FORCE_MODEL)
    if (currentModel) return w.Promise.resolve(currentModel)
    return call({ path: '/api/inference/loaded-models' })
      .then(function (r) {
        if (r.status === 200) {
          const id = pickModel(safeJson(r.text))
          if (id) return id
        }
        return call({ path: '/v1/models' }).then(function (r2) {
          return r2.status === 200 ? pickModel(safeJson(r2.text)) : ''
        })
      })
      .catch(function () { return '' })
      .then(function (id) {
        if (id) {
          currentModel = id
          stats.lastModel = id
        }
        return id
      })
  }

  function safeJson(text) {
    try { return JSON.parse(text) } catch (e) { return null }
  }

  // 只改 model，其余字段一个都不动
  function rewriteBody(body, model) {
    if (!body || typeof body !== 'string' || !model || !REWRITE) return body
    const parsed = safeJson(body)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return body
    if (parsed.model === model) return body
    parsed.model = model
    stats.modelRewrites++
    return JSON.stringify(parsed)
  }

  function headersToObject(src) {
    const out = {}
    if (!src) return out
    if (typeof src.forEach === 'function' && !Array.isArray(src)) {
      src.forEach(function (v, k) { out[k] = v })
      return out
    }
    if (Array.isArray(src)) {
      for (let i = 0; i < src.length; i++) {
        if (src[i] && src[i].length >= 2) out[src[i][0]] = src[i][1]
      }
      return out
    }
    const keys = Object.keys(src)
    for (let i = 0; i < keys.length; i++) out[keys[i]] = src[keys[i]]
    return out
  }

  const DROP = ['authorization', 'x-api-key', 'api-key', 'host', 'origin', 'referer', 'cookie',
    'content-length', 'accept-encoding', 'connection']

  function cleanHeaders(src) {
    const obj = headersToObject(src)
    const out = {}
    const keys = Object.keys(obj)
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]
      let drop = false
      for (let j = 0; j < DROP.length; j++) {
        if (String(k).toLowerCase() === DROP[j]) { drop = true; break }
      }
      if (!drop) out[k] = obj[k]
    }
    return out
  }

  function headersFromText(text) {
    const out = {}
    const lines = String(text || '').split(/\r?\n/)
    for (let i = 0; i < lines.length; i++) {
      const at = lines[i].indexOf(':')
      if (at > 0) out[lines[i].slice(0, at).trim().toLowerCase()] = lines[i].slice(at + 1).trim()
    }
    return out
  }

  function jsonResponse(text) {
    try {
      return new w.Response(text, {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/json; charset=utf-8' }
      })
    } catch (e) {
      return null
    }
  }

  // ---------------- fetch ----------------
  function installFetch() {
    if (typeof w.fetch !== 'function' || w.fetch.__ptUnslothWrapped) return
    const inner = w.fetch

    const wrapped = function (input, init) {
      let url = ''
      try {
        url = typeof input === 'string' ? input : input && input.url ? input.url : String(input)
      } catch (e) {
        url = ''
      }
      const kind = classify(url)
      if (!kind) return inner.call(w, input, init)

      if (kind === 'models') {
        stats.modelsServed++
        return call({ path: '/v1/models' }).then(function (r) {
          const res = r.status === 200 ? jsonResponse(r.text) : null
          return res || inner.call(w, input, init)
        }, function () { return inner.call(w, input, init) })
      }

      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase()
      let body = null
      if (init && init.body != null) body = typeof init.body === 'string' ? init.body : String(init.body)
      const headers = cleanHeaders((init && init.headers) || (input && input.headers))

      stats.hijacked++
      return resolveModel()
        .then(function (model) {
          return call({
            method: method,
            path: targetPath(url),
            headers: headers,
            body: rewriteBody(body, model)
          })
        })
        .then(function (r) {
          return new w.Response(r.text, {
            status: r.status,
            statusText: r.statusText,
            headers: headersFromText(r.headers)
          })
        })
    }
    wrapped.__ptUnslothWrapped = true
    wrapped.__ptUnslothInner = inner
    w.fetch = wrapped
  }

  // ---------------- XMLHttpRequest ----------------
  // 引擎把 XMLHttpRequest 换成了 PatchedXHR，每个实例上还 shadow 了 open / send。
  // 所以这里不能再 patch 原型（会被实例上的 shadow 盖掉），只能整体包住构造器。
  function installXhr() {
    const RealXHR = w.XMLHttpRequest
    if (!RealXHR || RealXHR.__ptUnslothWrapped) return

    function WrappedXHR() {
      const xhr = new RealXHR()
      let plan = null

      function fire(type) {
        let ev = null
        try { ev = new w.Event(type) } catch (e) { ev = { type: type } }
        const handler = xhr['on' + type]
        if (typeof handler === 'function') {
          try { handler.call(xhr, ev) } catch (e) {}
        }
        try { xhr.dispatchEvent(ev) } catch (e) {}
      }

      function define(name, value) {
        try {
          Object.defineProperty(xhr, name, { configurable: true, writable: true, value: value })
        } catch (e) {}
      }

      const nativeOpen = xhr.open
      const nativeSend = xhr.send

      define('open', function (method, url) {
        const kind = classify(url)
        plan = kind ? { kind: kind, method: String(method || 'GET').toUpperCase(), url: String(url), headers: {} } : null
        if (!plan) return nativeOpen.apply(xhr, arguments)
        // 仍然调原生 open：让 readyState / 常量状态保持合法，send 时再拦
        try {
          nativeOpen.call(xhr, method, url, arguments[2] === undefined ? true : arguments[2])
        } catch (e) {}
        return undefined
      })

      define('setRequestHeader', function (name, value) {
        if (plan) {
          plan.headers[name] = value
          return undefined
        }
        return xhr.setRequestHeader.apply(xhr, arguments)
      })

      define('send', function (body) {
        if (!plan) return nativeSend.apply(xhr, arguments)
        const current = plan
        plan = null
        stats.hijacked++
        const text = body == null ? null : typeof body === 'string' ? body : String(body)

        define('readyState', 1)
        fire('readystatechange')
        fire('loadstart')

        const done = function (r) {
          const headers = headersFromText(r.headers)
          define('status', r.status)
          define('statusText', r.statusText)
          define('readyState', 4)
          define('getAllResponseHeaders', function () {
            return r.headers || ''
          })
          define('getResponseHeader', function (name) {
            return headers[String(name || '').toLowerCase()] || null
          })
          const rt = String(xhr.responseType || '')
          if (rt === 'json') {
            define('response', safeJson(r.text))
            define('responseText', r.text)
          } else {
            define('response', r.text)
            define('responseText', r.text)
          }
          fire('readystatechange')
          fire('load')
          fire('loadend')
        }

        const fail = function () {
          stats.failed++
          define('status', 0)
          define('statusText', '')
          define('readyState', 4)
          define('responseText', '')
          define('response', '')
          fire('readystatechange')
          fire('error')
          fire('loadend')
        }

        if (current.kind === 'models') {
          stats.modelsServed++
          call({ path: '/v1/models' }).then(function (r) {
            done({ status: r.status, statusText: r.statusText, headers: r.headers, text: r.text })
          }, fail)
          return undefined
        }

        resolveModel()
          .then(function (model) {
            return call({
              method: current.method,
              path: targetPath(current.url),
              headers: cleanHeaders(current.headers),
              body: rewriteBody(text, model)
            }, function (chunk) {
              define('readyState', 3)
              define('responseText', chunk)
              fire('progress')
            })
          })
          .then(done, fail)
        return undefined
      })

      return xhr
    }

    WrappedXHR.prototype = RealXHR.prototype
    const consts = ['UNSENT', 'OPENED', 'HEADERS_RECEIVED', 'LOADING', 'DONE']
    for (let i = 0; i < consts.length; i++) WrappedXHR[consts[i]] = RealXHR[consts[i]]
    WrappedXHR.__ptUnslothWrapped = true
    try {
      Object.defineProperty(w, 'XMLHttpRequest', { configurable: true, writable: true, value: WrappedXHR })
    } catch (e) {
      w.XMLHttpRequest = WrappedXHR
    }
  }

  // ---------------- 规则下发 ----------------
  function apply(next) {
    const cfgNext = next && typeof next === 'object' ? next : {}
    if (cfgNext.enabled !== undefined) enabled = cfgNext.enabled !== false
    if (cfgNext.base) BASE = String(cfgNext.base).replace(/\/+$/, '')
    if (Array.isArray(cfgNext.hosts)) HOSTS = cfgNext.hosts.slice()
    if (cfgNext.forceModel !== undefined) {
      const fm = String(cfgNext.forceModel || '')
      if (fm !== FORCE_MODEL) {
        FORCE_MODEL = fm
        currentModel = ''
      }
    }
    if (cfgNext.model) currentModel = String(cfgNext.model)
    return true
  }

  installXhr()
  installFetch()

  w.__ptUnslothInfo = function () {
    return {
      version: 1,
      enabled: enabled,
      base: BASE,
      model: FORCE_MODEL || currentModel,
      patchedFetch: !!(w.fetch && w.fetch.__ptUnslothWrapped),
      patchedXhr: !!(w.XMLHttpRequest && w.XMLHttpRequest.__ptUnslothWrapped),
      stats: stats
    }
  }

  if (config.handleName) {
    try {
      Object.defineProperty(w, config.handleName, { configurable: true, value: apply })
    } catch (e) {
      w[config.handleName] = apply
    }
  }

  // 页面里留一行可见的痕迹：出问题时能在控制台确认客户端到底装没装上。
  // 装不上时最省事的判断方式是在控制台敲 __ptUnslothInfo()。
  try {
    if (enabled) {
      w.console.log('[Unsloth] 本地模型改道已启用 → ' + BASE + '；查看状态：__ptUnslothInfo()')
    }
  } catch (e) {}

  return { ok: true, enabled: enabled, base: BASE }
}
