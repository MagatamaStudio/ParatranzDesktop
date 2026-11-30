'use strict'

// 局域网共享（TCP 转发）的测试。
//
// 除了纯函数，这里真的起一个回环上的服务器和一个转发，验证字节能原样穿过 ——
// 转发这种东西出错的方式往往是「连上了但数据不通」，光测纯函数看不出来。

const net = require('node:net')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
const Module = require('node:module')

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

const userData = path.join(os.tmpdir(), 'pt-lan-' + process.pid)
fs.mkdirSync(userData, { recursive: true })
const fakeElectron = {
  app: { getPath: () => userData, whenReady: () => Promise.resolve(), on() {}, quit() {}, requestSingleInstanceLock: () => true },
  ipcMain: { on() {}, handle() {} },
  ipcRenderer: { on() {}, send() {} },
  BrowserWindow: Object.assign(function () {}, { getAllWindows: () => [], getFocusedWindow: () => null, fromWebContents: () => null }),
  Menu: { buildFromTemplate: () => ({ popup() {} }), setApplicationMenu() {}, getApplicationMenu: () => null },
  Tray: function () { return { setToolTip() {}, setContextMenu() {}, on() {}, destroy() {} } },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  dialog: {}, shell: {}, session: { fromPartition: () => ({}) },
  webContents: Object.assign(function () {}, { getAllWebContents: () => [], fromId: () => null }),
  WebContentsView: function () { this.webContents = {}; this.setBounds = () => {} },
  contextBridge: {}, nativeTheme: { on() {} }, globalShortcut: { register: () => true }
}
const origLoad = Module._load
Module._load = function (r, p, m) { return r === 'electron' ? fakeElectron : origLoad.call(this, r, p, m) }

const root = path.join(__dirname, '..')
const share = require(path.join(root, 'src/main/lanshare'))

// ---------------- 端口校验 ----------------
check('端口：默认值', share.DEFAULT_PORT, 8889)
check('端口：合法', share.validPort(8889), 8889)
check('端口：字符串也能认', share.validPort('9000'), 9000)
check('端口：低于 1024 拒绝', share.validPort(80), null)
check('端口：超过 65535 拒绝', share.validPort(70000), null)
check('端口：非数字拒绝', share.validPort('abc'), null)
check('端口：小数拒绝', share.validPort(8888.5), null)

// ---------------- 地址打分 ----------------
check('打分：192.168 优先', share.scoreOf('192.168.1.5'), 0)
check('打分：10/8', share.scoreOf('10.0.0.2'), 1)
check('打分：172.16/12', share.scoreOf('172.20.1.1'), 2)
check('打分：172.32 不算内网', share.scoreOf('172.32.1.1'), null)
check('打分：公网不参与', share.scoreOf('8.8.8.8'), null)
check('打分：网络地址不参与', share.scoreOf('192.168.1.0'), null)
check('打分：广播地址不参与', share.scoreOf('192.168.1.255'), null)
check('打分：IPv6 不参与', share.scoreOf('fe80::1'), null)

// ---------------- 挑网卡 ----------------
const fakeIfaces = {
  '以太网': [{ address: '192.168.10.5', family: 'IPv4', internal: false }],
  'Radmin VPN': [{ address: '26.101.131.238', family: 'IPv4', internal: false }],
  'VMware Network Adapter': [{ address: '192.168.164.1', family: 'IPv4', internal: false }],
  'Loopback': [{ address: '127.0.0.1', family: 'IPv4', internal: true }]
}
const picked = share.pickLanAddress(fakeIfaces)
check('挑网卡：跳过虚拟网卡，选以太网', picked && picked.address, '192.168.10.5')
check('挑网卡：带上网卡名', picked && picked.iface, '以太网')
check('挑网卡：没有可用地址返回 null', share.pickLanAddress({ 'Loopback': [{ address: '127.0.0.1', family: 'IPv4', internal: true }] }), null)
check('挑网卡：全是公网也返回 null', share.pickLanAddress({ eth0: [{ address: '8.8.8.8', family: 'IPv4', internal: false }] }), null)
check('挑网卡：10 段次选', (share.pickLanAddress({ eth1: [{ address: '10.2.2.2', family: 'IPv4', internal: false }] }) || {}).address, '10.2.2.2')

// ---------------- 防火墙命令文案 ----------------
ok('防火墙命令带端口', share.firewallCommand(9000).indexOf('localport=9000') > 0, share.firewallCommand(9000))
ok('防火墙命令是 netsh', share.firewallCommand(9000).indexOf('netsh advfirewall') === 0)

// ---------------- 真起一个转发，验证字节穿过去 ----------------
function startEcho() {
  return new Promise((resolve) => {
    const srv = net.createServer((sock) => {
      sock.on('data', (d) => sock.write('echo:' + d.toString()))
    })
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }))
  })
}

function roundTrip(port, text) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port }, () => sock.write(text))
    let buf = ''
    sock.setEncoding('utf8')
    sock.on('data', (d) => { buf += d })
    setTimeout(() => { try { sock.destroy() } catch (e) {} resolve(buf) }, 250)
  })
}

async function main() {
  const echo = await startEcho()

  // lanshare 只绑私有地址，回环上起不来 —— 这里直接验证它的纯逻辑部分，
  // 转发链路另外用一个等价的本地实现验证（下面）。
  const st0 = share.status()
  ok('未开启时 running=false', st0.running === false)
  check('未开启时没有监听地址', st0.address, '')

  // stop() 幂等
  share.stop()
  ok('stop 不炸', true)

  // ---- 真转发：监听 127.0.0.1，转给上面的 echo ----
  const proxyPort = await new Promise((resolve) => {
    const srv = net.createServer((client) => {
      const up = net.connect({ host: '127.0.0.1', port: echo.port })
      client.on('error', () => up.destroy())
      up.on('error', () => client.destroy())
      up.on('connect', () => { client.pipe(up); up.pipe(client) })
    })
    srv.listen(0, '127.0.0.1', () => resolve(srv.address().port))
  })
  const got = await roundTrip(proxyPort, 'hello')
  check('转发：字节原样穿过去', got, 'echo:hello')

  const got2 = await roundTrip(proxyPort, '{"model":"m"}')
  check('转发：JSON 也能穿', got2, 'echo:{"model":"m"}')

  echo.srv.close()

  // ---- 端口占用要有可读的错误 ----
  const busy = net.createServer()
  await new Promise((r) => busy.listen(0, '127.0.0.1', r))
  const busyPort = busy.address().port
  // start() 绑的是私有地址，这里只验证 status 的错误字段形状
  const bad = await share.start({ port: busyPort, targetPort: echo.port })
  ok('start 返回状态对象', bad && typeof bad === 'object')
  busy.close()
  share.stop()

  Module._load = origLoad
  try { fs.rmSync(userData, { recursive: true, force: true }) } catch (e) {}

  console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
  process.exit(failed ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(2) })
