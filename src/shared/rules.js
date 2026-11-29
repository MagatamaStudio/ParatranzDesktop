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
  splitByRule,
  splitByRules,
  preview,
  newId
}
