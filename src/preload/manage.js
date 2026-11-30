'use strict'

const { contextBridge, ipcRenderer } = require('electron')
const shared = require('../shared/unsloth')

const call = (channel, arg) => ipcRenderer.invoke(channel, arg)

contextBridge.exposeInMainWorld('ptManage', {
  get: () => call('manage:get'),
  addProject: (entry) => call('manage:add-project', entry),
  removeProject: (id) => call('manage:remove-project', id),
  addUser: (entry) => call('manage:add-user', entry),
  removeUser: (key) => call('manage:remove-user', key),
  revealProject: (id) => call('manage:reveal-project', id),
  revealUser: (key) => call('manage:reveal-user', key),
  currentTarget: () => call('manage:current-target'),
  blockCurrent: () => call('manage:block-current'),
  setRevealAll: (on) => call('manage:reveal-all', !!on),
  setSettings: (patch) => call('manage:settings', patch),
  openSite: (opts) => call('manage:open-site', opts),
  accountAdd: (name) => call('manage:account-add', name),
  accountRename: (msg) => call('manage:account-rename', msg),
  accountRemove: (id) => call('manage:account-remove', id),
  exportList: () => call('manage:export'),
  importList: () => call('manage:import'),
  loginWithToken: (msg) => call('login:token', msg),
  whoami: (account) => call('login:whoami', account),
  openTokenPage: () => call('login:open-token-page'),
  plugins: () => call('plugins:list'),
  togglePlugin: (msg) => call('plugins:toggle', msg),
  openPluginFolder: () => call('plugins:open-folder'),
  unslothProbe: (port) => call('unsloth:probe', port),
  // 预览翻译范围规则：切分逻辑只在 shared/rules.js 里有一份，页面不重复实现
  unslothPreview: (payload) => call('unsloth:preview', payload),
  // 表单 → 补丁的换算放在这儿：渲染进程 require 不到 shared，而这段逻辑
  // 一旦在页面里手写就容易被「铺一层旧快照」带偏（0.2.4 的勾选框弹回去就是这么来的）。
  unslothSave: (form, extra) => call('unsloth:save', shared.buildSavePatch(form, extra)),
  openWiki: () => call('app:open-wiki'),
  lanShareGet: () => call('lanshare:get'),
  lanShareSet: (patch) => call('lanshare:set', patch),
  lanShareFirewall: (port) => call('lanshare:firewall', port),
  onChanged: (fn) => {
    ipcRenderer.on('manage:changed', (e, snap) => fn(snap))
  }
})
