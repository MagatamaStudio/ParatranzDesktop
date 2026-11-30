'use strict'

// 复读修正（compat）的单元测试。
//
// 这个功能会改请求体，所以每条断言都在盯「改了该改的、没动不该动的」：
// 压短 system、抬 repetition_penalty，其余（模型名、待译文本、其它采样参数）一个字不动。

const shared = require('../src/shared/unsloth')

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

// 站点真实发的那段 system（1100 字，实测复读率 100%）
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

function body(sys, user) {
  return JSON.stringify({
    model: 'Tencent-Hunyuan/Hy-MT3-7B-GGUF',
    messages: [
      { role: 'system', content: sys },
      { role: 'user', content: user }
    ],
    stream: false,
    max_tokens: 300,
    temperature: 0.7,
    top_p: 0.6
  })
}

// ---------------- 配置 ----------------
check('配置：compat 默认关', shared.normalizeConfig({}).compat, false)
check('配置：compat 能开', shared.normalizeConfig({ compat: true }).compat, true)
check('配置：compat 只要严格 true', shared.normalizeConfig({ compat: 1 }).compat, false)
check('配置：字段齐全', Object.keys(shared.normalizeConfig({})), ['enabled', 'compat', 'resolveNames', 'trimPunct', 'keepWidth', 'keepHalfPunct', 'allowLan', 'rules'])

// ---------------- 表单 → 补丁 ----------------
// 0.2.4 的 bug：页面把「已存设置」铺在新值后面，勾上复读修正再保存，
// 新值被旧值盖回去，勾选框立刻弹回来。所以这个函数只接受表单，不接受 current。
check('补丁：勾上就是 true', shared.buildSavePatch({ enabled: true, compat: true, resolveNames: false, trimPunct: true, keepWidth: true, keepHalfPunct: false, allowLan: false }),
  { enabled: true, compat: true, resolveNames: false, trimPunct: true, keepWidth: true, keepHalfPunct: false, allowLan: false })
check('补丁：取消就是 false', shared.buildSavePatch({ enabled: false, compat: false, resolveNames: false, trimPunct: true, keepWidth: true, keepHalfPunct: false, allowLan: false }),
  { enabled: false, compat: false, resolveNames: false, trimPunct: true, keepWidth: true, keepHalfPunct: false, allowLan: false })
check('补丁：只勾复读修正', shared.buildSavePatch({ enabled: false, compat: true, port: '' }),
  { enabled: false, compat: true, resolveNames: false, trimPunct: true, keepWidth: true, keepHalfPunct: false, allowLan: false })
check('补丁：端口写进去', shared.buildSavePatch({ enabled: true, compat: true, port: '11434' }),
  { enabled: true, compat: true, resolveNames: false, trimPunct: true, keepWidth: true, keepHalfPunct: false, allowLan: false, port: 11434 })
check('补丁：端口留空就不带 port', Object.keys(shared.buildSavePatch({ enabled: true, compat: true, port: '' })),
  ['enabled', 'compat', 'resolveNames', 'trimPunct', 'keepWidth', 'keepHalfPunct', 'allowLan'])
check('补丁：端口不合法就丢掉', Object.keys(shared.buildSavePatch({ enabled: true, port: '99999' })), ['enabled', 'compat', 'resolveNames', 'trimPunct', 'keepWidth', 'keepHalfPunct', 'allowLan'])
check('补丁：端口取整', shared.buildSavePatch({ port: '8888.7' }).port, 8888)
check('补丁：非布尔按 false 处理', shared.buildSavePatch({ enabled: 1, compat: 'yes' }),
  { enabled: false, compat: false, resolveNames: false, trimPunct: true, keepWidth: true, keepHalfPunct: false, allowLan: false })
check('补丁：空表单', shared.buildSavePatch({}), { enabled: false, compat: false, resolveNames: false, trimPunct: true, keepWidth: true, keepHalfPunct: false, allowLan: false })
check('补丁：undefined 不炸', shared.buildSavePatch(), { enabled: false, compat: false, resolveNames: false, trimPunct: true, keepWidth: true, keepHalfPunct: false, allowLan: false })
check('补丁：extra 能覆盖', shared.buildSavePatch({ compat: true }, { compat: false }), { enabled: false, compat: false, resolveNames: false, trimPunct: true, keepWidth: true, keepHalfPunct: false, allowLan: false })

// 关键回归：函数签名里不该有「当前设置」这个入口，否则老 bug 会以另一种写法回来
check('补丁：入参只有两位', shared.buildSavePatch.length, 2)
// ---------------- 目标语言识别 ----------------
const langCases = [
  ['Target Language: zh-cn', 'zh-cn'],
  ['Target Language: zh-CN', 'zh-CN'],
  ['Target Language: ja', 'ja'],
  ['Target Language: zh_TW', 'zh_TW'],
  ['目标语言：简体中文', '简体中文'],
  ['请翻译成简体中文', '简体中文'],
  ['请把它译为英文', '英文'],
  ['Translate all messages into Chinese.', 'Chinese'],
  ['没有语言信息的提示词', '']
]
for (const [input, want] of langCases) {
  check('认出目标语言 ' + JSON.stringify(input.slice(0, 28)), shared.extractTargetLang(input), want)
}
check('语言代码 → 名字 zh-cn', shared.langLabel('zh-cn'), 'Simplified Chinese')
check('语言代码 → 名字 zh-tw', shared.langLabel('zh-tw'), 'Traditional Chinese')
check('语言代码 → 名字 ja', shared.langLabel('ja'), 'Japanese')
check('不认识的语言原样返回', shared.langLabel('xx-yy'), 'xx-yy')

// ---------------- 标签识别 ----------------
check('从站点的块里认出标签', shared.extractTags(SITE_SYS), ['#TA'])
check('多个标签', shared.extractTags('The following are tags:\n```\n[ \"#A\", \"#B\" ]\n```'), ['#A', '#B'])
check('重复标签去重', shared.extractTags('The following are tags:\n```\n[ \"#X\", \"#X\" ]\n```'), ['#X'])
check('没有标签返回空', shared.extractTags('凭这个提示词里没有标签'), [])

// 非 # 开头的标签也必须认出来 —— 漏掉的话模型不知道 %K%P 要保留，
// 会把它瞎改成别的字符（实测就出现过 %K%P 被换成「）
check('认出 %K%P 形态的标签', shared.extractTags('The following are tags:\n```\n[ \"%K%P\" ]\n```'), ['%K%P'])
check('认出 {user} 形态的标签', shared.extractTags('The following are tags:\n```\n[ \"{user}\" ]\n```'), ['{user}'])
check('多个混合标签', shared.extractTags('The following are tags:\n```\n[ \"%K%P\", \"{user}\" ]\n```'), ['%K%P', '{user}'])
check('没声明标签就返回空', shared.extractTags('The text is from the file \"a.txt\".'), [])
// 压短时要把认出来的标签写进提示词，否则等于没认
const withTag = shared.buildCompatSystem('The following are tags:\n```\n[ \"%K%P\" ]\n```\nTarget Language: zh-cn', 'zh-cn', shared.extractTags('The following are tags:\n```\n[ \"%K%P\" ]\n```'))
ok('压短后提示词里点名了 %K%P', withTag.indexOf('%K%P') >= 0, withTag)
// ---------------- 压短后的提示词 ----------------
const compact = shared.buildCompatSystem(SITE_SYS, 'zh-cn', ['#TA'])
ok('压短：远短于原文', compact.length < 300, compact.length)
ok('压短：带目标语言', /Simplified Chinese \(zh-cn\)/.test(compact), compact)
ok('压短：带标签', /#TA/.test(compact), compact)
ok('压短：要求只输出译文', /only the translation/i.test(compact), compact)
check('压短：没有目标语言就不压', shared.buildCompatSystem(SITE_SYS, '', ['#TA']), '')

// ---------------- 术语表必须活下来 ----------------
// 站点会往 system 里塞术语表（ParaTranz 有术语功能）。压缩如果整段替换，
// 术语就被吃了，模型只能自己猜译名 —— 看起来像「记不住提示词」。
const SYS_WITH_GLOSSARY = SITE_SYS + `

The following are terms, translate them exactly as given:
\`\`\`
アルドラ -> 阿尔德拉
レシピ -> 配方
\`\`\``

const withG = shared.buildCompatSystem(SYS_WITH_GLOSSARY, 'zh-cn', ['#TA'])
ok('术语表：源词保留', /アルドラ/.test(withG), withG)
ok('术语表：译词保留', /阿尔德拉/.test(withG), withG)
ok('术语表：第二条也保留', /レシピ/.test(withG) && /配方/.test(withG), withG)
ok('术语表：代码块围栏还在', /```/.test(withG), withG)
ok('术语表：样板话术仍被清掉', !/expert translator|for reference only|Accuracy/.test(withG), withG)
ok('术语表：标签块整块不算正文（没有残留 "#TA" 数组）', !/"#TA"/.test(withG), withG)

// 只删已知样板，认不出来的内容一律保留 —— 宁可留长，不能吃数据
const unknown = 'Custom instruction the site might add later: use 敬体.'
ok('未知内容保留', /use 敬体/.test(shared.stripKnownNoise(unknown)), shared.stripKnownNoise(unknown))
check('纯噪声会被清空', shared.stripKnownNoise('You are an expert translator.\n\nTarget Language: ja'), '')
check('空字符串不炸', shared.stripKnownNoise(''), '')
check('undefined 不炸', shared.stripKnownNoise(undefined), '')

// 没有术语表的普通提示词，压完不能变长太多
ok('无术语表时仍然很短', compact.length < 300, compact.length)

// ---------------- applyCompat 主流程 ----------------
const rawBody = body(SITE_SYS, USER_TEXT)

// 关着的时候必须一个字节都不动
const off = shared.applyCompat(rawBody, { enabled: true, compat: false })
ok('compat 关：请求体字节不变', off.body === rawBody)
check('compat 关：没有说明', off.note, '')

const on = shared.applyCompat(rawBody, { enabled: true, compat: true, resolveNames: false, trimPunct: true, keepWidth: true, keepHalfPunct: false, allowLan: false })
const onJson = JSON.parse(on.body)
ok('compat 开：请求体变了', on.body !== rawBody)
ok('compat 开：system 被压短', onJson.messages[0].content.length < 300, onJson.messages[0].content.length)
ok('compat 开：system 里带目标语言', /Simplified Chinese/.test(onJson.messages[0].content))
ok('compat 开：system 里带标签说明', /#TA/.test(onJson.messages[0].content))
check('compat 开：repetition_penalty', onJson.repetition_penalty, shared.REPETITION_PENALTY)
check('compat 开：repetition_penalty 是 1.3', shared.REPETITION_PENALTY, 1.3)
ok('compat 开：有改写说明', on.note.length > 0, on.note)

// 不该动的东西一个都不能动
check('compat 开：模型名不变', onJson.model, 'Tencent-Hunyuan/Hy-MT3-7B-GGUF')
check('compat 开：待译文本不变（含换行和标签）', onJson.messages[1].content, USER_TEXT)
check('compat 开：user 的 role 不变', onJson.messages[1].role, 'user')
check('compat 开：stream 不变', onJson.stream, false)
check('compat 开：max_tokens 不变', onJson.max_tokens, 300)
check('compat 开：temperature 不变', onJson.temperature, 0.7)
check('compat 开：top_p 不变', onJson.top_p, 0.6)
check('compat 开：消息条数不变', onJson.messages.length, 2)

// ---------------- 边界 ----------------
// 没有 system：只加 penalty，不凭空插一条
const noSys = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'こんにちは' }], max_tokens: 50 })
const noSysOut = JSON.parse(shared.applyCompat(noSys, { compat: true }).body)
check('没有 system：消息条数不变', noSysOut.messages.length, 1)
check('没有 system：还是只加了 penalty', noSysOut.repetition_penalty, 1.3)
check('没有 system：user 内容不变', noSysOut.messages[0].content, 'こんにちは')

// 认不出目标语言但 system 很长：只追加说明，不重写
const vague = 'A'.repeat(400)
const vagueOut = shared.applyCompat(body(vague, 'x'), { compat: true })
const vagueJson = JSON.parse(vagueOut.body)
ok('认不出语言：保留原 system 开头', vagueJson.messages[0].content.startsWith('AAAA'))
ok('认不出语言：末尾追加了标签说明', /keep every tag/i.test(vagueJson.messages[0].content))
ok('认不出语言：说明里点名了原因', /目标语言/.test(vagueOut.note), vagueOut.note)

// 认不出语言、system 又短：别动它，只加 penalty
const shortVague = 'just a short note'
const shortOut = shared.applyCompat(body(shortVague, 'x'), { compat: true })
const shortJson = JSON.parse(shortOut.body)
check('短且认不出：system 原样保留', shortJson.messages[0].content, shortVague)
check('短且认不出：还是加了 penalty', shortJson.repetition_penalty, 1.3)

// 坏 JSON / 非对象 / 没有 messages：一律原样返回
check('坏 JSON 原样返回', shared.applyCompat('{not json', { compat: true }).body, '{not json')
check('JSON 数组原样返回', shared.applyCompat('[1,2]', { compat: true }).body, '[1,2]')
const noMsgs = JSON.stringify({ model: 'm', input: 'x' })
check('没有 messages 原样返回', shared.applyCompat(noMsgs, { compat: true }).body, noMsgs)
check('空字符串原样返回', shared.applyCompat('', { compat: true }).body, '')

// 已经是 1.3 的话不该重复记一笔
const already = JSON.stringify({
  model: 'm',
  messages: [{ role: 'system', content: 'Target Language: ja' }, { role: 'user', content: 'x' }],
  repetition_penalty: 1.3
})
const again = shared.applyCompat(already, { compat: true })
const againJson = JSON.parse(again.body)
  check('已压短过的再跑一次：penalty 仍是 1.3', againJson.repetition_penalty, 1.3)
  // 幂等要真验证：把压短的结果再喂回去，两次输出必须一模一样。
  // 原来写的是「长度 < 200」，文案一调就失灵，等于没测。
  const twice = shared.applyCompat(again.body, { compat: true })
  check('压短结果再压一次：字节不变', twice.body, again.body)
  const twiceJson = JSON.parse(twice.body)
  check('压短结果再压一次：system 不增长',
    twiceJson.messages[0].content.length, againJson.messages[0].content.length)
  check('压短结果再压一次：没追加兜底说明',
    /IMPORTANT: keep every tag/i.test(twiceJson.messages[0].content), false)

// 其它语言也能压
const jaBody = body('Target Language: ja\n\n' + 'x'.repeat(300), 'こんにちは')
const jaJson = JSON.parse(shared.applyCompat(jaBody, { compat: true }).body)
ok('日文目标也能压短', /Japanese \(ja\)/.test(jaJson.messages[0].content), jaJson.messages[0].content)

console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
process.exit(failed ? 1 : 0)
