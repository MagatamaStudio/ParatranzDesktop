'use strict'

// 翻译范围规则的单元测试。
//
// 核心不变量：切分出来的段落拼回去必须**逐字节等于原文**。
// 一旦拼接能丢字或加字，译文回填就会错位，这类 bug 在界面上看不出来。

const rules = require('../src/shared/rules')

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

const join = (segs) => segs.map((s) => s.text).join('')

// ---------------- 归一化 ----------------
check('归一化：空数组', rules.normalizeRules([]), [])
check('归一化：非数组', rules.normalizeRules('x'), [])
check('归一化：补 id', rules.normalizeRules([{ pattern: 'a' }])[0].pattern, 'a')
ok('归一化：自动生成 id', /^r/.test(rules.normalizeRules([{ pattern: 'a' }])[0].id))
check('归一化：默认启用', rules.normalizeRules([{ pattern: 'a' }])[0].enabled, true)
check('归一化：显式关闭', rules.normalizeRules([{ pattern: 'a', enabled: false }])[0].enabled, false)
check('归一化：丢掉多余字段', Object.keys(rules.normalizeRules([{ pattern: 'a', foo: 1 }])[0]), ['id', 'pattern', 'enabled'])
// 空正则要留着 —— 设置页「新增规则」先给空行让人填
check('归一化：空正则保留', rules.normalizeRules([{ pattern: '' }]).length, 1)
check('归一化：丢掉非对象', rules.normalizeRules([null, 1, 'x']).length, 0)
check('归一化：超长正则丢掉', rules.normalizeRules([{ pattern: 'a'.repeat(600) }]).length, 0)
ok('归一化：条数上有上限', rules.normalizeRules(Array.from({ length: 50 }, (_, i) => ({ pattern: 'a' + i }))).length <= rules.MAX_RULES)

// ---------------- 结尾标点对齐 ----------------
// 实测：源文本来有 。！？… 时模型基本不动；源文没有时模型会自己补一个。
// 指令改不动（6/12 → 5/12），只能后处理。
check('无标点源文：去掉模型补的句号', rules.matchEndPunctuation('そうか', '这样啊。'), '这样啊')
check('无标点源文：去掉补的感叹号', rules.matchEndPunctuation('行くぞ', '走吧！'), '走吧')
check('无标点源文：去掉补的问号', rules.matchEndPunctuation('本当', '真的吗？'), '真的吗')
check('无标点源文：去掉补的省略号', rules.matchEndPunctuation('でも', '可是……'), '可是')
check('无标点源文：去掉半角句号', rules.matchEndPunctuation('はい', '好的.'), '好的')
check('有句号源文：不动', rules.matchEndPunctuation('そうか。', '这样啊。'), '这样啊。')
check('有感叹源文：不动', rules.matchEndPunctuation('待って！', '等等！'), '等等！')
check('有问号源文：不动', rules.matchEndPunctuation('本当？', '真的吗？'), '真的吗？')
check('有省略源文：不动', rules.matchEndPunctuation('でも……', '可是……'), '可是……')
check('源文有标点但译文没有：也不强加', rules.matchEndPunctuation('そうか。', '这样啊'), '这样啊')
check('空译文不炸', rules.matchEndPunctuation('そうか', ''), '')
check('空源文按无标点处理', rules.matchEndPunctuation('', '这样啊。'), '这样啊')
check('整段只有标点：别清空', rules.matchEndPunctuation('そうか', '。'), '。')
check('译文没标点：原样返回', rules.matchEndPunctuation('そうか', '这样啊'), '这样啊')
// ---------------- 全角字符保持 ----------------
// 实测：全角标点模型本来就保得住；全角字母数字会被规范成半角（第１２３話 → 第123话）。
check('全角数字还原', rules.matchCharWidth('第１２３話', '第123话'), '第１２３话')
check('全角拉丁还原', rules.matchCharWidth('ＡＢＣです', 'ABCです。'), 'ＡＢＣです。')
check('全角与半角混排逐段判断', rules.matchCharWidth('アイテムＡを３個', 'アイテムA3个'), 'アイテムＡ３个')
check('源文半角不动', rules.matchCharWidth('第123話', '第123话'), '第123话')
check('源文无字母数字不动', rules.matchCharWidth('そうか', '这样啊'), '这样啊')
// 整段都得对得上才转，避免 第１２話 → 第１3话 这种半截全角
check('译文比源文多一位：整段不转', rules.matchCharWidth('第１２話', '第13话'), '第13话')
check('空译文不炸', rules.matchCharWidth('第１２３話', ''), '')
check('空源文不炸', rules.matchCharWidth('', '第123话'), '第123话')
// ---------------- 半角标点保持 ----------------
// 实测：待って! → 等等！、本当? → 真的吗？ —— 5 个样本 4 个被升成全角。
check('半角感叹保持', rules.matchHalfPunct('待って!', '等等！'), '等等!')
check('半角问号保持', rules.matchHalfPunct('本当?', '真的吗？'), '真的吗?')
check('半角句点保持', rules.matchHalfPunct('はい.', '是的。'), '是的.')
check('半角逗号保持', rules.matchHalfPunct('そうか, わかった', '这样啊，明白了'), '这样啊,明白了')
check('半角括号保持', rules.matchHalfPunct('(笑)', '（笑）'), '(笑)')
// 源文本来就是全角：不许往回改
check('全角源文不动', rules.matchHalfPunct('待って！', '等等！'), '等等！')
check('全角句号源文不动', rules.matchHalfPunct('そうか。', '这样啊。'), '这样啊。')
// 源文没有任何半角标点：不动
check('无半角源文不动', rules.matchHalfPunct('そうか', '这样啊'), '这样啊')
check('空源文不动', rules.matchHalfPunct('', '等等！'), '等等！')
check('空译文不炸', rules.matchHalfPunct('待って!', ''), '')
// ---------------- 标签保护 ----------------
// %K%P 靠提示词守不住，实测会被改成 |%K%||%P| 或吃掉一半。
// 只能把它从送翻文本里拆出去。
check('末尾标签被拆出', rules.protectTags('そうか%K%P', ['%K%P']),
  [{ text: 'そうか', translate: true }, { text: '%K%P', translate: false }])
check('中间标签被拆出', rules.protectTags('A%K%PB', ['%K%P']).map((s) => (s.translate ? 'T' : 'K')), ['T', 'K', 'T'])
check('多个标签', rules.protectTags('A%K%P B%P%K', ['%K%P', '%P%K']).filter((s) => !s.translate).map((s) => s.text),
  ['%K%P', '%P%K'])
check('占位符也被拆', rules.protectTags('{user}さん', ['{user}'])[0].text, '{user}')
check('没有标签就整段可翻', rules.protectTags('そうか', ['%K%P']), [{ text: 'そうか', translate: true }])
check('标签清单为空时靠形状兜底', rules.protectTags('そうか%K%P', []).filter((s) => !s.translate).map((s) => s.text), ['%K%P'])
check('标签含正则元字符也能匹配', rules.protectTags('a(b)c', ['(b)']).filter((s) => !s.translate)[0].text, '(b)')
for (const [src, tags] of [['そうか%K%P', ['%K%P']], ['A%K%PB', ['%K%P']], ['{user}さん', ['{user}']], ['そうか', ['%K%P']]]) {
  const segs = rules.protectTags(src, tags)
  check('标签保护拼回原文 ' + src, segs.map((s) => s.text).join(''), src)
}

// 和规则组合：规则先圈范围，标签再拆
const combo = rules.splitWithTags('【A】「そうか」%K%P', [{ id: 'q', pattern: '「([^」]*)」', enabled: true }], ['%K%P'])
check('组合：送翻只有台词', combo.segments.filter((s) => s.translate).map((s) => s.text), ['そうか'])
check('组合：标签被保护', combo.segments.filter((s) => !s.translate).map((s) => s.text), ['【A】', '「', '」', '%K%P'])
check('组合：拼回原文', combo.segments.map((s) => s.text).join(''), '【A】「そうか」%K%P')
// ---------------- 按形状认机器标记 ----------------
// 站点提示词的措辞一变，声明清单就可能是空的 —— 那时只能靠形状兜底。
check('形状：%K%P', rules.findShapeTags('そうか%K%P'), ['%K%P'])
check('形状：%K%N', rules.findShapeTags('そうか%K%N'), ['%K%N'])
check('形状：{user}', rules.findShapeTags('{user}さん'), ['{user}'])
check('形状：@name@', rules.findShapeTags('@name@さん'), ['@name@'])
check('形状：<b>', rules.findShapeTags('<b>強調</b>'), ['<b>', '</b>'])
check('形状：字面 \\\\n', rules.findShapeTags('そうか\\\\nわかった'), ['\\n'])
check('形状：百分比不误伤', rules.findShapeTags('50%の確率'), [])
check('形状：井号数字不误伤', rules.findShapeTags('#1の話'), [])
check('形状：#TA 认', rules.findShapeTags('#TA'), ['#TA'])

// protectTags 在清单为空时也要靠形状工作
check('空清单也能保护 %K%P', rules.protectTags('そうか%K%P', []).filter((s) => !s.translate).map((s) => s.text), ['%K%P'])
check('空清单也能保护 {user}', rules.protectTags('{user}さん', []).filter((s) => !s.translate).map((s) => s.text), ['{user}'])

// ---------------- 破折号对齐 ----------------
// 日文 ―(U+2015) 被模型换成中文 —(U+2014)，就是「%K%P 前面多个 ——」的来源。
check('破折号：日文源还原', rules.matchCharWidth('そうか\u2015\u2015', '这样啊\u2014\u2014'), '这样啊\u2015\u2015')
check('破折号：中文源还原', rules.matchCharWidth('这样啊\u2014\u2014', 'そうか\u2015\u2015'), 'そうか\u2014\u2014')
check('破折号：源文没有就不动', rules.matchCharWidth('そうか', '这样啊\u2014'), '这样啊\u2014')
// ---------------- 单条规则切分 ----------------
const SRC = '0000ABCD,64,【角色】「サンプルの台詞です」%K%P'

const r1 = rules.splitByRule(SRC, '「([^」]*)」')
ok('单条：命中', r1.matched)
check('单条：拼回去等于原文', join(r1.segments), SRC)
check('单条：只有一段送翻', r1.segments.filter((s) => s.translate).length, 1)
check('单条：送翻的正是引号内', r1.segments.filter((s) => s.translate)[0].text,
  'サンプルの台詞です')
// 保留部分的拼起来 = 原文把引号内挖掉。前缀、引号本身、尾部控制码都在里面。
check('单条：保留部分完整', r1.segments.filter((s) => !s.translate).map((s) => s.text).join(''),
  '0000ABCD,64,【角色】「」%K%P')

// 没有捕获组 → 整个匹配送翻
const r2 = rules.splitByRule(SRC, '%K%P')
check('无捕获组：整段匹配送翻', r2.segments.filter((s) => s.translate)[0].text, '%K%P')
check('无捕获组：拼回去等于原文', join(r2.segments), SRC)

// 不命中
const r3 = rules.splitByRule('サンプル文です。', '「([^」]*)」')
check('不命中：matched 为 false', r3.matched, false)
check('不命中：整段不送翻（由上层决定）', r3.segments.length, 1)

// 坏正则
const r4 = rules.splitByRule('abc', '「([^」]*')
ok('坏正则：给出 error', Boolean(r4.error), r4.error)
check('坏正则：整段保留', r4.segments.length, 1)

// 空正则
ok('空正则：不命中', rules.splitByRule('abc', '').matched === false)

// 多个匹配
const r5 = rules.splitByRule('「A」「B」', '「([^」]*)」')
check('多个匹配：两段送翻', r5.segments.filter((s) => s.translate).map((s) => s.text), ['A', 'B'])
check('多个匹配：拼回去等于原文', join(r5.segments), '「A」「B」')

// 零宽匹配不能死循环
const r6 = rules.splitByRule('abc', '(?=b)')
ok('零宽匹配：不死循环', true)
check('零宽匹配：拼回去等于原文', join(r6.segments), 'abc')

// ---------------- 多规则 ----------------
const twoRules = [
  { id: 'a', pattern: '【([^】]*)】', enabled: true },
  { id: 'b', pattern: '「([^」]*)」', enabled: true }
]
const m1 = rules.splitByRules(SRC, twoRules)
check('多规则：第一条命中的生效', m1.ruleId, 'a')
check('多规则：送翻的是人名', m1.segments.filter((s) => s.translate)[0].text, '角色')

// 关掉第一条就轮到第二条
const m2 = rules.splitByRules(SRC, [
  { id: 'a', pattern: '【([^】]*)】', enabled: false },
  { id: 'b', pattern: '「([^」]*)」', enabled: true }
])
check('多规则：关掉后下一条生效', m2.ruleId, 'b')

// 都不命中 → 整句送翻
const m3 = rules.splitByRules('サンプル文です。', twoRules)
check('多规则：都不命中则整句送翻', m3.segments, [{ text: 'サンプル文です。', translate: true }])

// 空正则的行被跳过，不报错
const m4 = rules.splitByRules(SRC, [{ id: 'e', pattern: '', enabled: true }, twoRules[1]])
check('多规则：空正则跳过', m4.ruleId, 'b')

// ---------------- 预览 ----------------
const pv = rules.preview(SRC, [twoRules[1]], [])
ok('预览：命中', pv.matched)
check('预览：拼回去等于原文', pv.rows.map((r) => r.text).join(''), SRC)
ok('预览：有送翻段', pv.rows.some((r) => r.translate))
ok('预览：toTranslate 只含送翻内容', pv.toTranslate.indexOf('%K%P') < 0, pv.toTranslate)

// 术语命中会在行上标出来
const pv2 = rules.preview(SRC, [{ id: 'a', pattern: '【([^】]*)】', enabled: true }], [{ term: '角色', translation: '角色' }])
ok('预览：术语行带 term 字段', pv2.rows.some((r) => r.term === '角色'), pv2.rows)

// 相邻同类段落要合并，免得预览里碎成一堆
const pv3 = rules.preview('「A」', [{ id: 'a', pattern: '「([^」]*)」', enabled: true }], [])
check('预览：合并后 3 段', pv3.rows.length, 3)

// 错误要能透出来给界面显示
const pv4 = rules.preview('abc', [{ id: 'x', pattern: '([', enabled: true }], [])
ok('预览：坏正则带 error', Boolean(pv4.error), pv4.error)

// ---------------- 真实格式回归 ----------------
// 三种形状：完整一对、只剩右引号、带尾随控制码
const real = [
  '0001ABCD,50,【角色A】「サンプルの台詞です」',
  '【角色B】「もう一つのサンプルです」%K%P',
  '0002ABCD,40,　閉じ引号だけの行です」'
]
for (const line of real) {
  const got = rules.splitByRule(line, '「([^」]*)」')
  check('真实词条拼回去一致 ' + line.slice(0, 12), join(got.segments), line)
}
// 第三条只有右引号，不该命中
ok('只有右引号：不命中', rules.splitByRule(real[2], '「([^」]*)」').matched === false)

console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
process.exit(failed ? 1 : 0)
