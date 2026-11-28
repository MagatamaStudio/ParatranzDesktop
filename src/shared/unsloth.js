'use strict'

// 本机模型接入的判定逻辑：认出「该从页面里截走、由主进程用 http 发出去」的地址。
//
// 为什么必须截走：
//   · 填 https://127.0.0.1:8888 —— 本机模型服务是纯 HTTP，TLS 握手直接失败（EPROTO）
//   · 填 http://127.0.0.1:8888  —— https 页面上是混合内容，浏览器直接拦
//   两条路都到不了服务端，所以不管哪种写法，请求都得从页面里换条通道出去。
//
// 只管「本机 + 带端口」这一条判据：云端域名照常交给浏览器，本站自己的接口也不碰。
// 模型名、API Key、Base URL 全由网站自己的「自定义模型」负责，这里不改请求体、
// 不改响应、不动鉴权头。

const DEFAULTS = {
  enabled: false
}

function normalizeConfig(patch) {
  const src = patch && typeof patch === 'object' ? patch : {}
  return { enabled: src.enabled === true }
}

function parseUrl(raw) {
  try {
    return new URL(String(raw))
  } catch (e) {
    return null
  }
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]'
}

/**
 * 该截走的地址返回 { port, path }，否则返回 null。
 *   http://127.0.0.1:8888/v1/chat/completions   ->  { port: 8888, path: '/v1/chat/completions' }
 *   https://127.0.0.1:8888/v1/models            ->  { port: 8888, path: '/v1/models' }
 *   http://localhost:11434/v1/chat/completions  ->  { port: 11434, ... }（别的本机服务也认）
 *   https://api.deepseek.com/...                ->  null（云端照常交给浏览器）
 *   http://127.0.0.1/api/projects               ->  null（没端口，不是模型服务）
 */
function rewriteTarget(rawUrl) {
  const u = parseUrl(rawUrl)
  if (!u) return null
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (!isLoopbackHost(u.hostname)) return null
  // 显式端口是必要条件：不带端口意味着 80/443，本机模型服务不会挂在那儿，
  // 而且 www 页面里同源的相对地址也长这样，一律放行免得误伤。
  if (!u.port) return null
  return {
    port: Number(u.port),
    path: (u.pathname || '/') + (u.search || '')
  }
}

// 转发给本机时要去掉的头：host 由主进程重写，其余是浏览器专属、对本机服务没意义。
// 注意绝不丢 authorization / x-api-key —— 网站自定义模型里填的 Key 得原样送到服务端。
const DROP_HEADERS = ['host', 'origin', 'referer', 'cookie', 'content-length',
  'accept-encoding', 'connection']

function cleanHeaders(headers) {
  const out = {}
  const src = headers && typeof headers === 'object' ? headers : {}
  for (const k of Object.keys(src)) {
    if (DROP_HEADERS.indexOf(String(k).toLowerCase()) >= 0) continue
    out[k] = src[k]
  }
  return out
}

module.exports = {
  DEFAULTS,
  normalizeConfig,
  rewriteTarget,
  cleanHeaders,
  isLoopbackHost
}
