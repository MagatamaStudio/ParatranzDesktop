'use strict'

// 分段翻译的单元测试：只测纯逻辑（规划 / 拼接 / 解析 / 合成响应），
// 真实网络那条路由 compat-e2e 的兄弟用例覆盖。
//
// 核心不变量和 rules.js 那条一样：**拼回去必须等于原文**。

const Module = require('node:module')
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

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

// ---------------- 假 electron ----------------
const userData = path.join(os.tmpdir(), 'pt-split-' + process.pid)
fs.mkdirSync(userData, { recursive: true })

const listeners = {}
const fakeElectron = {
  app: { getPath: () => userData, whenReady: () => Promise.resolve(), on() {}, quit() {}, requestSingleInstanceLock: () => true },
  ipcMain: { on: (ch, fn) => { (listeners[ch] = listeners[ch] || []).push(fn) }, handle() {} },
  ipcRenderer: { on() {}, send() {} },
  BrowserWindow: Object.assign(function () {}, { getAllWindows: () => [], getFocusedWindow: () => null }),
  Menu: { buildFromTemplate: () => ({ popup() {} }), setApplicationMenu() {}, getApplicationMenu: () => null },
  Tray: function () { return { setToolTip() {}, setContextMenu() {}, on() {}, destroy() {} } },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  dialog: { showMessageBoxSync: () => 1 },
  shell: {}, session: { fromPartition: () => ({}) },
  webContents: Object.assign(function () {}, { getAllWebContents: () => [] }),
  contextBridge: { exposeInMainWorld() {} }, nativeTheme: { on() {} },
  globalShortcut: { register: () => true, unregisterAll() {} }
}
const origLoad = Module._load
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron
  return origLoad.call(this, request, parent, isMain)
}

const root = path.join(__dirname, '..')
const store = require(path.join(root, 'src/main/store'))
const mainUnsloth = require(path.join(root, 'src/main/unsloth'))
const rules = require(path.join(root, 'src/shared/rules'))

store.load()

// ---------------- 请求体构造 ----------------
const SOURCE = '0000ABCD,64,【角色】「サンプルの台詞です」%K%P'

function body(userText, extra) {
  return JSON.stringify(Object.assign({
    model: 'Tencent-Hunyuan/Hy-MT3-7B-GGUF',
    messages: [
      { role: 'system', content: 'You are an expert translator. Target Language: zh-cn' },
      { role: 'user', content: userText }
    ],
    stream: false,
    temperature: 0
  }, extra || {}))
}

const RULE = { id: 'q', pattern: '「([^」]*)」', enabled: true }

function cfgWith(patch) {
  return Object.assign({ enabled: true, compat: true, resolveNames: false, rules: [RULE], port: 8888 }, patch || {})
}

// ---------------- planSplit ----------------
const p1 = mainUnsloth.planSplit(body(SOURCE), cfgWith(), 12345)
ok('规划：命中', Boolean(p1))
check('规划：只送捕获组', p1.texts, ['サンプルの台詞です'])
check('规划：段落数', p1.segments.length, 5)
check('规划：记录 user 下标', p1.userIndex, 1)
check('规划：非流式', p1.stream, false)
check('规划：保留模型名', p1.model, 'Tencent-Hunyuan/Hy-MT3-7B-GGUF')

// 没有规则 → 不接管
check('规划：没有规则也没标签就返回 null', mainUnsloth.planSplit(body('いきなりどうしたんだ？'), cfgWith({ rules: [] }), 12345), null)
// 规则没命中 → 不接管
check('规划：没命中就返回 null', mainUnsloth.planSplit(body('サンプル文です。'), cfgWith(), 12345), null)
// 规则被关掉 → 不接管
check('规划：规则关掉也没标签就返回 null',
  mainUnsloth.planSplit(body('いきなりどうしたんだ？'), cfgWith({ rules: [Object.assign({}, RULE, { enabled: false })] }), 12345), null)
// 空正则跳过
check('规划：空正则跳过，没标签就返回 null',
  mainUnsloth.planSplit(body('いきなりどうしたんだ？'), cfgWith({ rules: [{ id: 'e', pattern: '', enabled: true }] }), 12345), null)
// 坏的请求体
check('规划：坏 JSON 返回 null', mainUnsloth.planSplit('{not json', cfgWith(), 12345), null)
// 没有 user 消息
check('规划：没有 user 消息返回 null',
  mainUnsloth.planSplit(JSON.stringify({ model: 'm', messages: [{ role: 'system', content: 'x' }] }), cfgWith(), 12345), null)
// 流式请求要记住
check('规划：流式请求', mainUnsloth.planSplit(body(SOURCE, { stream: true }), cfgWith(), 12345).stream, true)

// ---------------- stitch ----------------
check('拼接：单段', mainUnsloth.stitch(rules.splitByRule(SOURCE, RULE.pattern).segments, ['译文']),
  '0000ABCD,64,【角色】「译文」%K%P')

const two = rules.splitByRule('「A」「B」', RULE.pattern).segments
check('拼接：多段按顺序回填', mainUnsloth.stitch(two, ['甲', '乙']), '「甲」「乙」')
check('拼接：缺译文填空串', mainUnsloth.stitch(two, ['甲']), '「甲」「」')

// 拼回去 + 把译文塞进去 = 原文把这几处替换掉
const seg1 = rules.splitByRule(SOURCE, RULE.pattern).segments
const stitched = mainUnsloth.stitch(seg1, ['X'])
ok('拼接：保留部分一字不动', stitched.startsWith('0000ABCD,64,【角色】「') && stitched.endsWith('」%K%P'), stitched)

// ---------------- extractContent ----------------
check('解析：普通 JSON', mainUnsloth.extractContent(JSON.stringify({ choices: [{ message: { content: '你好' } }] })), '你好')
check('解析：SSE 分块',
  mainUnsloth.extractContent('data: {"choices":[{"delta":{"content":"你"}}]}\n\ndata: {"choices":[{"delta":{"content":"好"}}]}\n\ndata: [DONE]\n\n'),
  '你好')
check('解析：空响应', mainUnsloth.extractContent(''), '')
check('解析：坏 JSON 不炸', mainUnsloth.extractContent('{oops'), '')

// ---------------- 合成响应 ----------------
const jsonReply = JSON.parse(mainUnsloth.buildJsonReply('译文', 'm1'))
check('合成 JSON：取得到正文', jsonReply.choices[0].message.content, '译文')
check('合成 JSON：模型名带回去', jsonReply.model, 'm1')
check('合成 JSON：有 finish_reason', jsonReply.choices[0].finish_reason, 'stop')

const sse = mainUnsloth.buildSseReply('译文', 'm2')
ok('合成 SSE：以 data: 开头', sse.indexOf('data: ') === 0, sse.slice(0, 20))
ok('合成 SSE：以 [DONE] 收尾', /data: \[DONE\]\s*$/.test(sse))
check('合成 SSE：能被自己的解析器读回来', mainUnsloth.extractContent(sse), '译文')

// ---------------- 术语表 ----------------
const got = mainUnsloth.setTerms({ projectId: 12345, terms: [{ term: '角色B', translation: '角B' }, { term: '角色', translation: '角色' }] })
check('术语表：条数', got.count, 2)
check('术语表：按项目取得到', mainUnsloth.termsFor(12345).get('角色B'), '角B')
check('术语表：别的项目取不到', mainUnsloth.termsFor(999).size, 0)

// 术语表替换：只动【】里的字
const replaced = rules.substituteNames(SOURCE, mainUnsloth.termsFor(12345))
check('术语替换：【角色】原样（译名相同）', replaced, SOURCE)
const r2 = rules.substituteNames('【角色B】「……角色Cさん？」%K%P', mainUnsloth.termsFor(12345))
check('术语替换：片假名人名换成译名', r2, '【角B】「……角色Cさん？」%K%P')
check('术语替换：没登记的保持原样', rules.substituteNames('【？？？】「x」', mainUnsloth.termsFor(12345)), '【？？？】「x」')
check('术语替换：空表不动', rules.substituteNames('【角色B】x', new Map()), '【角色B】x')

// 开了 resolveNames 之后，人名不该再进送翻的文本
store.updateSettings({ unsloth: { enabled: true, resolveNames: true, rules: [RULE] } })
const p2 = mainUnsloth.planSplit(body('【角色B】「そうか」'), { enabled: true, resolveNames: true, rules: [RULE] }, 12345)
ok('规划：人名被替换掉', p2 && p2.substituted === true, p2 && p2.substituted)
check('规划：送翻的只有台词', p2 && p2.texts, ['そうか'])

// 关掉 resolveNames 就不替换
const p3 = mainUnsloth.planSplit(body('【角色B】「そうか」'), { enabled: true, resolveNames: false, rules: [RULE] }, 12345)
check('规划：关掉时不替换', p3 && p3.substituted, false)

// 回归：配了引号规则但词条没引号时，标签保护不能被一起丢掉。
// 之前 planSplit 里「有规则且没命中就放弃」，导致 %K%P 照样被模型拆成 |%K%||%P|。
const PLAIN = 'あれから、最近あまり見なくなっていたテレビの電源をつけて何気なくチャンネルを回した。%K%P'
const QUOTE_RULE = [{ id: 'q', pattern: '「([^」]*)」', enabled: true }]

const noRulePlan = mainUnsloth.planSplit(body(PLAIN), cfgWith({ rules: [] }), 12345)
ok('标签：没配规则也接管', Boolean(noRulePlan), noRulePlan)
if (noRulePlan) {
  check('标签：送翻不含标签', noRulePlan.texts.filter((t) => t.indexOf('%K%P') >= 0), [])
  check('标签：拼回去完整', mainUnsloth.stitch(noRulePlan.segments, ['译文']).indexOf('%K%P') >= 0, true)
}

const ruleMissPlan = mainUnsloth.planSplit(body(PLAIN), cfgWith({ rules: QUOTE_RULE }), 12345)
ok('标签：规则没命中时仍然接管', Boolean(ruleMissPlan), ruleMissPlan)
if (ruleMissPlan) {
  check('标签：规则没命中也要保护', ruleMissPlan.segments.filter((s) => !s.translate).map((s) => s.text), ['%K%P'])
}

// 既没规则也没标签 —— 不该接管
check('标签：普通词条不接管', mainUnsloth.planSplit(body('いきなりどうしたんだ？'), cfgWith({ rules: QUOTE_RULE }), 12345), null)
// ---------------- IPC 通道注册 ----------------
mainUnsloth.registerIpc()
ok('注册了术语表通道', (listeners['unsloth:terms'] || []).length > 0)

Module._load = origLoad
try { fs.rmSync(userData, { recursive: true, force: true }) } catch (e) {}

console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
process.exit(failed ? 1 : 0)
