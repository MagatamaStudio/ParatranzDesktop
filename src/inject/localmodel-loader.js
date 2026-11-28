'use strict'

// 和 engine.js 同一套文本化注入：localmodel.js 也是一个自包含的函数字面量，
// 序列化后打进页面主世界。
const fs = require('fs')
const path = require('path')

const SRC_PATH = path.join(__dirname, 'localmodel.js')
const EXPORT_HEAD = 'module.exports = '
const MARKER = EXPORT_HEAD + 'function'

function functionSource() {
  const text = fs.readFileSync(SRC_PATH, 'utf8')
  const at = text.indexOf(MARKER)
  if (at < 0) throw new Error('localmodel.js 不再是 "' + MARKER + ' ..." 形式，注入会失败')
  const src = text.slice(at + EXPORT_HEAD.length).replace(/\s+$/, '')
  if (!src.startsWith('function')) throw new Error('源码切片跑偏，首词不是 function：' + src.slice(0, 40))
  return src
}

function loadClient() {
  const fn = new Function('return (' + functionSource() + ')')()
  if (typeof fn !== 'function') throw new Error('localmodel.js 没能还原成函数')
  return fn
}

module.exports = { functionSource, loadClient }
