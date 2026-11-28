'use strict'

// 本地模型（Unsloth Studio）接入的纯逻辑：判定哪些请求该改道、怎么改、模型名怎么挑。
// 这里不碰网络也不碰 Electron，方便单测；页面里那份实现见 src/inject/unsloth.js，
// test/unsloth.js 会拿同一批样本比对两边，防止两份实现跑偏。

const DEFAULT_BASE = 'http://127.0.0.1:8888'

// 站点把 Base URL 留成云端地址时，这些域名也一并改道。用户把 Base URL 填成本机时用不上。
const DEFAULT_HOSTS = [
  'api.openai.com',
  'api.deepseek.com',
  'api.anthropic.com',
  'api.moonshot.cn',
  'dashscope.aliyuncs.com',
  'open.bigmodel.cn',
  'api.siliconflow.cn'
]

const DEFAULTS = {
  enabled: true,
  base: DEFAULT_BASE,
  apiKey: '',
  forceModel: '',
  rewriteModel: true,
  hosts: DEFAULT_HOSTS
}

const CHAT_RE = /^\/(v\d+\/)?(chat\/completions|completions|messages|responses|embeddings)\/?$/
const MODELS_RE = /^\/(v\d+\/)?models\/?$/

function trimBase(value) {
  const text = String(value == null ? '' : value).trim()
  if (!text) return DEFAULT_BASE
  return text.replace(/\/+$/, '')
}

function normalizeConfig(patch) {
  const src = patch && typeof patch === 'object' ? patch : {}
  const hosts = Array.isArray(src.hosts)
    ? src.hosts.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean)
    : DEFAULTS.hosts.slice()
  return {
    enabled: src.enabled !== false,
    base: trimBase(src.base),
    apiKey: String(src.apiKey == null ? '' : src.apiKey).trim(),
    forceModel: String(src.forceModel == null ? '' : src.forceModel).trim(),
    rewriteModel: src.rewriteModel !== false,
    hosts: hosts
  }
}

function parseUrl(raw) {
  try {
    return new URL(String(raw))
  } catch (e) {
    return null
  }
}

function basePort(base) {
  const u = parseUrl(base)
  if (!u) return '8888'
  return u.port || (u.protocol === 'https:' ? '443' : '80')
}

function isLoopback(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
}

// 'chat' | 'models' | null
function classify(rawUrl, config) {
  const cfg = normalizeConfig(config)
  const u = parseUrl(rawUrl)
  if (!u) return null
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null

  const kind = CHAT_RE.test(u.pathname) ? 'chat' : MODELS_RE.test(u.pathname) ? 'models' : null
  if (!kind) return null

  if (isLoopback(u.hostname)) {
    // 本机地址必须和配置的端口对上，免得把别的本地服务也拦下来
    const port = u.port || (u.protocol === 'https:' ? '443' : '80')
    return port === basePort(cfg.base) ? kind : null
  }
  const host = u.hostname.toLowerCase()
  for (const h of cfg.hosts) {
    if (host === h || host.endsWith('.' + h)) return kind
  }
  return null
}

// 原地址 → 真正要打的本地地址；路径缺 /v1 前缀时补上
function targetPath(rawUrl) {
  const u = parseUrl(rawUrl)
  if (!u) return '/v1/chat/completions'
  let p = u.pathname
  if (!/^\/v\d+\//.test(p)) p = '/v1' + (p.startsWith('/') ? p : '/' + p)
  return p + (u.search || '')
}

// 请求头：鉴权交给主进程，网页带来的占位 Key 一律丢掉
const DROP_HEADERS = ['authorization', 'x-api-key', 'api-key', 'host', 'origin', 'referer', 'cookie',
  'content-length', 'accept-encoding', 'connection']

function cleanHeaders(headers) {
  const out = {}
  const src = headers && typeof headers === 'object' ? headers : {}
  for (const [k, v] of Object.entries(src)) {
    if (DROP_HEADERS.indexOf(String(k).toLowerCase()) >= 0) continue
    out[k] = v
  }
  return out
}

// 只动 model 一个字段，其余（system prompt、翻译方向、stream）原样
function rewriteModel(bodyText, model) {
  if (!bodyText || !model) return { text: bodyText, changed: false, from: null }
  let parsed
  try {
    parsed = JSON.parse(bodyText)
  } catch (e) {
    return { text: bodyText, changed: false, from: null }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { text: bodyText, changed: false, from: null }
  }
  const from = parsed.model
  if (from === model) return { text: bodyText, changed: false, from: from }
  parsed.model = model
  return { text: JSON.stringify(parsed), changed: true, from: from }
}

// 从 /v1/models 或 /api/inference/loaded-models 的结果里挑当前可用的那个
function pickModel(json) {
  const list = json && Array.isArray(json.data) ? json.data : Array.isArray(json) ? json : []
  const usable = list.filter((m) => m && typeof m.id === 'string' && m.id)
  const loaded = usable.find((m) => m.loaded === true || (m.status && m.status.value === 'loaded'))
  if (loaded) return loaded.id
  const first = usable.find((m) => m.loaded !== false)
  return first ? first.id : ''
}

module.exports = {
  DEFAULT_BASE,
  DEFAULT_HOSTS,
  DEFAULTS,
  normalizeConfig,
  classify,
  targetPath,
  cleanHeaders,
  rewriteModel,
  pickModel,
  isLoopback,
  basePort
}
