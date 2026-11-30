'use strict'

// 把 src/ui/i18n.{en,ja,ru}.json 内联进 src/ui/i18n.js。
//
// 为什么内联而不是运行时读 json：设置页在桌面端是 loadFile 加载、在 Android
// 是 assets 加载，两种环境下 fetch 本地 json 都不可靠（file:// 会被 CORS 拦）。
// 字典直接写进脚本最稳，json 文件保留下来当翻译工作的源。
//
// 用法：
//   改完 json → node scripts/inline-i18n.cjs → npm test
//
// 可以反复运行：会先删掉上一次生成的「内联语言包」块再重建。
const fs = require('node:fs')
const path = require('node:path')

const dir = path.join(__dirname, '..', 'src', 'ui')
const file = path.join(dir, 'i18n.js')
let text = fs.readFileSync(file, 'utf8')

const LANGS = [
  ['en', 'EN'],
  ['ja', 'JA'],
  ['ru', 'RU']
]

// 1) 删掉旧的内联块（从开始标记那一行到结束标记那一行，连带后面空行）
const START = '  // ---- 内联语言包开始 ----'
const END = '  // ---- 内联语言包结束 ----'
const si = text.indexOf(START)
const ei = text.indexOf(END)
if (si >= 0 && ei > si) {
  let tail = ei + END.length
  while (tail < text.length && (text[tail] === '\n' || text[tail] === '\r')) tail++
  text = text.slice(0, si) + text.slice(tail)
  console.log('已清掉旧的内联块')
}

// 2) 生成新块
const blocks = []
for (const [code, VAR] of LANGS) {
  const jf = path.join(dir, 'i18n.' + code + '.json')
  if (!fs.existsSync(jf)) { console.log('!! 缺 ' + code + ' 语言包: ' + jf); continue }
  const dict = JSON.parse(fs.readFileSync(jf, 'utf8'))
  const lines = Object.keys(dict).map((k) => '    ' + JSON.stringify(k) + ': ' + JSON.stringify(dict[k]))
  blocks.push('  var ' + VAR + ' = {\n' + lines.join(',\n') + '\n  }')
  console.log(code + ': 内联 ' + Object.keys(dict).length + ' 条')
}
if (!blocks.length) { console.log('没有可内联的语言包'); process.exit(1) }

const inline = START + '\n' +
  '  // 由 scripts/inline-i18n.cjs 从 i18n.<lang>.json 生成，别手改这里；改 json 再重新生成。\n' +
  blocks.join('\n\n') + '\n' +
  END + '\n'

// 3) 插在 ZH 块结束之后
const zhStart = text.indexOf('  var ZH = {')
if (zhStart < 0) { console.log('!! 找不到 var ZH'); process.exit(1) }
const zhEnd = text.indexOf('\n  }', zhStart)
if (zhEnd < 0) { console.log('!! 找不到 ZH 的收尾'); process.exit(1) }
const insertAt = zhEnd + '\n  }'.length

text = text.slice(0, insertAt) + '\n' + inline + text.slice(insertAt)

// 4) DICTS 指向四个语言
text = text.replace(/var DICTS = \{[^}]*\}/, 'var DICTS = { zh: ZH, en: EN, ja: JA, ru: RU }')

fs.writeFileSync(file, text, 'utf8')
console.log('已写入 ' + path.relative(path.join(__dirname, '..'), file) +
  ' (' + Math.round(fs.statSync(file).size / 1024) + ' KB)')
