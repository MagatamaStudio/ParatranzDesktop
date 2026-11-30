'use strict'

// 顶栏按钮。逻辑很薄：点一下就把动作发给主进程，由主进程转给下面的站点视图；
// 站点视图的导航状态回推到这里，只用来决定后退/前进能不能点。

const bar = document.getElementById('bar')
const api = window.ptToolbar || { nav() {}, menu() {}, onState() {} }

function icon(body) {
  return '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + body + '</svg>'
}

const BUTTONS = [
  ['back', '后退', icon('<path d="M13 8H3"/><path d="M7.5 3.5 3 8l4.5 4.5"/>')],
  ['forward', '前进', icon('<path d="M3 8h10"/><path d="M8.5 3.5 13 8l-4.5 4.5"/>')],
  ['reload', '刷新', icon('<path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 3.2v3.3H9.7"/>')],
  ['home', '返回主页', icon('<path d="M3 7.2 8 3l5 4.2"/><path d="M4.5 6.5V13h7V6.5"/>' +
    '<path d="M6.8 13V9.8h2.4V13"/>')]
]

const MENU_ICON = icon('<path d="M4 5h8"/><path d="M4 8h8"/><path d="M4 11h8"/>')

const byAct = {}

function addButton(act, label, svg, cls) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.title = label
  btn.setAttribute('aria-label', label)
  if (cls) btn.className = cls
  btn.innerHTML = svg
  btn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    api.nav(act)
  })
  bar.appendChild(btn)
  byAct[act] = btn
  return btn
}

for (const [act, label, svg] of BUTTONS) {
  if (act === 'home') {
    const sep = document.createElement('span')
    sep.className = 'sep'
    bar.appendChild(sep)
  }
  addButton(act, label, svg)
}

// 中间留一条可拖动的空白，整个窗口靠它拖
const drag = document.createElement('div')
drag.className = 'drag'
bar.appendChild(drag)

const menuBtn = document.createElement('button')
menuBtn.type = 'button'
menuBtn.className = 'menu'
menuBtn.title = '菜单'
menuBtn.setAttribute('aria-label', '菜单')
menuBtn.innerHTML = MENU_ICON
menuBtn.addEventListener('click', (e) => {
  e.preventDefault()
  e.stopPropagation()
  api.menu()
})
bar.appendChild(menuBtn)

api.onState((state) => {
  if (byAct.back) byAct.back.disabled = !state.canGoBack
  if (byAct.forward) byAct.forward.disabled = !state.canGoForward
})

byAct.back.disabled = true
byAct.forward.disabled = true
