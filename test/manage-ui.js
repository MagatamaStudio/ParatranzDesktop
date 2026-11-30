'use strict'

// 设置页的 DOM 冒烟测试：用最小 DOM 桩把 manage.js 跑起来，
// 模拟点击，看它有没有真的发出保存请求、有没有把行渲染出来。
//
// 这么做的理由：设置页里一串 `$('id').addEventListener` 是链式的，
// 任何一个元素缺失、任何一次 save 抛错，后面全部静默失效 ——
// 表现就是「按钮点了没反应」，而且浏览器控制台之外看不出来。

const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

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

const root = path.join(__dirname, '..')
const html = fs.readFileSync(path.join(root, 'src/ui/manage.html'), 'utf8')
const jsSrc = fs.readFileSync(path.join(root, 'src/ui/manage.js'), 'utf8')

// ---- 从 html 里把所有 id 建出来，保证元素齐全 ----
const ids = []
for (const m of html.matchAll(/id="([^"]+)"/g)) ids.push(m[1])
ok('从 html 解析出了元素 id', ids.length > 20, ids.length)

function makeEl(id) {
  const el = {
    id: id,
    tagName: 'DIV',
    _text: '',
    value: '',
    checked: false,
    disabled: false,
    className: '',
    style: {},
    title: '',
    type: '',
    children: [],
    handlers: {},
    classList: { add() {}, remove() {}, toggle() {} },
    appendChild(c) { this.children.push(c); return c },
    removeChild() {},
    remove() {},
    setAttribute() {},
    getAttribute() { return null },
    removeAttribute() {},
    addEventListener(t, f) { (this.handlers[t] = this.handlers[t] || []).push(f) },
    removeEventListener() {},
    querySelector(sel) { return this.querySelectorAll(sel)[0] || makeEl('') },
    querySelectorAll() { return [] },
    getBoundingClientRect() { return { top: 0, left: 0, height: 0, width: 0 } },
    scrollIntoView() {},
    focus() { el.focused = true },
    blur() {},
    insertBefore() {}
  }
  // 真 DOM 里 textContent = '' 会把子节点清空，桩必须照做，
  // 否则每次重渲染都在旧行上累加，测试会误报行数。
  Object.defineProperty(el, 'textContent', {
    get() { return el._text || el.children.map((c) => c.textContent || '').join('') },
    set(v) {
      el._text = String(v == null ? '' : v)
      if (el._text === '') el.children.length = 0
    }
  })
  return el
}

const byId = new Map()
for (const id of ids) byId.set(id, makeEl(id))

// ---- 假的 document / window ----
const created = []
const document = {
  getElementById: (id) => byId.get(id) || null,
  createElement: (tag) => { const e = makeEl(''); e.tagName = String(tag).toUpperCase(); created.push(e); return e },
  createTextNode: (t) => ({ nodeType: 3, textContent: t }),
  querySelectorAll: (sel) => {
    // 只支持 '#ruleList .rule-pattern' 这一种
    if (sel === '#ruleList .rule-pattern') {
      const box = byId.get('ruleList')
      const out = []
      for (const row of (box ? box.children : [])) {
        for (const c of row.children) if (c.className === 'rule-pattern') out.push(c)
      }
      return out
    }
    return []
  },
  addEventListener() {},
  readyState: 'complete',
  documentElement: makeEl(''),
  body: makeEl('')
}

// ---- 假的 ptManage：记录每次保存 ----
const saves = []
const snapState = {
  accounts: [],
  blocklist: { projects: [], users: [] },
  reveal: { all: false },
  settings: {
    notifications: true, notifyIntervalSec: 45, closeToTray: true, showPageFab: true,
    autoClearBlockedMail: false, dumpShapes: false,
    unsloth: { enabled: true, compat: false, port: 8888, resolveNames: false, rules: [] }
  }
}

function applyPatch(patch) {
  const u = snapState.settings.unsloth
  for (const k of Object.keys(patch || {})) u[k] = patch[k]
}

const ptManage = {
  get: () => Promise.resolve(snapState),
  addProject() { return Promise.resolve(snapState) },
  removeProject() { return Promise.resolve(snapState) },
  addUser() { return Promise.resolve(snapState) },
  removeUser() { return Promise.resolve(snapState) },
  revealProject() { return Promise.resolve(snapState) },
  revealUser() { return Promise.resolve(snapState) },
  setRevealAll() { return Promise.resolve(snapState) },
  setSettings() { return Promise.resolve(snapState) },
  currentTarget: () => Promise.resolve(null),
  blockCurrent() { return Promise.resolve(snapState) },
  openSite() { return Promise.resolve() },
  accountAdd() { return Promise.resolve() },
  accountRename() { return Promise.resolve() },
  accountRemove() { return Promise.resolve() },
  exportList() { return Promise.resolve({ ok: false }) },
  importList() { return Promise.resolve({ ok: false }) },
  loginWithToken() { return Promise.resolve({ ok: false }) },
  whoami() { return Promise.resolve({ logged: false }) },
  openTokenPage() { return Promise.resolve() },
  plugins: () => Promise.resolve([]),
  togglePlugin() { return Promise.resolve() },
  openPluginFolder() { return Promise.resolve() },
  unslothProbe() { return Promise.resolve({ ok: false }) },
  unslothSave(form, extra) {
    const patch = Object.assign({}, form, extra || {})
    saves.push(patch)
    applyPatch(patch)
    return Promise.resolve(snapState)
  },
  unslothPreview(payload) {
    return Promise.resolve({ matched: true, rows: [{ text: String(payload && payload.text || ''), translate: true }], toTranslate: '' })
  },
  lanShareGet() {
    return Promise.resolve({
      settings: { enabled: false, port: 8889 },
      status: { running: false, address: '', listenHost: '', listenPort: 0, active: 0, total: 0, error: null },
      command: 'netsh advfirewall firewall add rule name="ParatranzDesktop LAN 8889" dir=in action=allow protocol=TCP localport=8889'
    })
  },
  lanShareSet(patch) {
    const next = Object.assign({ enabled: false, port: 8889 }, patch || {})
    return Promise.resolve({ settings: next, status: { running: false, address: '', active: 0, total: 0, error: null }, command: '' })
  },
  lanShareFirewall() { return Promise.resolve({ ok: true, rule: 'x' }) },
  openWiki() { return Promise.resolve() },
  onChanged() {}
}

const win = {
  addEventListener() {},
  removeEventListener() {},
  document: document,
  ptManage: ptManage,
  location: { pathname: '/projects/1', href: 'https://paratranz.cn/projects/1' },
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
  console: { log() {}, warn() {}, error() {} }
}

const sandbox = {
  window: win,
  document: document,
  console: { log() {}, warn() {}, error() {} },
  setTimeout: setTimeout,
  clearTimeout: clearTimeout,
  setInterval: setInterval,
  clearInterval: clearInterval,
  Promise: Promise,
  JSON: JSON,
  Object: Object,
  Array: Array,
  String: String,
  Number: Number,
  Math: Math,
  Date: Date,
  RegExp: RegExp,
  Error: Error,
  Map: Map,
  Set: Set
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)

let loadError = null
try {
  vm.runInContext(jsSrc, sandbox, { filename: 'manage.js' })
} catch (e) {
  loadError = e
}
ok('manage.js 能加载（不抛异常）', loadError === null, loadError && loadError.message)

// ---- 等初始 get() 那一轮 promise 落定 ----
function tick(n) {
  let p = Promise.resolve()
  for (let i = 0; i < (n || 6); i++) p = p.then(() => new Promise((r) => setTimeout(r, 0)))
  return p
}

async function main() {
  await tick(10)

  const addBtn = byId.get('ruleAdd')
  ok('html 里有 #ruleAdd', Boolean(addBtn))
  ok('#ruleAdd 绑上了 click', Boolean(addBtn && addBtn.handlers.click && addBtn.handlers.click.length))

  const listBox = byId.get('ruleList')
  ok('html 里有 #ruleList', Boolean(listBox))
  const emptyMsg = listBox.children.map((c) => c.textContent || '').join('')
  ok('初始渲染出了「还没有规则」', emptyMsg.indexOf('还没有规则') >= 0, emptyMsg)

  // ---- 点「新增规则」----
  const before = saves.length
  if (addBtn && addBtn.handlers.click && addBtn.handlers.click.length) {
    try { addBtn.handlers.click[0]({ preventDefault() {} }) } catch (e) {
      check('点新增规则不抛异常', String(e && e.message), '(不该抛)')
    }
  }
  await tick(10)

  ok('点新增规则发出了保存请求', saves.length > before, { before, after: saves.length })
  const last = saves[saves.length - 1] || {}
  ok('保存的 patch 里带 rules', Array.isArray(last.rules), last)
  check('新增的规则是空正则 + 启用', last.rules && last.rules.map((r) => ({ p: r.pattern, e: r.enabled })), [{ p: '', e: true }])

  // ---- 渲染出输入框了吗 ----
  ok('ruleList 里出现了一行', listBox.children.length === 1, listBox.children.length)
  const row = listBox.children[0]
  const input = row && row.children.find((c) => c.className === 'rule-pattern')
  ok('这一行里有正则输入框', Boolean(input), row && row.children.map((c) => c.tagName))
  ok('输入框绑上了 change', Boolean(input && input.handlers.change && input.handlers.change.length))

  // ---- 改正则 ----
  if (input && input.handlers.change) {
    const n2 = saves.length
    input.value = '「([^」]*)」'
    try { input.handlers.change[0]({ target: input }) } catch (e) {
      check('改正则不抛异常', String(e && e.message), '(不该抛)')
    }
    await tick(10)
    ok('改正则发出了保存请求', saves.length > n2, { n2, now: saves.length })
    const l2 = saves[saves.length - 1] || {}
    check('保存的是改后的正则', l2.rules && l2.rules[0] && l2.rules[0].pattern, '「([^」]*)」')
  }

  // ---- 连接电脑上的模型：桌面端没有 lanModelTest，整节应该被收起 ----
  const lanClientSec = byId.get('secLanClient')
  const lanClientNav = byId.get('navLanClient')
  ok('桌面端：连接电脑上的模型整节收起',
    Boolean(lanClientSec && lanClientSec.style.display === 'none'))
  ok('桌面端：对应导航项也收起',
    Boolean(lanClientNav && lanClientNav.style.display === 'none'))
  console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
  process.exit(failed ? 1 : 0)
}

main().catch((e) => {
  console.error('测试崩了', e)
  process.exit(2)
})
