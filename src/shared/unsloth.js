'use strict'

// 本机模型接入的判定逻辑 + 复读修正。
//
// 「截走请求」这部分只认「本机 + 显式端口」一条判据：
//   · 填 https://127.0.0.1:8888 —— 本机模型服务是纯 HTTP，TLS 握手直接失败（EPROTO）
//   · 填 http://127.0.0.1:8888  —— https 页面上是混合内容，浏览器直接拦
// 两条路都到不了服务端，所以不管哪种写法，请求都得从页面里换条通道出去。
//
// 「复读修正」见文件下半部分：默认关，开了才动请求体。

const rulesMod = require('./rules')

const DEFAULTS = {
  enabled: false,
  compat: false
}

function normalizeConfig(patch) {
  const src = patch && typeof patch === 'object' ? patch : {}
  return {
    enabled: src.enabled === true,
    compat: src.compat === true,
    resolveNames: src.resolveNames === true,
    trimPunct: src.trimPunct !== false,
    keepWidth: src.keepWidth !== false,
    keepHalfPunct: src.keepHalfPunct === true,
    // 允许转发到局域网里的私有地址（手机连同一局域网上的电脑时用）。默认关
    allowLan: src.allowLan === true,
    // 规则要跟着带过来：主进程判定分段翻译时全靠它
    rules: rulesMod.normalizeRules(src.rules)
  }
}

/**
 * 把设置页表单拼成要发给主进程的补丁。
 *
 * 这里**绝不能**把「当前已存的设置」铺进来：主进程 store.updateSettings 已经会用
 * 旧值兜底，页面再铺一遍只会把用户刚勾上的值盖回去 —— 0.2.4 就是这个 bug，
 * 勾上「复读修正」提示保存成功，但勾选框立刻弹回去，重开窗口也还是没勾上。
 * 所以入参只有表单，没有 current。
 */
function buildSavePatch(form, extra) {
  const f = form && typeof form === 'object' ? form : {}
  const out = {
    enabled: f.enabled === true,
    compat: f.compat === true,
    resolveNames: f.resolveNames === true,
    trimPunct: f.trimPunct !== false,
    keepWidth: f.keepWidth !== false,
    keepHalfPunct: f.keepHalfPunct === true,
    allowLan: f.allowLan === true
  }
  const port = Number(f.port)
  if (Number.isFinite(port) && port > 0 && port < 65536) out.port = Math.floor(port)
  const more = extra && typeof extra === 'object' ? extra : {}
  for (const k of Object.keys(more)) out[k] = more[k]
  return out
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
 * 私有网段：10/8、172.16/12、192.168/16。
 *
 * 只认点分四段。169.254（自动私有地址）、100.64（运营商级 NAT）这些不算 ——
 * 它们不是「用户自己那台机器」，放进来只是白扩一圈攻击面。
 */
function isPrivateHost(hostname) {
  const h = String(hostname || '').trim()
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (!m) return false
  const a = Number(m[1])
  const b = Number(m[2])
  const c = Number(m[3])
  const d = Number(m[4])
  if (a > 255 || b > 255 || c > 255 || d > 255) return false
  // 网络地址和广播地址不是能连的主机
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

/**
 * 该截走的地址返回 { host, port, path }，否则返回 null。
 *   http://127.0.0.1:8888/v1/chat/completions   ->  { host:'127.0.0.1', port:8888, path:'/v1/chat/completions' }
 *   https://127.0.0.1:8888/v1/models            ->  { ... }
 *   http://localhost:11434/v1/chat/completions  ->  { host:'127.0.0.1', port:11434, ... }
 *   https://api.deepseek.com/...                ->  null（云端照常交给浏览器）
 *   http://127.0.0.1/api/projects               ->  null（没端口，不是模型服务）
 *
 * allowLan 打开时，私有网段（192.168.x.x 这种）也放行 —— 手机连同一局域网里
 * 电脑上的模型就走这条路。默认关。
 */
function rewriteTarget(rawUrl, allowLan) {
  const u = parseUrl(rawUrl)
  if (!u) return null
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  // 显式端口是必要条件：不带端口意味着 80/443，模型服务不会挂在那儿，
  // 而且页面里同源的相对地址也长这样，一律放行免得误伤。
  if (!u.port) return null
  if (!isLoopbackHost(u.hostname)) {
    if (allowLan !== true) return null
    if (!isPrivateHost(u.hostname)) return null
  }
  return {
    host: normalizeHost(u.hostname),
    port: Number(u.port),
    path: (u.pathname || '/') + (u.search || '')
  }
}

/**
 * 主进程侧再验一次。页面报上来的 host 不能信 —— 页面脚本可以伪造
 * postMessage，不复查的话等于把主进程变成任意地址的代理。
 */
function validateUpstreamHost(host, allowLan) {
  const h = String(host || '').trim()
  if (!h) return null
  if (isLoopbackHost(h)) return normalizeHost(h)
  if (allowLan !== true) return null
  return isPrivateHost(h) ? h : null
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

// ===========================================================================
// 复读修正
//
// 现象：Hy-MT3-7B 这类专用翻译模型，会偶尔把待译原文原样吐回来，一句都不翻。
// 站点那条请求原样打 6 次，6 次全复读。
//
// 实测定位（同一句原文各打 5 次，只改 system 长度）：
//     ≤115 字  0% 复读
//     227 字  100% 复读      ← 从这里开始崩
//    1115 字  100% 复读      ← 站点实际长度
// 温度（0 / 0.3 / 0.7 / 1.0 / 1.3）、标签前缀、流式都不是原因。
// 原因就是 system 太长：模型训练分布很窄，习惯「短指令 + 待译文本」，
// 给一大段英文元指令（里头还有 "for reference only, do not translate it" 这种句子），
// 它退化成照抄。
//
// 12 条原文 × 3 次 = 36 次，三种改法的实测结果：
//     原样                          复读 17%   标签保留 65%
//     只提 repetition_penalty=1.3   复读  0%   标签保留 42%
//     压短 system + 标签说明 + 1.3  复读  0%   标签保留 79%
// 所以三样一起做。压短时从原 system 里提取目标语言，提取不到就退回
// 「原文 + 追加一句标签说明」，不瞎猜。
// ===========================================================================

const REPETITION_PENALTY = 1.3

// 语言代码 → 给模型看的名字。写不下的直接用代码本身。
const LANG_NAMES = {
  'zh-cn': 'Simplified Chinese',
  'zh-hans': 'Simplified Chinese',
  'zh-sg': 'Simplified Chinese',
  zh: 'Chinese',
  'zh-tw': 'Traditional Chinese',
  'zh-hant': 'Traditional Chinese',
  'zh-hk': 'Traditional Chinese',
  ja: 'Japanese',
  jp: 'Japanese',
  en: 'English',
  ko: 'Korean',
  kr: 'Korean',
  fr: 'French',
  de: 'German',
  es: 'Spanish',
  ru: 'Russian',
  pt: 'Portuguese',
  it: 'Italian',
  th: 'Thai',
  vi: 'Vietnamese',
  id: 'Indonesian',
  ar: 'Arabic',
  tr: 'Turkish',
  pl: 'Polish',
  nl: 'Dutch',
  uk: 'Ukrainian'
}

function normLangCode(raw) {
  return String(raw || '').trim().toLowerCase().replace(/_/g, '-')
}

function langLabel(code) {
  const c = normLangCode(code)
  return LANG_NAMES[c] || code
}

/**
 * 从站点的 system 提示词里认出目标语言。认不出返回 ''。
 * 认得的形式（站点换措辞时按顺序试）：
 *   Target Language: zh-cn
 *   目标语言：简体中文
 *   翻译成简体中文 / 译成英文
 *   translate ... into Chinese
 */
function extractTargetLang(text) {
  const s = String(text || '')
  if (!s) return ''

  let m = s.match(/Target\s+Language\s*[:：]\s*([A-Za-z]{2,3}(?:[-_][A-Za-z]{2,4})?)/i)
  if (m) return m[1]

  m = s.match(/目标语言\s*[:：]\s*([^\n\r，。,;；]{1,20})/)
  if (m) return m[1].trim()

  m = s.match(/(?:翻译|译)(?:成|为|到)\s*([^\s，。,;；\n]{1,12})/)
  if (m) return m[1].trim()

  // 先认「into Japanese (ja)」这种带代码的写法，取括号里的 ja。
  // 放在下面那条通用规则前面，是为了让压短的结果再压一次时能还原出同一个语言代码。
  m = s.match(/\binto\s+[A-Za-z][A-Za-z ]{1,24}\(\s*([A-Za-z][A-Za-z-]{1,10})\s*\)/i)
  if (m) return m[1]

  m = s.match(/\btranslat\w*\b[^.\n]{0,60}?\binto\s+([A-Za-z][A-Za-z ]{2,24})/i)
  if (m) return m[1].trim()

  return ''
}

/**
 * 从站点的 system 提示词里把标签清单抠出来（一般是 ```["#TA"]``` 那种块）。
 * 抠不到就返回空数组，调用方别硬猜。
 */
function extractTags(text) {
  const s = String(text || '')
  const out = []
  const seen = {}
  const push = (t) => {
    const k = String(t || '').trim()
    if (!k || seen[k]) return
    seen[k] = true
    out.push(k)
  }

  // 只在「The following are tags」那一块里找 —— 整篇找会把文件名、词条 key
  // 这些同样带引号的东西也当成标签。
  // 注意不能只认 # 开头的：项目可能用 %K%P、{user}、@name@ 这种形态，
  // 漏掉它们的话模型不知道要保留，就会把 %K%P 瞎改成别的字符。
  const at = s.search(/The following are tags/i)
  // 没声明标签就返回空 —— 宁可不列，也不能把文件名当标签塞进提示词
  if (at < 0) return []

  const fence = s.indexOf('```', at)
  let region = s.slice(at)
  if (fence >= 0) {
    const end = s.indexOf('```', fence + 3)
    region = end > fence ? s.slice(fence + 3, end) : s.slice(fence + 3)
  }

  for (const m of region.matchAll(/"([^"]{1,60})"/g)) push(m[1])
  for (const m of region.matchAll(/'([^']{1,60})'/g)) push(m[1])

  // 没加引号的写法兜底：%K%P 这类控制码、{user} 这类占位符、#tag
  if (!out.length) {
    for (const m of region.matchAll(/%[A-Za-z]{1,4}%[A-Za-z]{1,4}/g)) push(m[0])
    for (const m of region.matchAll(/\{\w{1,30}\}/g)) push(m[0])
    for (const m of region.matchAll(/#[A-Za-z0-9_]{1,20}/g)) push(m[0])
  }

  return out
}

// 站点那段样板话术。压短时按行删掉这些，其余一律保留 ——
// 站点会往 system 里塞术语表（ParaTranz 有术语功能），那种东西一旦被删，
// 模型就只能自己猜译名，看起来像「记不住提示词」。
const NOISE_LINE = [
  /^You are an expert translator\b/i,
  /^Target Language\s*[:：]/i,
  /^Output the translated text\b/i,
  // 我们自己生成的那句头。没有它会破坏幂等：压短的结果再压一次，
  // 旧头会被当成「站点塞进来的内容」保留下来，提示词直接翻倍。
  /^Translate the user text into\b/i,
  /^Instructions\s*:\s*$/i,
  /^\s*-\s*(Accuracy|Context|Tone|Grammar|Readability)\s*:/i,
  /^\s*-\s*Keep Tags\s*:/i,
  /^\s*-\s*Keep or remove the spaces\b/i,
  /^The text is from the file\b/i,
  /^The text's key is\b/i,
  /^The following are tags\b/i
]

/**
 * 把站点那段提示词里已知的样板话术删掉，留下其余内容（术语表之类）。
 * 只按行删，不猜内容；认不出来的行原样保留。
 */
function stripKnownNoise(text) {
  const lines = String(text || '').split(/\r?\n/)
  const kept = []
  let inFence = false
  // 标签块是一个 ``` 围起来的数组，要整块跳过。三个阶段：
  // 0 = 没在跳；1 = 刚看到标题、等着开栅栏；2 = 栅栏里，等到闭合为止。
  // 之前只在开栅栏时清一次标志，导致块内内容全被当成正文留下。
  let tagPhase = 0

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, '')
    const trimmed = line.trim()

    if (tagPhase === 2) {
      if (trimmed.startsWith('```')) tagPhase = 0
      continue
    }
    if (tagPhase === 1) {
      if (trimmed.startsWith('```')) { tagPhase = 2; continue }
      // 没有栅栏，那这个标签块就一行，到此为止
      tagPhase = 0
      continue
    }
    if (/^The following are tags\b/i.test(trimmed)) {
      tagPhase = 1
      continue
    }

    // 术语表之类的代码块要原样留着，块内的行不做噪声匹配
    if (/^```/.test(trimmed)) {
      inFence = !inFence
      kept.push(line)
      continue
    }
    if (inFence) {
      kept.push(line)
      continue
    }

    let noise = false
    for (const re of NOISE_LINE) {
      if (re.test(trimmed)) { noise = true; break }
    }
    if (noise) continue
    kept.push(line)
  }

  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

// 「」这类源文标点要原样留着，别自作主张换成中文引号
const PUNCT_RULE = ' Keep source punctuation such as 「」 as-is.'

/**
 * 生成压短后的 system 提示词。目标语言认不出时返回 ''（表示不要压）。
 *
 * 注意第二段：站点塞进来的其它内容（术语表最要紧）会原样接在后面，
 * 不能整段丢掉 —— 那等于把站点的术语表吃了。
 */
function buildCompatSystem(original, targetCode, tags) {
  const code = String(targetCode || '').trim()
  if (!code) return ''
  const name = langLabel(code)
  const lang = name && name !== code ? name + ' (' + code + ')' : code
  const tagLine = tags && tags.length
    ? ' The text contains tags such as ' + tags.slice(0, 4).join(', ') +
      '; keep each tag exactly as written and in the same position.'
    : ' Keep any tags in the text exactly as written and in the same position.'
  const head = 'Translate the user text into ' + lang + '.' + tagLine + PUNCT_RULE +
    ' Output only the translation: no explanation, never repeat the source.'
  const rest = stripKnownNoise(original)
  return rest ? head + '\n\n' + rest : head
}

// 认不出目标语言、但确实需要修时的兜底：保留原 system，只在末尾补一句。
const TAG_HINT = '\n\nIMPORTANT: keep every tag in the text (such as #TA) exactly as written, ' +
  'in the same position. Output only the translation of the user text — never repeat the source.'

function parseBodyJson(body) {
  if (typeof body !== 'string' || !body) return null
  try {
    const j = JSON.parse(body)
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null
  } catch (e) {
    return null
  }
}

/**
 * 给一次 chat/completions 请求应用复读修正。
 *
 * 返回 { body, note }：
 *   body —— 处理后的请求体（没改动时原样返回，保证字节一致）
 *   note —— 人话描述做了什么，日志/诊断用
 *
 * 只动两处：system 提示词、repetition_penalty。用户填的模型名、待译文本、
 * 鉴权头、其余采样参数一概不碰。
 */
function applyCompat(bodyText, cfg) {
  const c = normalizeConfig(cfg)
  if (!c.compat) return { body: bodyText, note: '' }

  const json = parseBodyJson(bodyText)
  if (!json) return { body: bodyText, note: '' }
  const messages = json.messages
  if (!Array.isArray(messages) || !messages.length) return { body: bodyText, note: '' }

  const notes = []
  let sysIndex = -1
  for (let i = 0; i < messages.length; i++) {
    if (messages[i] && messages[i].role === 'system') { sysIndex = i; break }
  }

  if (sysIndex >= 0) {
    const original = String(messages[sysIndex].content || '')
    const target = extractTargetLang(original)
    const tags = extractTags(original)
    const compact = buildCompatSystem(original, target, tags)
    if (compact) {
      messages[sysIndex] = Object.assign({}, messages[sysIndex], { content: compact })
      notes.push('压短 system（目标语言 ' + target + (tags.length ? '，标签 ' + tags.join(' ') : '') + '）')
    } else if (original.length > 160) {
      // 认不出目标语言但 system 确实长，只追加不重写
      messages[sysIndex] = Object.assign({}, messages[sysIndex], { content: original + TAG_HINT })
      notes.push('system 末尾补标签说明（没认出目标语言，保持原文）')
    }
  }

  if (json.repetition_penalty !== REPETITION_PENALTY) {
    json.repetition_penalty = REPETITION_PENALTY
    notes.push('repetition_penalty=' + REPETITION_PENALTY)
  }

  if (!notes.length) return { body: bodyText, note: '' }
  return { body: JSON.stringify(json), note: notes.join('；') }
}

module.exports = {
  DEFAULTS,
  REPETITION_PENALTY,
  normalizeConfig,
  buildSavePatch,
  rewriteTarget,
  validateUpstreamHost,
  isPrivateHost,
  isLoopbackHost,
  cleanHeaders,
  isLoopbackHost,
  extractTargetLang,
  extractTags,
  stripKnownNoise,
  buildCompatSystem,
  applyCompat,
  langLabel
}
