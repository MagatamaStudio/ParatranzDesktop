'use strict'

// 注入到页面主世界的「本机 https → http」改写客户端。
//
// 干的活只有一件：网站把自定义模型的 Base URL 填成 https://127.0.0.1:8888 时，
// 浏览器发不出去（TLS 握手会失败），这里在请求离开页面之前把它换成 http 转出去。
//
// 明确不做的事（网站自己的自定义模型已经包了）：
//   · 不改 model 字段 —— 用户在下拉里直接填本机模型的真名
//   · 不拦截 /v1/models —— 顺着转发过去，拿到的就是本机真实列表
//   · 不注入 API Key —— 网站有独立的 Key 输入框，自己会发
//
// 和 engine.js 一样，它会被 func.toString() 序列化后重建，所以必须自包含：
// 不 require、不引用闭包外变量。
module.exports = function localModelClient(config) {
  const w = config.win || globalThis
  const cfg = config.config || {}
  let enabled = cfg.enabled !== false
  let allowLan = cfg.allowLan === true
  const stats = { rewritten: 0, failed: 0, lastPath: '' }

  // 与 src/shared/unsloth.js 的 rewriteTarget 同一套判定，test/localmodel.js 会对两边
  const LOOPBACK = ['127.0.0.1', 'localhost', '::1', '[::1]']
  const DROP = ['host', 'origin', 'referer', 'cookie', 'content-length', 'accept-encoding', 'connection']

  function isLoopback(hostname) {
    const h = String(hostname || '').toLowerCase()
    for (let i = 0; i < LOOPBACK.length; i++) if (h === LOOPBACK[i]) return true
    return false
  }

  // 私有网段：10/8、172.16/12、192.168/16。只认点分四段。
  function isPrivate(hostname) {
    const h = String(hostname || '').trim()
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
    if (!m) return false
    const a = Number(m[1]), b = Number(m[2]), c = Number(m[3]), d = Number(m[4])
    if (a > 255 || b > 255 || c > 255 || d > 255) return false
    if (d === 0 || d === 255) return false
    if (a === 10) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    return false
  }

  function normalizeHost(hostname) {
    const h = String(hostname || '').toLowerCase()
    if (h === 'localhost' || h === '127.0.0.1') return '127.0.0.1'
    if (h === '::1' || h === '[::1]') return '::1'
    return h
  }

  function parse(raw, base) {
    try {
      return base ? new w.URL(String(raw), base) : new w.URL(String(raw))
    } catch (e) {
      return null
    }
  }

  // 需要截走就返回 { host, port, path }，否则 null
  //
  // 协议不限：填 https://127.0.0.1 会 TLS 握手失败，填 http://127.0.0.1 会被判混合内容，
  // 两条路都得从页面里换通道出去。判据是「回环 + 显式端口」，
  // 开了 allowLan 再额外认私有网段。
  function rewriteTarget(raw) {
    if (!enabled) return null
    const u = parse(raw, w.location && w.location.href)
    if (!u) return null
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (!u.port) return null
    if (!isLoopback(u.hostname)) {
      if (!allowLan) return null
      if (!isPrivate(u.hostname)) return null
    }
    return {
      host: normalizeHost(u.hostname),
      port: Number(u.port),
      path: (u.pathname || '/') + (u.search || '')
    }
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

  function safeJson(text) {
    try { return JSON.parse(text) } catch (e) { return null }
  }

  // ---------------- 与主进程往返 ----------------
  const pending = {}

  function nextId() {
    return 'l' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
  }

  w.addEventListener('message', function (e) {
    const data = e.data
    if (!data || typeof data !== 'object') return
    if (data.channel !== 'pt-localmodel-response') return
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

  // ---------------- 项目与术语表 ----------------
  // 术语表要靠页面自己的登录态去拿（cookie 在主进程里不好拿），拿到了推给主进程。
  // 同一个项目只拉一次，切项目才重拉。
  let termsProject = 0
  let termsRequested = false

  function projectId() {
    try {
      const m = String(w.location && w.location.pathname || '').match(/\/projects\/(\d+)/)
      return m ? Number(m[1]) : 0
    } catch (e) {
      return 0
    }
  }

  function ensureTerms() {
    if (!enabled || !cfg.resolveNames) return
    const pid = projectId()
    if (!pid) return
    if (pid === termsProject && termsRequested) return
    termsProject = pid
    termsRequested = true
    try {
      // 走原始 fetch：这个地址不是 loopback，不会被上面的拦截命中，
      // 但显式用 inner 更保险，免得哪天规则改宽了把自己绕进去。
      const f = (typeof w.fetch === 'function' ? w.fetch : null)
      if (!f) return
      f.call(w, '/api/projects/' + pid + '/terms?pageSize=200', { credentials: 'include' })
        .then(function (r) { return r.ok ? r.json() : null })
        .then(function (j) {
          const list = Array.isArray(j) ? j : (j && j.results) || []
          const slim = list
            .filter(function (t) { return t && t.term; })
            .map(function (t) { return { term: String(t.term), translation: String(t.translation == null ? '' : t.translation) } })
          w.postMessage({ channel: 'pt-localmodel-terms', projectId: pid, terms: slim }, '*')
        })
        .catch(function () {})
    } catch (e) {}
  }
  function call(payload) {
    return new w.Promise(function (resolve, reject) {
      const id = nextId()
      pending[id] = { resolve: resolve, reject: reject }
      try {
        ensureTerms()
        w.postMessage({
          channel: 'pt-localmodel-request',
          id: id,
          method: payload.method || 'GET',
          host: payload.host,
          port: payload.port,
          path: payload.path,
          headers: payload.headers || {},
          body: payload.body == null ? null : payload.body,
          projectId: projectId()
        }, '*')
      } catch (e) {
        delete pending[id]
        reject(new Error('无法与主进程通信'))
      }
    })
  }

  function responseOf(r) {
    return new w.Response(r.text, {
      status: r.status,
      statusText: r.statusText,
      headers: headersFromText(r.headers)
    })
  }

  // ---------------- fetch ----------------
  function installFetch() {
    if (typeof w.fetch !== 'function' || w.fetch.__ptLocalModelWrapped) return
    const inner = w.fetch

    const wrapped = function (input, init) {
      let url = ''
      try {
        url = typeof input === 'string' ? input : input && input.url ? input.url : String(input)
      } catch (e) {
        url = ''
      }
      const target = rewriteTarget(url)
      if (!target) return inner.call(w, input, init)

      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase()
      let body = null
      if (init && init.body != null) body = typeof init.body === 'string' ? init.body : String(init.body)

      stats.rewritten++
      stats.lastPath = target.path

      return call({
        method: method,
        host: target.host,
        port: target.port,
        path: target.path,
        headers: cleanHeaders((init && init.headers) || (input && input.headers)),
        body: body
      }).then(responseOf, function (err) {
        stats.failed++
        // 换不成也照常走原生：让它按原来的方式失败，错误信息对用户更有用
        throw err instanceof Error ? err : new Error(String(err))
      })
    }
    wrapped.__ptLocalModelWrapped = true
    w.fetch = wrapped
  }

  // ---------------- XMLHttpRequest ----------------
  // 引擎在实例上 shadow 了 open / send，所以只能整体包构造器，patch 原型会被盖掉。
  function installXhr() {
    const RealXHR = w.XMLHttpRequest
    if (!RealXHR || RealXHR.__ptLocalModelWrapped) return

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
        const target = rewriteTarget(url)
        plan = target
          ? { method: String(method || 'GET').toUpperCase(), host: target.host, port: target.port, path: target.path, headers: {} }
          : null
        if (!plan) return nativeOpen.apply(xhr, arguments)
        // 仍然调原生 open，让 readyState 之类的内部状态保持合法；send 时才真正拦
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
        stats.rewritten++
        stats.lastPath = current.path
        const text = body == null ? null : typeof body === 'string' ? body : String(body)

        define('readyState', 1)
        fire('readystatechange')
        fire('loadstart')

        call({
          method: current.method,
          host: current.host,
          port: current.port,
          path: current.path,
          headers: cleanHeaders(current.headers),
          body: text
        }).then(function (r) {
          const headers = headersFromText(r.headers)
          define('status', r.status)
          define('statusText', r.statusText)
          define('readyState', 4)
          define('getAllResponseHeaders', function () { return r.headers || '' })
          define('getResponseHeader', function (name) {
            return headers[String(name || '').toLowerCase()] || null
          })
          if (String(xhr.responseType || '') === 'json') {
            define('response', safeJson(r.text))
            define('responseText', r.text)
          } else {
            define('response', r.text)
            define('responseText', r.text)
          }
          fire('readystatechange')
          fire('load')
          fire('loadend')
        }, function () {
          stats.failed++
          define('status', 0)
          define('statusText', '')
          define('readyState', 4)
          define('responseText', '')
          define('response', '')
          fire('readystatechange')
          fire('error')
          fire('loadend')
        })
        return undefined
      })

      return xhr
    }

    WrappedXHR.prototype = RealXHR.prototype
    const consts = ['UNSENT', 'OPENED', 'HEADERS_RECEIVED', 'LOADING', 'DONE']
    for (let i = 0; i < consts.length; i++) WrappedXHR[consts[i]] = RealXHR[consts[i]]
    WrappedXHR.__ptLocalModelWrapped = true
    try {
      Object.defineProperty(w, 'XMLHttpRequest', { configurable: true, writable: true, value: WrappedXHR })
    } catch (e) {
      w.XMLHttpRequest = WrappedXHR
    }
  }

  // ---------------- 规则下发 ----------------
  function apply(next) {
    if (next && typeof next === 'object') {
      if (next.enabled !== undefined) enabled = next.enabled !== false
      if (next.allowLan !== undefined) allowLan = next.allowLan === true
      if (next.resolveNames !== undefined) {
        const was = cfg.resolveNames === true
        cfg.resolveNames = next.resolveNames === true
        // 开关一变就得重拉一次术语表
        if (was !== cfg.resolveNames) { termsRequested = false; termsProject = 0 }
      }
    }
    return true
  }

  installXhr()
  installFetch()

  w.__ptLocalModelInfo = function () {
    return {
      version: 1,
      enabled: enabled,
      patchedFetch: !!(w.fetch && w.fetch.__ptLocalModelWrapped),
      patchedXhr: !!(w.XMLHttpRequest && w.XMLHttpRequest.__ptLocalModelWrapped),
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

  // 页面里留一行痕迹：出问题时能一眼确认装没装上
  try {
    if (enabled) {
      w.console.log('[本机模型] 发往 127.0.0.1 / localhost 的带端口请求会走主进程转 http；查看状态：__ptLocalModelInfo()')
    }
  } catch (e) {}

  return { ok: true, enabled: enabled }
}
