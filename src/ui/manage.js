'use strict'

const $ = (id) => document.getElementById(id)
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
  status('已解除；被改写过的那几页会自动重新加载，有没写完的字时会在页面底部提示你手动刷')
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
      a.textContent = p.name || ('项目 ' + p.id)
      a.addEventListener('click', (e) => { e.preventDefault(); api.openSite({ url: p.url }) })
      name.appendChild(a)
    } else {
      name.textContent = p.name || ('项目 ' + p.id)
    }
    tr.appendChild(name)
    tr.appendChild(td(String(p.id)))
    tr.appendChild(td(time(p.addedAt)))
    const ops = td('ops')
    ops.appendChild(button(isRevealed('project', p.id) ? '已临时显示' : '临时显示', 'ghost', () => api.revealProject(p.id).then(apply).then(unblockHint)))
    ops.appendChild(button('删除', 'ghost', () => api.removeProject(p.id).then(unblockHint)))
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
    tr.appendChild(td(u.username || '(仅按 ID 屏蔽)', 'name'))
    tr.appendChild(td(String(u.id || '')))
    tr.appendChild(td(time(u.addedAt)))
    const ops = td('ops')
    ops.appendChild(button(isRevealed('user', key) ? '已临时显示' : '临时显示', 'ghost', () => api.revealUser(key).then(apply).then(unblockHint)))
    ops.appendChild(button('删除', 'ghost', () => api.removeUser(key).then(unblockHint)))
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
    li.textContent = '当前只有默认窗口。新增账号后可以同时登录多个账号并行翻译。'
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
    li.appendChild(button('打开窗口', '', () => api.openSite({ account: a.id })))
    li.appendChild(button('删除', 'ghost', () => {
      if (!confirm('删除账号「' + a.name + '」？该账号的登录状态会一并清除。')) return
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
  if ($('unslothAllowLan')) $('unslothAllowLan').checked = u.allowLan === true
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
    p.textContent = '还没有规则。不加规则就是整句翻译。'
    box.appendChild(p)
    return
  }
  rules.forEach((rule, idx) => {
    const row = document.createElement('div')
    row.className = 'rule-row'

    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = rule.enabled
    cb.title = '启用这条规则'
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
    inp.placeholder = '第 1 个捕获组送翻，例如 「([^」]*)」'
    inp.addEventListener('change', () => {
      const list = currentRules()
      if (!list[idx]) return
      list[idx].pattern = inp.value.trim()
      saveRules(list)
    })
    row.appendChild(inp)

    const pv = document.createElement('button')
    pv.className = 'ghost'
    pv.textContent = '预览'
    pv.addEventListener('click', () => previewOne(inp.value.trim()))
    row.appendChild(pv)

    const del = document.createElement('button')
    del.className = 'ghost'
    del.textContent = '删除'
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
    ? '命中规则，拆成 ' + res.rows.length + ' 段'
    : '没有规则命中，会整句送翻'
  out.appendChild(head)

  for (const row of res.rows) {
    const line = document.createElement('div')
    line.className = 'rule-seg ' + (row.translate ? 'seg-t' : 'seg-k')
    const tag = document.createElement('span')
    tag.className = 'seg-tag'
    tag.textContent = row.translate ? '送翻' : '保留'
    line.appendChild(tag)
    const code = document.createElement('code')
    code.textContent = row.text
    line.appendChild(code)
    if (row.term) {
      const t = document.createElement('span')
      t.className = 'seg-term'
      t.textContent = '术语 ' + row.term + ' → ' + row.termTranslation
      line.appendChild(t)
    }
    out.appendChild(line)
  }
}

function previewOne(pattern) {
  const sample = ($('ruleSample') && $('ruleSample').value) || ''
  if (!sample) {
    renderPreview({ error: '先在下面那个框里粘一条真实词条' })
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
    allowLan: $('unslothAllowLan') ? $('unslothAllowLan').checked : false,
    port: portText
  }, patch || {}).then((next) => {
    if (next) { snap = next; apply() }
    status('本机模型设置已保存')
    return next
  })
}


// ---------------- 共享给局域网 ----------------
let lanState = null

function renderLanShare(res) {
  if (!res) return
  lanState = res
  const cfg = res.settings || {}
  const st = res.status || {}
  if ($('lanShareOn')) $('lanShareOn').checked = cfg.enabled === true
  if ($('lanSharePort')) $('lanSharePort').value = String(cfg.port || 8889)
  if ($('lanShareAddr')) $('lanShareAddr').value = st.address || ''

  const line = $('lanShareState')
  if (line) {
    if (!cfg.enabled) line.textContent = '未开启'
    else if (st.error) line.textContent = st.error
    else if (st.running) line.textContent = '正在监听 ' + st.listenHost + ':' + st.listenPort +
      '（当前连接 ' + (st.active || 0) + '，累计 ' + (st.total || 0) + '）'
    else line.textContent = '已开启但没在监听'
  }
}

function refreshLanShare() {
  return api.lanShareGet().then(renderLanShare)
}

function saveLanShare(patch) {
  const body = Object.assign({
    enabled: $('lanShareOn') ? $('lanShareOn').checked : false,
    port: $('lanSharePort') ? Number($('lanSharePort').value) || 8889 : 8889
  }, patch || {})
  return api.lanShareSet(body).then((res) => {
    renderLanShare({ settings: res.settings, status: res.status, command: res.command })
    status(body.enabled ? '共享已开启' : '共享已关闭')
    return res
  })
}

function wireLanShare() {
  // 手机上（Android bridge）没有这条通道，整节连导航一起收起来。
  // 没人会在手机上部署模型，所以这不是「功能缺失」，是「不该出现在这儿」。
  if (typeof api.lanShareGet !== 'function') {
    if ($('secLanShare')) $('secLanShare').style.display = 'none'
    if ($('navLanShare')) $('navLanShare').style.display = 'none'
    return
  }
  if (!$('lanShareOn')) return
  $('lanShareOn').addEventListener('change', () => saveLanShare({}))
  $('lanSharePort').addEventListener('change', () => saveLanShare({}))
  $('lanShareCopy').addEventListener('click', () => {
    const addr = $('lanShareAddr').value
    if (!addr) {
      status('先开启共享')
      return
    }
    try {
      navigator.clipboard.writeText(addr)
      status('地址已复制')
    } catch (e) {
      $('lanShareAddr').select()
      status('按 Ctrl+C 复制')
    }
  })
  $('lanShareFirewall').addEventListener('click', () => {
    const port = $('lanSharePort') ? Number($('lanSharePort').value) || 8889 : 8889
    status('正在申请防火墙权限…')
    api.lanShareFirewall(port).then((res) => {
      status(res && res.ok ? '防火墙已放行端口 ' + port : ((res && res.error) || '放行失败'))
    })
  })
  refreshLanShare().catch(() => {})
  // 连接数会变，隔几秒刷一次
  setInterval(() => {
    if ($('lanShareOn') && $('lanShareOn').checked) refreshLanShare().catch(() => {})
  }, 3000)
}
// ---------------- 连接电脑上的模型（仅手机端） ----------------
// 手机上站点是 https、模型是 http，页面里直接 fetch 会被混合内容和 CORS 拦掉，
// 报错看不出真实原因。这里让原生发一次 GET /v1/models，把「地址不对」和
// 「浏览器策略拦了」区分开。桌面端没有这个通道，整节自动收起。

const LAN_CLIENT_KEY = 'pt.lanClient.addr'

function lanClientStored() {
  try { return window.localStorage.getItem(LAN_CLIENT_KEY) || '' } catch (e) { return '' }
}

function lanClientSave(addr) {
  try { window.localStorage.setItem(LAN_CLIENT_KEY, addr) } catch (e) {}
}

function wireLanClient() {
  if (typeof api.lanModelTest !== 'function') {
    if ($('secLanClient')) $('secLanClient').style.display = 'none'
    if ($('navLanClient')) $('navLanClient').style.display = 'none'
    return
  }
  if (!$('lanClientAddr')) return

  const saved = lanClientStored()
  if (saved) $('lanClientAddr').value = saved

  $('lanClientTest').addEventListener('click', () => {
    const addr = String($('lanClientAddr').value || '').trim()
    if (!addr) {
      $('lanClientState').textContent = '先填电脑的地址，比如 192.168.10.5:8889'
      return
    }
    lanClientSave(addr)
    $('lanClientState').textContent = '正在连接…'
    $('lanClientBase').value = ''
    api.lanModelTest(addr).then((res) => {
      if (!res) {
        $('lanClientState').textContent = '没有回应'
        return
      }
      if (!res.ok) {
        $('lanClientState').textContent = '连不上：' + (res.error || '未知原因')
        return
      }
      const models = Array.isArray(res.models) ? res.models : []
      $('lanClientBase').value = res.baseUrl || ''
      $('lanClientState').textContent = models.length
        ? '连上了，模型：' + models.join('、')
        : '连上了，但服务没报任何模型'
    }).catch((e) => {
      $('lanClientState').textContent = '连不上：' + (e && e.message ? e.message : e)
    })
  })

  $('lanClientCopy').addEventListener('click', () => {
    const v = $('lanClientBase').value
    if (!v) {
      status('先点测试')
      return
    }
    try {
      navigator.clipboard.writeText(v)
      status('已复制，粘到站点的「API 地址（端点）」里')
    } catch (e) {
      $('lanClientBase').select()
      status('按 Ctrl+C 复制')
    }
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
        renderPreview({ error: '先在框里粘一条真实词条' })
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
      tr.appendChild(td(p.kind === 'css' ? '样式' : '脚本'))
      tr.appendChild(td((p.matches || []).join(' ') || '全部页面'))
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
  $('pluginHint').textContent = '插件文件夹里的改动要重载窗口才生效'
}

function accountLabel(account) {
  if (!account || account === 'default') return '默认窗口'
  const a = ((snap && snap.accounts) || []).find((x) => x.id === account)
  return (a && a.name) || account
}

// 站点标题形如「术语 - 某项目 - ParaTranz」，提示里不需要那个尾巴
function pageTitleOf(t) {
  const stripped = String(t.title || '').replace(/\s*[-–]\s*ParaTranz\s*$/i, '').trim()
  return stripped || t.url
}

function renderTarget() {
  const btn = $('blockCurrent')
  const hint = $('blockCurrentHint')
  if (!btn || !hint) return Promise.resolve()
  return api.currentTarget().then((t) => {
    if (!t) {
      btn.disabled = true
      btn.textContent = '屏蔽当前页面'
      hint.textContent = '站点窗口当前不在项目页或用户页上'
      return
    }
    btn.disabled = false
    btn.textContent = (t.kind === 'project' ? '屏蔽本项目 ' : '屏蔽此用户 ') + t.id
    hint.textContent = accountLabel(t.account) + '：' + pageTitleOf(t)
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
  const list = [{ id: 'default', name: '默认窗口' }].concat((snap && snap.accounts) || [])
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
    $('loginState').textContent = who.logged ? ('已登录：' + (who.nickname || who.username)) : '未登录'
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
  wireSectionNav()
  $('blockCurrent').addEventListener('click', () => api.blockCurrent().then(apply).then(renderTarget))
  // 他是先在站点窗口翻到那一页、再切回这个窗口的，所以聚焦时重新读一次当前页面
  window.addEventListener('focus', renderTarget)
  $('revealAll').addEventListener('change', (e) => api.setRevealAll(e.target.checked).then(apply).then(() => { if (e.target.checked) unblockHint() }))
  $('addProject').addEventListener('click', () => {
    const id = Number($('projectId').value.trim())
    if (!Number.isFinite(id) || id <= 0) return status('请输入数字项目 ID', true)
    const res = api.addProject({ id: id, name: $('projectName').value.trim() })
    Promise.resolve(res).then((r) => {
      if (r && !r.ok) status(r.error, true)
      else { $('projectId').value = ''; $('projectName').value = ''; status('已加入屏蔽名单') }
    })
  })
  $('addUser').addEventListener('click', () => {
    const id = Number($('userId').value.trim())
    const name = $('userName').value.trim()
    const res = api.addUser({ id: Number.isFinite(id) && id > 0 ? id : null, username: name })
    Promise.resolve(res).then((r) => {
      if (r && !r.ok) status(r.error, true)
      else { $('userId').value = ''; $('userName').value = ''; status('已加入屏蔽名单') }
    })
  })
  $('addAccount').addEventListener('click', () => {
    const name = $('accountName').value.trim() || '账号'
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
    if (e.target.checked && !confirm('开启后，客户端会调用站点接口把被屏蔽者的会话标记为已读。这会改动服务器上的已读状态，且不可撤销。确认开启？')) {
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
    if ($('unslothAllowLan')) $('unslothAllowLan').addEventListener('change', () => saveUnsloth({}))
    if ($('unslothPort')) $('unslothPort').addEventListener('change', () => saveUnsloth({}))
    wireRules()
  wireLanShare()
  wireLanClient()
  }
  if (hasLocalModel) $('unslothProbe').addEventListener('click', () => {
    const btn = $('unslothProbe')
    const out = $('unslothState')
    const portText = ($('unslothPort') && $('unslothPort').value || '').trim()
    const port = Number(portText)
    btn.disabled = true
    out.textContent = '正在连接…'
    out.className = 'empty'
    api.unslothProbe(port > 0 ? Math.floor(port) : null).then((r) => {
      btn.disabled = false
      if (r && r.ok) {
        const list = (r.models || []).slice(0, 4).join('、')
        out.textContent = '连接成功（端口 ' + r.port + '）' +
          (list ? '，模型：' + list + ((r.models || []).length > 4 ? ' …' : '') : '') +
          (r.note ? '；' + r.note : '')
        out.className = ''
      } else {
        out.textContent = '连接失败：' + ((r && r.error) || '未知错误') +
          '。本机模型服务开着吗？端口对吗？'
        out.className = 'err'
      }
    }).catch((e) => {
      btn.disabled = false
      out.textContent = '连接失败：' + String(e && e.message ? e.message : e)
      out.className = 'err'
    })
  })
  $('export').addEventListener('click', () => api.exportList().then((r) => status(r.ok ? '已导出 ' + r.path : r.error, !r.ok)))
  $('import').addEventListener('click', () => api.importList().then((r) => {
    if (r.ok) status('导入完成，新增 ' + r.added + ' 条')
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
    $('loginState').textContent = '正在换取登录状态…'
    api.loginWithToken({ account: $('loginAccount').value, token: $('loginToken').value }).then((r) => {
      btn.disabled = false
      if (r.ok) {
        $('loginState').textContent = '已登录：' + r.nickname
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
  apply()
  wire()
})
