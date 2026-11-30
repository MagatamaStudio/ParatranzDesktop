'use strict'

const $ = (id) => document.getElementById(id)

// 界面多语言。i18n.js 在 manage.js 之前加载（见 manage.html）。
// 拿不到就退化成「原样显示中文」，不至于让整页崩掉。
const i18n = (typeof window !== 'undefined' && window.__ptI18n) || {
  t: (k) => k,
  setLocale: () => 'zh',
  applyDom: () => 0,
  LOCALES: ['zh'],
  NAMES: { zh: '中文' },
  current: () => 'zh'
}
const t = (key, params) => i18n.t(key, params)

let snap = null

function status(text, isError) {
  const el = $('status')
  el.textContent = text
  el.className = isError ? 'err' : ''
  if (text) setTimeout(() => { if (el.textContent === text) el.textContent = '' }, 4000)
}

// 解除之后会发生什么：被屏蔽引擎改写过的页面会自动重新加载一次；
// 页面上有没写完的字时不替你刷，改成给一条带按钮的提示。
function unblockHint() {
  status(t('status.unblocked'))
}

function time(v) {
  if (!v) return ''
  return new Date(v).toLocaleString('zh-CN', { hour12: false })
}

function userKey(u) {
  return u.id ? 'id:' + u.id : 'name:' + String(u.username || '').toLowerCase()
}

function isRevealed(kind, key) {
  if (!snap) return false
  if (snap.reveal.all) return true
  if (kind === 'project') return snap.reveal.projectIds.includes(Number(key))
  return snap.reveal.userKeys.includes(key)
}

function renderProjects() {
  const tbody = $('projectTable').querySelector('tbody')
  tbody.textContent = ''
  const list = (snap && snap.blocklist.projects) || []
  $('projectEmpty').classList.toggle('hidden', list.length > 0)
  for (const p of list) {
    const tr = document.createElement('tr')
    if (isRevealed('project', p.id)) tr.className = 'revealed'
    const name = td('name')
    if (p.url) {
      const a = document.createElement('a')
      a.href = '#'
      a.textContent = p.name || (t('sec.projects.namePrefix') + p.id)
      a.addEventListener('click', (e) => { e.preventDefault(); api.openSite({ url: p.url }) })
      name.appendChild(a)
    } else {
      name.textContent = p.name || (t('sec.projects.namePrefix') + p.id)
    }
    tr.appendChild(name)
    tr.appendChild(td(String(p.id)))
    tr.appendChild(td(time(p.addedAt)))
    const ops = td('ops')
    ops.appendChild(button(isRevealed('project', p.id) ? t('common.revealed') : t('common.reveal'), 'ghost', () => api.revealProject(p.id).then(apply).then(unblockHint)))
    ops.appendChild(button(t('common.delete'), 'ghost', () => api.removeProject(p.id).then(unblockHint)))
    tr.appendChild(ops)
    tbody.appendChild(tr)
  }
}

function renderUsers() {
  const tbody = $('userTable').querySelector('tbody')
  tbody.textContent = ''
  const list = (snap && snap.blocklist.users) || []
  $('userEmpty').classList.toggle('hidden', list.length > 0)
  for (const u of list) {
    const tr = document.createElement('tr')
    const key = userKey(u)
    if (isRevealed('user', key)) tr.className = 'revealed'
    tr.appendChild(td(u.username || t('sec.users.onlyId'), 'name'))
    tr.appendChild(td(String(u.id || '')))
    tr.appendChild(td(time(u.addedAt)))
    const ops = td('ops')
    ops.appendChild(button(isRevealed('user', key) ? t('common.revealed') : t('common.reveal'), 'ghost', () => api.revealUser(key).then(apply).then(unblockHint)))
    ops.appendChild(button(t('common.delete'), 'ghost', () => api.removeUser(key).then(unblockHint)))
    tr.appendChild(ops)
    tbody.appendChild(tr)
  }
}

function renderAccounts() {
  const ul = $('accountList')
  ul.textContent = ''
  const list = (snap && snap.accounts) || []
  if (!list.length) {
    const li = document.createElement('li')
    li.textContent = t('sec.accounts.onlyDefault')
    li.className = 'empty'
    ul.appendChild(li)
  }
  for (const a of list) {
    const li = document.createElement('li')
    const input = document.createElement('input')
    input.type = 'text'
    input.value = a.name
    input.addEventListener('change', () => api.accountRename({ id: a.id, name: input.value }))
    li.appendChild(input)
    li.appendChild(button(t('common.openWindow'), '', () => api.openSite({ account: a.id })))
    li.appendChild(button(t('common.delete'), 'ghost', () => {
      if (!confirm(t('sec.accounts.removeConfirm', { name: a.name }))) return
      api.accountRemove(a.id)
    }))
    ul.appendChild(li)
  }
}

function renderUnsloth() {
  // Android 上没有这一节，元素不存在
  if (!$('unslothOn')) return
  const u = (snap && snap.settings && snap.settings.unsloth) || {}
  $('unslothOn').checked = u.enabled === true
  if ($('unslothCompat')) $('unslothCompat').checked = u.compat === true
  if ($('unslothResolveNames')) $('unslothResolveNames').checked = u.resolveNames === true
  if ($('unslothTrimPunct')) $('unslothTrimPunct').checked = u.trimPunct !== false
  if ($('unslothKeepWidth')) $('unslothKeepWidth').checked = u.keepWidth !== false
  if ($('unslothKeepHalfPunct')) $('unslothKeepHalfPunct').checked = u.keepHalfPunct === true
  if ($('unslothPort')) $('unslothPort').value = u.port ? String(u.port) : ''
  renderRules()
}

// ---------------- 翻译范围规则 ----------------
// 每条规则一行：启用开关 + 正则输入框 + 预览 + 删除。
// 换算和切分都在主进程（shared/rules.js），页面只负责显示，免得两份逻辑跑偏。
function currentRules() {
  const u = (snap && snap.settings && snap.settings.unsloth) || {}
  return (Array.isArray(u.rules) ? u.rules : []).map((r) => ({
    id: r.id, pattern: r.pattern || '', enabled: r.enabled !== false
  }))
}

function saveRules(list) {
  return saveUnsloth({ rules: list })
}

function renderRules() {
  const box = $('ruleList')
  if (!box) return
  const rules = currentRules()
  box.textContent = ''
  if (!rules.length) {
    const p = document.createElement('p')
    p.className = 'empty'
    p.textContent = t('sec.rules.empty')
    box.appendChild(p)
    return
  }
  rules.forEach((rule, idx) => {
    const row = document.createElement('div')
    row.className = 'rule-row'

    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = rule.enabled
    cb.title = t('sec.rules.enableHint')
    cb.addEventListener('change', () => {
      const list = currentRules()
      if (!list[idx]) return
      list[idx].enabled = cb.checked
      saveRules(list)
    })
    row.appendChild(cb)

    const inp = document.createElement('input')
    inp.type = 'text'
    inp.className = 'rule-pattern'
    inp.value = rule.pattern
    inp.placeholder = t('sec.rules.patternPlaceholder')
    inp.addEventListener('change', () => {
      const list = currentRules()
      if (!list[idx]) return
      list[idx].pattern = inp.value.trim()
      saveRules(list)
    })
    row.appendChild(inp)

    const pv = document.createElement('button')
    pv.className = 'ghost'
    pv.textContent = t('sec.rules.rowPreview')
    pv.addEventListener('click', () => previewOne(inp.value.trim()))
    row.appendChild(pv)

    const del = document.createElement('button')
    del.className = 'ghost'
    del.textContent = t('sec.rules.rowDelete')
    del.addEventListener('click', () => {
      const list = currentRules()
      list.splice(idx, 1)
      saveRules(list)
    })
    row.appendChild(del)

    box.appendChild(row)
  })
}

function renderPreview(res, sample) {
  const out = $('rulePreviewOut')
  if (!out) return
  out.textContent = ''
  if (!res) return

  if (res.error) {
    const p = document.createElement('p')
    p.className = 'hint err'
    p.textContent = res.error
    out.appendChild(p)
    return
  }

  const head = document.createElement('p')
  head.className = 'hint'
  head.textContent = res.matched
    ? t('sec.rules.matched', { n: res.rows.length })
    : t('sec.rules.notMatched')
  out.appendChild(head)

  for (const row of res.rows) {
    const line = document.createElement('div')
    line.className = 'rule-seg ' + (row.translate ? 'seg-t' : 'seg-k')
    const tag = document.createElement('span')
    tag.className = 'seg-tag'
    tag.textContent = row.translate ? t('sec.rules.segTranslate') : t('sec.rules.segKeep')
    line.appendChild(tag)
    const code = document.createElement('code')
    code.textContent = row.text
    line.appendChild(code)
    if (row.term) {
      const t = document.createElement('span')
      t.className = 'seg-term'
      t.textContent = t('sec.rules.term', { term: row.term, translation: row.termTranslation })
      line.appendChild(t)
    }
    out.appendChild(line)
  }
}

function previewOne(pattern) {
  const sample = ($('ruleSample') && $('ruleSample').value) || ''
  if (!sample) {
    renderPreview({ error: t('sec.rules.needSample') })
    return
  }
  api.unslothPreview({ text: sample, rules: pattern ? [{ id: 'tmp', pattern: pattern, enabled: true }] : [] })
    .then((res) => renderPreview(res, sample))
    .catch((e) => renderPreview({ error: String(e && e.message ? e.message : e) }))
}

// 保存本机模型设置。只把表单里的值发出去，不带旧快照 —— 换算在 preload 里做
// （shared.buildSavePatch）。0.2.4 的 bug 就是在这儿把旧快照铺在了新值后面，
// 勾选框立刻弹回去。
//
// 这个函数必须待在模块作用域：wireRules() / saveRules() 在模块作用域引用它，
// 之前写在 wire() 里面，点「新增规则」就是 "saveUnsloth is not defined"，
// 界面上表现为按钮完全没反应。
function saveUnsloth(patch) {
  const portText = ($('unslothPort') && $('unslothPort').value || '').trim()
  return api.unslothSave({
    enabled: $('unslothOn').checked,
    compat: $('unslothCompat') ? $('unslothCompat').checked : false,
    resolveNames: $('unslothResolveNames') ? $('unslothResolveNames').checked : false,
    trimPunct: $('unslothTrimPunct') ? $('unslothTrimPunct').checked : true,
    keepWidth: $('unslothKeepWidth') ? $('unslothKeepWidth').checked : true,
    keepHalfPunct: $('unslothKeepHalfPunct') ? $('unslothKeepHalfPunct').checked : false,
    port: portText
  }, patch || {}).then((next) => {
    if (next) { snap = next; apply() }
    status(t('status.localSaved'))
    return next
  })
}


function wireRules() {
  if ($('ruleAdd')) {
    $('ruleAdd').addEventListener('click', () => {
      const list = currentRules()
      list.push({ id: 'r' + Date.now().toString(36), pattern: '', enabled: true })
      saveRules(list).then(() => {
        const inputs = document.querySelectorAll('#ruleList .rule-pattern')
        const last = inputs[inputs.length - 1]
        if (last) last.focus()
      })
    })
  }
  if ($('rulePreview')) {
    $('rulePreview').addEventListener('click', () => {
      const sample = ($('ruleSample') && $('ruleSample').value) || ''
      if (!sample) {
        renderPreview({ error: t('sec.rules.needSample') })
        return
      }
      api.unslothPreview({ text: sample, rules: currentRules() })
        .then((res) => renderPreview(res, sample))
        .catch((e) => renderPreview({ error: String(e && e.message ? e.message : e) }))
    })
  }
}

function renderSettings() {
  const s = (snap && snap.settings) || {}
  $('revealAll').checked = !!(snap && snap.reveal && snap.reveal.all)
  $('notifyOn').checked = s.notifications !== false
  $('notifyInterval').value = String(s.notifyIntervalSec || 45)
  $('closeToTray').checked = s.closeToTray !== false
  $('fabOn').checked = s.showPageFab !== false
  $('autoClearMail').checked = s.autoClearBlockedMail === true
  $('dumpShapes').checked = !!s.dumpShapes
}

function renderPlugins() {
  return api.plugins().then((list) => {
    const tbody = $('pluginTable').querySelector('tbody')
    tbody.textContent = ''
    $('pluginEmpty').classList.toggle('hidden', list.length > 0)
    for (const p of list) {
      const tr = document.createElement('tr')
      tr.appendChild(td(p.name, 'name'))
      tr.appendChild(td(p.kind === 'css' ? t('sec.plugins.kindStyle') : t('sec.plugins.kindScript')))
      tr.appendChild(td((p.matches || []).join(' ') || t('sec.plugins.allPages')))
      tr.appendChild(td(Math.round(p.bytes / 102.4) / 10 + ' KB'))
      const box = document.createElement('td')
      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.checked = p.enabled
      cb.addEventListener('change', () => api.togglePlugin({ file: p.file, enabled: cb.checked }).then(refreshPluginHint))
      box.appendChild(cb)
      tr.appendChild(box)
      tbody.appendChild(tr)
    }
    refreshPluginHint()
  })
}

function refreshPluginHint() {
  $('pluginHint').textContent = t('sec.plugins.reloadHint')
}

function accountLabel(account) {
  if (!account || account === 'default') return t('common.defaultWindow')
  const a = ((snap && snap.accounts) || []).find((x) => x.id === account)
  return (a && a.name) || account
}

// 站点标题形如「术语 - 某项目 - ParaTranz」，提示里不需要那个尾巴
function pageTitleOf(target) {
  const stripped = String(target.title || '').replace(/\s*[-–]\s*ParaTranz\s*$/i, '').trim()
  return stripped || target.url
}

function renderTarget() {
  const btn = $('blockCurrent')
  const hint = $('blockCurrentHint')
  if (!btn || !hint) return Promise.resolve()
  return api.currentTarget().then((target) => {
    if (!target) {
      btn.disabled = true
      btn.textContent = t('sec.blockCurrent.button')
      hint.textContent = t('sec.blockCurrent.notOnPage')
      return
    }
    btn.disabled = false
    btn.textContent = (target.kind === 'project' ? t('sec.blockCurrent.blockProject') : t('sec.blockCurrent.blockUser')) + target.id
    hint.textContent = accountLabel(target.account) + ': ' + pageTitleOf(target)
  })
}

function apply(next) {
  if (next) snap = next
  renderProjects()
  renderUsers()
  renderAccounts()
  renderSettings()
  renderUnsloth()
  renderLoginAccounts()
  renderPlugins()
  renderTarget()
}

function td(text, cls) {
  const el = document.createElement('td')
  el.textContent = text == null ? '' : String(text)
  if (cls) el.className = cls
  return el
}

function button(label, cls, onClick) {
  const b = document.createElement('button')
  b.textContent = label
  if (cls) b.className = cls
  b.addEventListener('click', onClick)
  return b
}

const api = window.ptManage

function renderLoginAccounts() {
  const sel = $('loginAccount')
  if (!sel) return
  const list = [{ id: 'default', name: t('common.defaultWindow') }].concat((snap && snap.accounts) || [])
  const previous = sel.value
  sel.textContent = ''
  for (const a of list) {
    const opt = document.createElement('option')
    opt.value = a.id
    opt.textContent = a.name || a.id
    sel.appendChild(opt)
  }
  if (previous) sel.value = previous
  api.whoami(sel.value).then((who) => {
    $('loginState').textContent = who.logged ? t('sec.login.loggedIn', { name: who.nickname || who.username }) : t('sec.login.notLogged')
    $('loginState').className = who.logged ? '' : 'empty'
  })
}

// 左侧分节导航：点一下滚到对应小节，滚动时高亮当前所在的节。
// 窗口里现在有 8 节，光靠滚太长，也容易找不到东西。
function wireSectionNav() {
  const links = Array.prototype.slice.call(document.querySelectorAll('.side a[data-sec]'))
  if (!links.length) return
  const pairs = []
  for (const a of links) {
    const el = $(a.dataset.sec)
    if (el) pairs.push({ a: a, el: el })
  }
  if (!pairs.length) return

  const setActive = (id) => {
    for (const p of pairs) p.a.classList.toggle('active', p.a.dataset.sec === id)
  }

  for (const p of pairs) {
    p.a.addEventListener('click', (e) => {
      e.preventDefault()
      p.a.blur()
      p.el.scrollIntoView({ block: 'start' })
      setActive(p.a.dataset.sec)
    })
  }

  // 高亮跟着滚动走：取「已经滚过顶部线」的最后一节
  const onScroll = () => {
    let current = pairs[0].a.dataset.sec
    for (const p of pairs) {
      if (p.el.getBoundingClientRect().top <= 60) current = p.a.dataset.sec
    }
    setActive(current)
  }
  window.addEventListener('scroll', onScroll, { passive: true })
  onScroll()
}

function wire() {
  // Android 的 bridge 没有本机模型这条通道（桌面端才有），把这一节藏起来，
  // 否则点一下就是 TypeError。
  const hasLocalModel = typeof api.unslothSave === 'function'
  if (!hasLocalModel) {
    if ($('unslothSection')) $('unslothSection').style.display = 'none'
    if ($('navUnsloth')) $('navUnsloth').style.display = 'none'
  }
  // 手机上的 bridge 没有这条通道，藏起来别让人点了没反应
  const wikiLink = $('openWiki')
  if (wikiLink && typeof api.openWiki === 'function') {
    wikiLink.addEventListener('click', (e) => {
      e.preventDefault()
      api.openWiki()
    })
  } else if (wikiLink) {
    wikiLink.style.display = 'none'
  }
  // ---- 界面语言 ----
  if ($('uiLanguage')) {
    $('uiLanguage').addEventListener('change', () => {
      const val = $('uiLanguage').value
      i18n.setLocale(val)
      i18n.applyDom(document)
      // 动态生成的内容（列表、预览）要重新渲染一次才会跟着换语言
      apply()
      api.setSettings({ language: val }).then((next) => { snap = next; status(t('status.saved')) })
    })
  }
  wireSectionNav()
  $('blockCurrent').addEventListener('click', () => api.blockCurrent().then(apply).then(renderTarget))
  // 他是先在站点窗口翻到那一页、再切回这个窗口的，所以聚焦时重新读一次当前页面
  window.addEventListener('focus', renderTarget)
  $('revealAll').addEventListener('change', (e) => api.setRevealAll(e.target.checked).then(apply).then(() => { if (e.target.checked) unblockHint() }))
  $('addProject').addEventListener('click', () => {
    const id = Number($('projectId').value.trim())
    if (!Number.isFinite(id) || id <= 0) return status(t('status.needProjectId'), true)
    const res = api.addProject({ id: id, name: $('projectName').value.trim() })
    Promise.resolve(res).then((r) => {
      if (r && !r.ok) status(r.error, true)
      else { $('projectId').value = ''; $('projectName').value = ''; status(t('status.added')) }
    })
  })
  $('addUser').addEventListener('click', () => {
    const id = Number($('userId').value.trim())
    const name = $('userName').value.trim()
    const res = api.addUser({ id: Number.isFinite(id) && id > 0 ? id : null, username: name })
    Promise.resolve(res).then((r) => {
      if (r && !r.ok) status(r.error, true)
      else { $('userId').value = ''; $('userName').value = ''; status(t('status.added')) }
    })
  })
  $('addAccount').addEventListener('click', () => {
    const name = $('accountName').value.trim() || t('sec.accounts.defaultName')
    api.accountAdd(name).then((next) => {
      $('accountName').value = ''
      apply(next)
      api.openSite({ account: (next.accounts[next.accounts.length - 1] || {}).id })
    })
  })
  $('notifyOn').addEventListener('change', (e) => api.setSettings({ notifications: e.target.checked }))
  $('notifyInterval').addEventListener('change', (e) => api.setSettings({ notifyIntervalSec: Number(e.target.value) }))
  $('closeToTray').addEventListener('change', (e) => api.setSettings({ closeToTray: e.target.checked }))
  $('fabOn').addEventListener('change', (e) => api.setSettings({ showPageFab: e.target.checked }))
  $('autoClearMail').addEventListener('change', (e) => {
    if (e.target.checked && !confirm(t('sec.behavior.autoClearConfirm'))) {
      e.target.checked = false
      return
    }
    api.setSettings({ autoClearBlockedMail: e.target.checked })
  })
  $('dumpShapes').addEventListener('change', (e) => api.setSettings({ dumpShapes: e.target.checked }))

  if (hasLocalModel) {
    $('unslothOn').addEventListener('change', () => saveUnsloth({}))
    if ($('unslothCompat')) $('unslothCompat').addEventListener('change', () => saveUnsloth({}))
    if ($('unslothResolveNames')) $('unslothResolveNames').addEventListener('change', () => saveUnsloth({}))
    if ($('unslothTrimPunct')) $('unslothTrimPunct').addEventListener('change', () => saveUnsloth({}))
    if ($('unslothKeepWidth')) $('unslothKeepWidth').addEventListener('change', () => saveUnsloth({}))
    if ($('unslothKeepHalfPunct')) $('unslothKeepHalfPunct').addEventListener('change', () => saveUnsloth({}))
    if ($('unslothPort')) $('unslothPort').addEventListener('change', () => saveUnsloth({}))
    wireRules()
  }
  if (hasLocalModel) $('unslothProbe').addEventListener('click', () => {
    const btn = $('unslothProbe')
    const out = $('unslothState')
    const portText = ($('unslothPort') && $('unslothPort').value || '').trim()
    const port = Number(portText)
    btn.disabled = true
    out.textContent = t('sec.local.connecting')
    out.className = 'empty'
    api.unslothProbe(port > 0 ? Math.floor(port) : null).then((r) => {
      btn.disabled = false
      if (r && r.ok) {
        const list = (r.models || []).slice(0, 4).join('、')
        out.textContent = t('sec.local.probeOk', { port: r.port }) +
          (list ? t('sec.local.probeModels', { models: list }) + ((r.models || []).length > 4 ? ' …' : '') : '') +
          (r.note ? '；' + r.note : '')
        out.className = ''
      } else {
        out.textContent = t('sec.local.probeFail', { error: (r && r.error) || t('sec.local.unknownError') }) +
          t('sec.local.probeFailHint')
        out.className = 'err'
      }
    }).catch((e) => {
      btn.disabled = false
      out.textContent = t('sec.local.probeFail', { error: String(e && e.message ? e.message : e) })
      out.className = 'err'
    })
  })
  $('export').addEventListener('click', () => api.exportList().then((r) => status(r.ok ? t('status.exportedPath', { path: r.path }) : r.error, !r.ok)))
  $('import').addEventListener('click', () => api.importList().then((r) => {
    if (r.ok) status(t('status.imported', { n: r.added }))
    else status(r.error, true)
  }))
  $('openSite').addEventListener('click', () => api.openSite({}))
  $('openPluginFolder').addEventListener('click', () => api.openPluginFolder())
  $('refreshPlugins').addEventListener('click', () => renderPlugins())
  $('loginAccount').addEventListener('change', renderLoginAccounts)
  $('openTokenPage').addEventListener('click', () => api.openTokenPage())
  $('doLogin').addEventListener('click', () => {
    const btn = $('doLogin')
    btn.disabled = true
    $('loginState').textContent = t('sec.login.exchanging')
    api.loginWithToken({ account: $('loginAccount').value, token: $('loginToken').value }).then((r) => {
      btn.disabled = false
      if (r.ok) {
        $('loginState').textContent = t('sec.login.loggedIn', { name: r.nickname })
        $('loginState').className = ''
        $('loginToken').value = ''
        api.openSite({ account: $('loginAccount').value })
      } else {
        $('loginState').textContent = r.error
        $('loginState').className = 'err'
      }
    })
  })
  api.onChanged((next) => { snap = next; apply() })
}

api.get().then((next) => {
    snap = next
    // 先把语言定下来，再渲染，避免中文闪一下
    const lang = (next && next.settings && next.settings.language) || 'auto'
    i18n.setLocale(lang)
    if ($('uiLanguage')) $('uiLanguage').value = lang
    i18n.applyDom(document)
    apply()
  wire()
})
