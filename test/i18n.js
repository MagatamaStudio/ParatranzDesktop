'use strict'

// 界面多语言的回归测试。
//
// 最要紧的一条：四份语言包的 key 集合必须和中文源完全一致。
// 以后加词条忘了翻，这里会直接报错 —— 否则界面上会静默回落到中文，
// 用户看到的是中英混排，而开发这边毫无感知。

const fs = require('node:fs')
const path = require('node:path')
const i18n = require('../src/shared/i18n')

let failed = 0
let passed = 0
function check(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a === e) passed++
  else { failed++; console.log('FAIL  ' + name + '\n      expected ' + e + '\n      actual   ' + a) }
}
function ok(name, cond, extra) {
  if (cond) passed++
  else { failed++; console.log('FAIL  ' + name + (extra === undefined ? '' : '  ' + JSON.stringify(extra))) }
}

// ---------------- 语言识别 ----------------
check('zh-CN → zh', i18n.normalizeLocale('zh-CN'), 'zh')
check('zh_CN → zh', i18n.normalizeLocale('zh_CN'), 'zh')
check('zh-TW → zh', i18n.normalizeLocale('zh-TW'), 'zh')
check('en-US → en', i18n.normalizeLocale('en-US'), 'en')
check('ja-JP → ja', i18n.normalizeLocale('ja-JP'), 'ja')
check('ru-RU → ru', i18n.normalizeLocale('ru-RU'), 'ru')
check('不认识的语言 → 空', i18n.normalizeLocale('de-DE'), '')
check('空值 → 空', i18n.normalizeLocale(''), '')

// ---------------- setLocale ----------------
check('setLocale 具体语言', i18n.setLocale('ja'), 'ja')
check('setLocale 带地区', i18n.setLocale('en-GB'), 'en')
check('setLocale 不认识 → en', i18n.setLocale('de'), 'en')
ok('setLocale auto 有兜底', ['zh', 'en', 'ja', 'ru'].indexOf(i18n.setLocale('auto')) >= 0)
ok('setLocale 空 → 兜底', ['zh', 'en', 'ja', 'ru'].indexOf(i18n.setLocale('')) >= 0)

// ---------------- 取词 ----------------
i18n.setLocale('zh')
check('中文取词', i18n.t('nav.projects'), '屏蔽的项目')
i18n.setLocale('en')
check('英文取词', i18n.t('nav.projects'), 'Blocked projects')
i18n.setLocale('ja')
check('日文取词', i18n.t('nav.projects'), 'ブロック中のプロジェクト')
i18n.setLocale('ru')
check('俄文取词', i18n.t('nav.projects'), 'Заблокированные проекты')

// 不存在的 key 原样返回，方便一眼看出漏了什么
check('不存在的 key 原样返回', i18n.t('no.such.key'), 'no.such.key')

// ---------------- 占位符 ----------------
i18n.setLocale('en')
check('占位符替换', i18n.t('status.imported', { n: 3 }), 'Import finished, 3 added')
check('没传的参数保留原样', i18n.t('status.imported', {}), 'Import finished, {n} added')
check('多占位符', i18n.t('dialog.blockMessage', { label: 'project 1' }), 'Block project 1?')

// ---------------- 四份语言包完整性 ----------------
const zhKeys = Object.keys(i18n.ZH)
ok('中文 key 有足够多', zhKeys.length > 100, zhKeys.length)

const dir = path.join(__dirname, '..', 'src', 'shared')
for (const lang of ['en', 'ja', 'ru']) {
  const f = path.join(dir, 'i18n.' + lang + '.json')
  ok(lang + ' 语言包存在', fs.existsSync(f), f)
  if (!fs.existsSync(f)) continue
  let dict = null
  try { dict = JSON.parse(fs.readFileSync(f, 'utf8')) } catch (e) { dict = null }
  ok(lang + ' 语言包是合法 JSON', Boolean(dict))
  if (!dict) continue

  const keys = Object.keys(dict)
  const missing = zhKeys.filter((k) => !(k in dict))
  const extra = keys.filter((k) => !(k in i18n.ZH))
  check(lang + ' 没有漏翻的 key', missing, [])
  check(lang + ' 没有多余的 key', extra, [])
  check(lang + ' 条数与中文一致', keys.length, zhKeys.length)

  // 值必须非空字符串
  const bad = keys.filter((k) => typeof dict[k] !== 'string' || !dict[k].trim())
  check(lang + ' 没有空值', bad, [])

  // 占位符必须一一对应，漏一个就会在界面上显示 {name}
  const phBad = []
  for (const k of zhKeys) {
    if (!(k in dict)) continue
    const want = (String(i18n.ZH[k]).match(/\{(\w+)\}/g) || []).sort().join(',')
    const got = (String(dict[k]).match(/\{(\w+)\}/g) || []).sort().join(',')
    if (want !== got) phBad.push(k + ' [' + want + ' vs ' + got + ']')
  }
  check(lang + ' 占位符一致', phBad, [])

  // 内联进 i18n.js 的那份也要真的能用
  i18n.setLocale(lang)
  check(lang + ' 内联字典已注册', i18n.current(), lang)
  ok(lang + ' 内联取词不等于 key', i18n.t('nav.projects') !== 'nav.projects')
}

// 语言名不能被翻译成别的（切换器里要显示各语言自己的写法）
i18n.setLocale('en')
check('lang.name 英文', i18n.t('lang.name'), 'English')
i18n.setLocale('ja')
check('lang.name 日文', i18n.t('lang.name'), '日本語')
i18n.setLocale('ru')
check('lang.name 俄文', i18n.t('lang.name'), 'Русский')

// ---------------- 回落 ----------------
i18n.setLocale('zh')
ok('中文能取到', i18n.t('sec.local.title') === '本机模型')

console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
process.exit(failed ? 1 : 0)
