'use strict'

// 翻译范围规则：决定一条词条里哪些字送给模型、哪些原样保留。
//
// 约定：**第 1 个捕获组就是要翻译的部分**，捕获组以外的字符一律原样保留。
// 例：「([^」]*)」 作用在
//        0000ABCD,64,【角色】「サンプル」%K%P
//      会拆成
//        保留  0000ABCD,64,【角色】「
//        送翻  そうだな
//        保留  」%K%P
//      前缀、说话人、引号、控制码全在捕获组外面，模型碰不到，也就改不坏。
//
// 多条规则按数组顺序试，**第一条命中的生效**。这样规则之间不会互相打架，
// 优先级也一目了然（排在上面的就是更具体的）。

const MAX_PATTERN_LEN = 500
const MAX_RULES = 20

function newId() {
  return 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
}

/**
 * 把设置里读到的东西归一化。
 * 只接受 { id, pattern, enabled } 三个字段，别的都丢掉 ——
 * 这堆东西要落盘、要跨版本升级，字段越少越不容易出岔子。
 */
function normalizeRules(raw) {
  const list = Array.isArray(raw) ? raw : []
  const out = []
  for (const item of list.slice(0, MAX_RULES)) {
    if (!item || typeof item !== 'object') continue
    const pattern = String(item.pattern == null ? '' : item.pattern).trim()
    if (pattern.length > MAX_PATTERN_LEN) continue
    // 空正则也留着：设置页「新增规则」先给个空行让人填，
    // 这一行得能存下去，否则刚点出来就被吞了。切分时会跳过空规则。
    out.push({
      id: String(item.id || newId()),
      pattern: pattern,
      enabled: item.enabled !== false
    })
  }
  return out
}

/**
 * 编译一条规则。返回 { re, hasGroup } 或 { error }。
 * 用户手写的正则可能写错，也可能写出灾难性回溯的东西，
 * 这里只能挡住语法错误，回溯要靠调用方限制输入长度。
 */
function compileRule(pattern) {
  const src = String(pattern || '')
  if (!src) return { error: '正则为空' }
  if (src.length > MAX_PATTERN_LEN) return { error: '正则太长' }
  let re
  try {
    re = new RegExp(src, 'g')
  } catch (e) {
    return { error: '正则有语法错误：' + (e && e.message ? e.message : e) }
  }
  return { re: re, hasGroup: re.source.indexOf('(') >= 0 }
}

// 全角字母数字。只处理这一小类：标点实测本来就是保住的，
// 出问题的是 第１２３話 → 第123话 这种。
const FW_ALNUM = /[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/
const HW_ALNUM = /[0-9A-Za-z]/
const FW_OFFSET = 0xFEE0

function toHalfWidth(ch) {
  return String.fromCharCode(ch.charCodeAt(0) - FW_OFFSET)
}
function toFullWidth(ch) {
  return String.fromCharCode(ch.charCodeAt(0) + FW_OFFSET)
}

// 按形状认机器标记 —— 不依赖站点提示词的措辞。
// 这些形状来自 ParaTranz 项目 tagRules 里常见的几种：
//   %K%P / %K%N、%d1、%{0}a、{user}、@name@、<b>、字面 \n、#TA
// 之前只靠「The following are tags」那一段去读清单，站点措辞一变就完全失效 ——
// 表现为 %K%P 照样被模型改成别的符号。
const SHAPE_TAGS = [
  /%[A-Z]%[A-Z]/g,
  /%[ds]?\d/g,
  /%\{\d\}[a-z]/g,
  /\{\w{1,30}\}/g,
  /@[\w.]{1,40}?@/g,
  /<[^<>\n]{1,40}>/g,
  /\\n/g,
  /#[A-Za-z][A-Za-z0-9_]{1,20}/g
]

/** 从文本里按形状找出所有机器标记（去重）。 */
function findShapeTags(text) {
  const src = String(text == null ? '' : text)
  const found = []
  const seen = {}
  for (const re of SHAPE_TAGS) {
    re.lastIndex = 0
    let m = re.exec(src)
    let guard = 0
    while (m !== null && guard++ < 200) {
      if (m[0] && !seen[m[0]]) { seen[m[0]] = true; found.push(m[0]) }
      if (m[0].length === 0) re.lastIndex++
      m = re.exec(src)
    }
  }
  return found
}
function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 把标签（站点 system 提示词里列出来的那些，比如 %K%P、{user}）从待翻文本里拆出来，
 * 标成「不翻译」。
 *
 * 为什么必须这么干：%K%P 在提示词里被点名要求保留，模型仍然会时不时改成
 * |%K%||%P| 或者吃掉一半 —— 实测靠提示词守不住。这些是机器要读的标记，
 * 一旦被改，游戏里就会显示错或者直接崩。留在捕获区外面最省事。
 */
function protectTags(text, tags) {
  const src = String(text == null ? '' : text)
  // 站点声明的标签 + 按形状认出来的，合并去重。
  // 形状识别是兜底：站点措辞一变，声明清单就可能是空的。
  const all = (Array.isArray(tags) ? tags : []).map((t) => String(t || ''))
    .concat(findShapeTags(src))
  const uniq = []
  const seenTag = {}
  for (const t of all) {
    if (!t || seenTag[t]) continue
    seenTag[t] = true
    uniq.push(t)
  }
  const list = uniq.sort((a, b) => b.length - a.length)
  if (!list.length) return [{ text: src, translate: true }]

  let re
  try {
    re = new RegExp(list.map(escapeRe).join('|'), 'g')
  } catch (e) {
    return [{ text: src, translate: true }]
  }

  const out = []
  let last = 0
  let guard = 0
  let m = re.exec(src)
  while (m !== null && guard++ < 500) {
    if (m.index > last) out.push({ text: src.slice(last, m.index), translate: true })
    out.push({ text: m[0], translate: false })
    last = m.index + m[0].length
    if (m[0].length === 0) {
      if (last >= src.length) break
      re.lastIndex = last + 1
    }
    m = re.exec(src)
  }
  if (last < src.length) out.push({ text: src.slice(last), translate: true })
  return out.length ? out : [{ text: src, translate: true }]
}

/**
 * 先按用户规则圈出可翻区，再把每个可翻区里的标签拆出来。
 * 返回 { matched, ruleId, segments } —— segments 拼起来等于原文。
 */
function splitWithTags(text, ruleList, tags) {
  const base = splitByRules(text, ruleList)
  const out = []
  for (const seg of base.segments) {
    if (!seg.translate) { out.push(seg); continue }
    for (const sub of protectTags(seg.text, tags)) out.push(sub)
  }
  return { matched: base.matched, ruleId: base.ruleId, error: base.error || null, segments: out }
}
// 半角标点 → 全角标点的映射。只收「宽度」意义上成对的那些，
// 另加两个习惯用法（。↔. 、 、↔,），它们在中文里也常跟源文宽度走。
const PUNCT_PAIRS = [
  ['!', '\uFF01'], ['?', '\uFF1F'], [',', '\uFF0C'], ['.', '\uFF0E'],
  [':', '\uFF1A'], [';', '\uFF1B'], ['(', '\uFF08'], [')', '\uFF09'],
  ['[', '\uFF3B'], [']', '\uFF3D'], ['~', '\uFF5E'], ['&', '\uFF06'],
  ['.', '\u3002'], [',', '\u3001']
]

/**
 * 反向宽度对齐：源文用半角标点，译文也别升成全角。
 *
 * 实测（temperature=0）：待って! → 等等！、本当? → 真的吗？、そうか, → 这样啊，
 * 5 个样本里 4 个被系统性升级。中文排版里全角是常规写法，所以这个开关默认关 ——
 * 要严格跟源文宽度时再打开。
 *
 * 判定很保守：只有当源文确实用了这个半角符号、且**没**用过它的全角形态时才转换。
 */
function matchHalfPunct(source, output) {
  const src = String(source == null ? '' : source)
  const out = String(output == null ? '' : output)
  if (!out) return out

  const halfInSrc = new Set()
  const fullInSrc = new Set()
  for (const ch of src) {
    const code = ch.charCodeAt(0)
    if (code >= 0x21 && code <= 0x7E) halfInSrc.add(ch)
    else if (code >= 0xFF01 && code <= 0xFF5E) fullInSrc.add(ch)
    else if (ch === '\u3002' || ch === '\u3001') fullInSrc.add(ch)
  }
  if (!halfInSrc.size) return out

  const back = new Map()
  for (const [half, full] of PUNCT_PAIRS) {
    if (halfInSrc.has(half) && !fullInSrc.has(full)) back.set(full, half)
  }
  if (!back.size) return out

  let res = ''
  for (const ch of out) res += back.has(ch) ? back.get(ch) : ch
  return res
}

/**
 * 宽度对齐：源文里用全角写的字母数字，译文里也保持全角。
 *
 * 实测（temperature=0）：全角标点 ！？、。：（） 模型本来就保得住，
 * 但全角字母数字会被规范成半角 —— 第１２３話 会变成 第123话。
 * 固定宽度文本框里这一改会错位，所以按「源文出现过这个全角字符」逐个还原。
 *
 * 只做全角方向：半角源文被译成全角（中文排版更常见）不往回改，
 * 那种情况下改回去反而更别扭。
 */
function matchCharWidth(source, output) {
  const src = String(source == null ? '' : source)
  let out = String(output == null ? '' : output)
  if (!out) return out

  // 破折号：日文用 U+2015（―），中文用 U+2014（—），模型会换掉。
  // 源文用的是哪种，译文就还原成哪种 —— 「%K%P 前面多个 ——」就是这个。
  // 必须放在下面 fw 判空之前，否则源文没有全角字母数字时这段根本不执行。
  const hasJpDash = src.indexOf(String.fromCharCode(0x2015)) >= 0
  const hasCnDash = src.indexOf(String.fromCharCode(0x2014)) >= 0
  if (hasJpDash && !hasCnDash) out = out.split(String.fromCharCode(0x2014)).join(String.fromCharCode(0x2015))
  else if (hasCnDash && !hasJpDash) out = out.split(String.fromCharCode(0x2015)).join(String.fromCharCode(0x2014))

  const fw = new Set()
  for (const ch of src) if (FW_ALNUM.test(ch)) fw.add(ch)
  if (!fw.size) return out

  // 按连续字母数字整段判断：整段都能在源文里找到全角对应才整段转，
  // 否则整段不动。逐个字符转会出现 第１２話 → 第１3话 这种半截全角，
  // 比全半角不一致更难看。
  // 破折号：日文用 ―(U+2015)，中文用 —(U+2014)，模型会换掉。
  // 源文用的是哪种，译文就还原成哪种 —— 用户报的「%K%P 前面多个 ——」就是这个。
  let body = out
  const hasJp = src.indexOf('\u2015') >= 0
  const hasCn = src.indexOf('\u2014') >= 0
  if (hasJp && !hasCn) body = body.replace(/\u2014/g, '\u2015')
  else if (hasCn && !hasJp) body = body.replace(/\u2015/g, '\u2014')
  if (body !== out) out = body

  return out.replace(/[0-9A-Za-z]+/g, (run) => {
    for (const ch of run) {
      if (!fw.has(toFullWidth(ch))) return run
    }
    let r = ''
    for (const ch of run) r += toFullWidth(ch)
    return r
  })
}
// 结尾标点。中文句号、感叹、问号、省略号都算，英文半角也认 ——
// 用户可能填半角，模型也可能吐半角。
const END_PUNCT = /[。．.！!？?…]+$/

/**
 * 对齐结尾标点：源文没有结尾标点时，把译文多出来的那个去掉。
 *
 * 实测（temperature=0，12 条样本）：源文本来有 。！？… 的时候模型基本不动，
 * 6 条「源文无结尾标点」的样本全被模型自作主张补了一个。
 * 加「不要增删标点」这类指令没用（6→5，几乎没变），所以只能后处理。
 */
function matchEndPunctuation(source, output) {
  const src = String(source == null ? '' : source)
  const out = String(output == null ? '' : output)
  if (!out) return out
  if (END_PUNCT.test(src.trim())) return out
  const trimmed = out.replace(END_PUNCT, '')
  // 整段只有标点的话别把内容清空
  return trimmed.trim() === '' ? out : trimmed
}

/**
 * 把人名换成术语表里的译名：只动 `【...】` 里的字，别的不管。
 * 换完之后这些名字就落在捕获组外面（保留区），模型看不到、也改不坏。
 */
function substituteNames(text, termMap) {
  const map = termMap instanceof Map ? termMap : new Map()
  if (!map.size) return String(text == null ? '' : text)
  return String(text).replace(/【([^】]*)】/g, (whole, inner) => {
    const key = String(inner).trim()
    const hit = map.get(key)
    if (hit === undefined || hit === '') return whole
    return '【' + hit + '】'
  })
}

/**
 * 用一条规则切分文本。
 *
 * 返回 { matched, segments }：
 *   segments 是 [{ text, translate }] 的数组，拼起来等于原文。
 *   第 1 个捕获组有内容时送翻，其余一律 false。
 *   规则没有捕获组时，整个匹配送翻（写成 `【[^】]*】` 这种就是要整体翻）。
 */
function splitByRule(text, pattern) {
  const src = String(text == null ? '' : text)
  const compiled = compileRule(pattern)
  if (compiled.error) return { matched: false, segments: [{ text: src, translate: false }], error: compiled.error }

  const re = compiled.re
  const segments = []
  let last = 0
  let matched = false
  let guard = 0

  let m = re.exec(src)
  while (m !== null && guard++ < 500) {
    matched = true
    const whole = m[0]
    const at = m.index
    if (at > last) segments.push({ text: src.slice(last, at), translate: false })

    // 有捕获组就只送第 1 组，没有就把整个匹配送翻
    const target = m.length > 1 ? m[1] : whole
    if (target == null || target === '') {
      segments.push({ text: whole, translate: false })
    } else if (m.length > 1) {
      const inner = whole.indexOf(target)
      if (inner > 0) {
        segments.push({ text: whole.slice(0, inner), translate: false })
        segments.push({ text: target, translate: true })
        segments.push({ text: whole.slice(inner + target.length), translate: false })
      } else {
        // 组内容不在匹配里（用了前瞻之类），退化成整段送翻
        segments.push({ text: whole, translate: true })
      }
    } else {
      segments.push({ text: whole, translate: true })
    }

    last = at + whole.length
    // 零宽匹配会让 last 不前进，手工推进一格免得死循环
    if (whole.length === 0) {
      if (last >= src.length) break
      segments.push({ text: src[last], translate: false })
      last += 1
      re.lastIndex = last
    }
    m = re.exec(src)
  }

  if (!matched) return { matched: false, segments: [{ text: src, translate: false }] }
  if (last < src.length) segments.push({ text: src.slice(last), translate: false })
  return { matched: true, segments: segments }
}

/**
 * 按规则列表切分：第一条命中的生效，都不命中就整句送翻。
 *
 * 返回 { ruleId, matched, segments, error }
 *   matched = false 时 segments 只有一段且 translate = true（整句翻）。
 */
function splitByRules(text, rules) {
  // 空正则的行是「刚新增还没填」，跳过；但也别因为它enabled就报错。
  const list = normalizeRules(rules).filter((r) => r.enabled && r.pattern)
  const src = String(text == null ? '' : text)

  for (const rule of list) {
    const res = splitByRule(src, rule.pattern)
    if (res.error) return { ruleId: rule.id, matched: false, segments: [{ text: src, translate: true }], error: res.error }
    if (res.matched) {
      // 命中但没有任何可翻内容（比如整条都在捕获组外）时仍然算命中，
      // 由调用方决定要不要跳过 —— 这里如实返回。
      return { ruleId: rule.id, matched: true, segments: res.segments }
    }
  }
  return { ruleId: null, matched: false, segments: [{ text: src, translate: true }] }
}

/**
 * 预览用：把切分结果整理成好显示的形态。
 * 合并相邻的同类片段，并把术语命中情况算出来（术语表传进来，可空）。
 */
function preview(text, rules, terms) {
  const res = splitByRules(text, rules)
  const termMap = new Map()
  for (const t of (Array.isArray(terms) ? terms : [])) {
    if (t && t.term) termMap.set(String(t.term), String(t.translation == null ? '' : t.translation))
  }

  const merged = []
  for (const seg of res.segments) {
    const prev = merged[merged.length - 1]
    if (prev && prev.translate === seg.translate) prev.text += seg.text
    else merged.push({ text: seg.text, translate: seg.translate })
  }

  const rows = merged.map((seg) => {
    const row = { text: seg.text, translate: seg.translate }
    if (termMap.has(seg.text.trim())) {
      row.term = seg.text.trim()
      row.termTranslation = termMap.get(seg.text.trim())
    }
    return row
  })

  return {
    matched: res.matched,
    ruleId: res.ruleId,
    error: res.error || null,
    rows: rows,
    toTranslate: merged.filter((s) => s.translate).map((s) => s.text).join('')
  }
}

module.exports = {
  MAX_PATTERN_LEN,
  MAX_RULES,
  normalizeRules,
  compileRule,
  substituteNames,
  matchEndPunctuation,
  matchCharWidth,
  matchHalfPunct,
  protectTags,
  findShapeTags,
  SHAPE_TAGS,
  splitWithTags,
  END_PUNCT,
  splitByRule,
  splitByRules,
  preview,
  newId
}
