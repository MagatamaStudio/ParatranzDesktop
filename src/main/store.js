'use strict'

const fs = require('fs')
const path = require('path')
const { app } = require('electron')
const rulesMod = require('../shared/rules')

const DEFAULT_DOC = {
  version: 1,
  accounts: [],
  blocklist: { projects: [], users: [] },
  settings: {
    notifications: true,
    notifyIntervalSec: 45,
    closeToTray: true,
    revealScope: 'global',
    showPageFab: true,
    autoClearBlockedMail: false,
    // 本机模型：把发往 127.0.0.1:<port> 的请求截走、由主进程用 http 转发。
    // 默认关，免得没装本机模型服务的人被无谓地改写。
    // compat       = 复读修正（Hy-MT3 这类专用翻译模型会照抄原文），默认关。
    // resolveNames = 用项目术语表解析【人名】，默认关。
    // rules        = 翻译范围规则（第 1 个捕获组送翻，其余原样保留），默认空。
    unsloth: {
      enabled: false,
      compat: false,
      port: 8888,
      resolveNames: false,
      trimPunct: true,
      keepWidth: true,
      // 源文用半角标点时，译文也别升成全角。默认关：中文排版里全角是常规写法
      keepHalfPunct: false,
      // 允许转发到局域网私有地址，默认关：打开等于给页面一条通往内网的通道
      allowLan: false,
      rules: []
    },
    // 把本机模型共享给局域网里的设备（手机）。默认关 —— 开了等于对同网段开放
    lanShare: {
      enabled: false,
      port: 8889
    }
  }
}

const DEFAULT_UNSLOTH = DEFAULT_DOC.settings.unsloth

// 老版本升级上来的设置里没有 unsloth 这一块，逐字段补默认值
function normalizeLanShare(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const port = Number(src.port)
  return {
    enabled: src.enabled === true,
    port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 8889
  }
}

function normalizeUnsloth(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const port = Number(src.port)
  return {
    enabled: src.enabled === true,
    compat: src.compat === true,
    port: Number.isFinite(port) && port > 0 && port < 65536 ? Math.floor(port) : DEFAULT_UNSLOTH.port,
    resolveNames: src.resolveNames === true,
    // 源文没有结尾标点时去掉译文多出来的那个，默认开（模型爱自己补句号）
    trimPunct: src.trimPunct !== false,
    // 源文用全角写的字母数字，译文也保持全角（固定宽度文本框里会错位）
    keepWidth: src.keepWidth !== false,
    keepHalfPunct: src.keepHalfPunct === true,
    allowLan: src.allowLan === true,
    rules: rulesMod.normalizeRules(src.rules)
  }
}

// 临时解除只活在内存里：重启后屏蔽自动恢复，不会留下「上次忘记关」的状态
const reveal = { all: false, projectIds: new Set(), userKeys: new Set() }
const listeners = new Set()

let doc = null
let file = null

function num(v) {
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? n : 0
}

function userKeyOf(entry) {
  const id = num(entry && entry.id)
  if (id) return 'id:' + id
  const name = String((entry && entry.username) || '').trim().toLowerCase()
  return name ? 'name:' + name : ''
}

function load() {
  file = path.join(app.getPath('userData'), 'paratranz-desktop.json')
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    doc = {
      version: 1,
      accounts: Array.isArray(raw.accounts) ? raw.accounts : [],
      blocklist: {
        projects: (raw.blocklist && raw.blocklist.projects) || [],
        users: (raw.blocklist && raw.blocklist.users) || []
      },
      settings: Object.assign({}, DEFAULT_DOC.settings, raw.settings || {}, {
        unsloth: normalizeUnsloth(raw.settings && raw.settings.unsloth),
        lanShare: normalizeLanShare(raw.settings && raw.settings.lanShare)
      })
    }
  } catch (e) {
    doc = JSON.parse(JSON.stringify(DEFAULT_DOC))
  }
  return doc
}

function save() {
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2), 'utf8')
  fs.renameSync(tmp, file)
  emit()
}

function emit() {
  for (const fn of listeners) {
    try {
      fn(snapshot())
    } catch (e) {
      console.error('store listener failed', e)
    }
  }
}

function onChange(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

function findProject(id) {
  return doc.blocklist.projects.find((p) => num(p.id) === num(id))
}

function findUser(idOrName) {
  const key = userKeyOf({ id: num(idOrName) })
  const byName = userKeyOf({ username: idOrName })
  return doc.blocklist.users.find((u) => userKeyOf(u) === key || userKeyOf(u) === byName)
}

function addProject(entry) {
  const id = num(entry && entry.id)
  if (!id) return { ok: false, error: '无效项目 id' }
  if (findProject(id)) return { ok: false, error: '已在名单中' }
  doc.blocklist.projects.unshift({
    id: id,
    name: String(entry.name || '').slice(0, 200),
    url: String(entry.url || '').slice(0, 500),
    note: String(entry.note || '').slice(0, 500),
    addedAt: Date.now()
  })
  save()
  return { ok: true }
}

function removeProject(id) {
  const before = doc.blocklist.projects.length
  doc.blocklist.projects = doc.blocklist.projects.filter((p) => num(p.id) !== num(id))
  reveal.projectIds.delete(num(id))
  if (doc.blocklist.projects.length !== before) save()
  return { ok: true }
}

function addUser(entry) {
  const id = num(entry && entry.id)
  const username = String((entry && entry.username) || '').trim()
  if (!id && !username) return { ok: false, error: '需要用户 id 或用户名' }
  if (findUser(id || username)) return { ok: false, error: '已在名单中' }
  doc.blocklist.users.unshift({
    id: id || null,
    username: username,
    nickname: String(entry.nickname || '').slice(0, 200),
    url: String(entry.url || '').slice(0, 500),
    note: String(entry.note || '').slice(0, 500),
    addedAt: Date.now()
  })
  save()
  return { ok: true }
}

function normalizeUserKey(value) {
  const text = String(value == null ? '' : value).trim()
  if (!text) return ''
  if (text.startsWith('id:')) {
    const n = num(text.slice(3))
    return n ? 'id:' + n : ''
  }
  if (text.startsWith('name:')) {
    const name = text.slice(5).trim().toLowerCase()
    return name ? 'name:' + name : ''
  }
  return num(text) ? 'id:' + num(text) : 'name:' + text.toLowerCase()
}

function removeUser(idOrName) {
  const key = normalizeUserKey(idOrName)
  if (!key) return { ok: false, error: '无效的用户标识' }
  const before = doc.blocklist.users.length
  doc.blocklist.users = doc.blocklist.users.filter((u) => userKeyOf(u) !== key)
  reveal.userKeys.delete(key)
  if (doc.blocklist.users.length !== before) save()
  return { ok: true }
}

function setRevealAll(on) {
  reveal.all = !!on
  if (!on) {
    reveal.projectIds.clear()
    reveal.userKeys.clear()
  }
  emit()
}

function revealProject(id) {
  const n = num(id)
  if (!n) return
  reveal.projectIds.add(n)
  emit()
}

function revealUser(idOrName) {
  // 设置窗口里传的是已归一化的 key（id:123 / name:foo），这里必须原样认，
  // 否则 userKeyOf 会把它当成用户名，解掉的是一条不存在的记录
  const key = normalizeUserKey(idOrName)
  if (!key) return
  reveal.userKeys.add(key)
  emit()
}

function updateSettings(patch) {
  const next = Object.assign({}, patch || {})
  // unsloth 是嵌套对象：先和旧值合并再归一化，只传一半时不能把其余字段抹成默认
  if (next.unsloth) {
    next.unsloth = normalizeUnsloth(Object.assign({}, doc.settings.unsloth, next.unsloth))
  }
  if (next.lanShare) {
    next.lanShare = normalizeLanShare(Object.assign({}, doc.settings.lanShare, next.lanShare))
  }
  doc.settings = Object.assign({}, doc.settings, next)
  save()
}

function upsertAccount(account) {
  const id = String(account.id || '')
  if (!id) return { ok: false, error: '需要账号 id' }
  const existing = doc.accounts.find((a) => a.id === id)
  if (existing) Object.assign(existing, { name: account.name || existing.name, lastUsed: Date.now() })
  else doc.accounts.push({ id: id, name: account.name || id, createdAt: Date.now(), lastUsed: Date.now() })
  save()
  return { ok: true }
}

function removeAccount(id) {
  doc.accounts = doc.accounts.filter((a) => a.id !== id)
  save()
}

function snapshot() {
  const pure = require('../shared/pure')
  const raw = {
    projects: doc.blocklist.projects,
    users: doc.blocklist.users,
    reveal: { all: reveal.all, projectIds: Array.from(reveal.projectIds), userKeys: Array.from(reveal.userKeys) },
    clearBlockedMail: doc.settings.autoClearBlockedMail === true,
    showPageFab: doc.settings.showPageFab !== false
  }
  return {
    accounts: doc.accounts,
    settings: doc.settings,
    blocklist: JSON.parse(JSON.stringify(doc.blocklist)),
    reveal: JSON.parse(JSON.stringify(raw.reveal)),
    rulesState: pure.buildRulesState(pure.normalizeRules(raw))
  }
}

module.exports = {
  load,
  onChange,
  addProject,
  removeProject,
  addUser,
  removeUser,
  userKeyOf,
  setRevealAll,
  revealProject,
  revealUser,
  updateSettings,
  upsertAccount,
  removeAccount,
  snapshot,
  file: () => file
}
