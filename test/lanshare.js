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

// ---------------- 真的起一个 HTTP 代理，验证 CORS 与透传 ----------------
//
// 这一步用的是 src/main/lanshare.js 里真正的 proxyTo，不是复刻的实现。
// 为什么必须是 HTTP 代理而不是裸 TCP：手机的页面是 https，要 POST 到 http，
// 浏览器的两道关 —— 混合内容（客户端放开）和 CORS（这里解决）。
// Unsloth 的 OPTIONS 预检直接回 400，所以预检必须由代理自己答。

const http = require('node:http')

function listen(server, host) {
  return new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)))
}

function request(port, method, path, headers, body) {
  return new Promise((resolve) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', (d) => { buf += d })
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }))
    })
    req.on('error', (e) => resolve({ status: 0, headers: {}, body: String(e && e.message) }))
    if (body) req.write(body)
    req.end()
  })
}

async function main() {
  const seen = []
  const upstream = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => { body += d })
    req.on('end', () => {
      seen.push({ url: req.url, method: req.method, headers: req.headers, body: body })
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'yes' })
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'm' }] }))
        return
      }
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n')
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      res.writeHead(404)
      res.end('{}')
    })
  })
  const upPort = await listen(upstream, '127.0.0.1')

  const proxy = http.createServer(share.proxyTo('127.0.0.1', upPort))
  const pPort = await listen(proxy, '127.0.0.1')

  // ---- 1) 预检：代理自己答，不许转给上游 ----
  seen.length = 0
  const pre = await request(pPort, 'OPTIONS', '/v1/chat/completions', {
    origin: 'https://paratranz.cn',
    'access-control-request-method': 'POST',
    'access-control-request-headers': 'content-type,authorization'
  })
  check('预检：状态 204', pre.status, 204)
  check('预检：回显 Origin', pre.headers['access-control-allow-origin'], 'https://paratranz.cn')
  check('预检：带上凭证标记', pre.headers['access-control-allow-credentials'], 'true')
  ok('预检：允许 POST', String(pre.headers['access-control-allow-methods']).indexOf('POST') >= 0)
  ok('预检：允许 authorization 头', String(pre.headers['access-control-allow-headers']).indexOf('authorization') >= 0)
  check('预检：没有转给上游', seen.length, 0)

  // ---- 2) 普通请求：透传 + 回包补 CORS ----
  const got = await request(pPort, 'GET', '/v1/models', { origin: 'https://paratranz.cn' })
  check('GET：状态透传', got.status, 200)
  check('GET：回包有 ACAO', got.headers['access-control-allow-origin'], 'https://paratranz.cn')
  check('GET：上游自定义头保留', got.headers['x-upstream'], 'yes')
  ok('GET：内容没被动', got.body.indexOf('"id":"m"') > 0, got.body)

  // ---- 3) 鉴权头必须送到上游，origin 必须丢掉 ----
  seen.length = 0
  await request(pPort, 'POST', '/v1/chat/completions',
    { origin: 'https://paratranz.cn', authorization: 'Bearer sk-x', 'content-type': 'application/json' },
    JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }))
  const up = seen[0] || { headers: {} }
  check('上游：authorization 送到了', up.headers.authorization, 'Bearer sk-x')
  check('上游：origin 被丢掉', up.headers.origin, undefined)
  check('上游：host 改成目标地址', up.headers.host, '127.0.0.1:' + upPort)
  ok('上游：请求体原样', String(up.body).indexOf('"model":"m"') > 0, up.body)

  // ---- 4) SSE 也要能透传 ----
  const sse = await request(pPort, 'POST', '/v1/chat/completions',
    { origin: 'https://paratranz.cn', 'content-type': 'application/json' },
    JSON.stringify({ model: 'm', stream: true }))
  ok('SSE：内容完整', sse.body.indexOf('你好') > 0 && sse.body.indexOf('[DONE]') > 0, sse.body)
  check('SSE：也带 ACAO', sse.headers['access-control-allow-origin'], 'https://paratranz.cn')

  // ---- 5) 上游挂了要回 502，而不是让页面干等 ----
  upstream.close()
  await new Promise((r) => setTimeout(r, 60))
  const dead = await request(pPort, 'GET', '/v1/models', { origin: 'https://paratranz.cn' })
  check('上游挂了：502', dead.status, 502)
  ok('上游挂了：带可读的错误', dead.body.indexOf('转发失败') > 0, dead.body)
  check('上游挂了：仍然带 ACAO（否则浏览器只报 CORS，掩盖真实原因）',
    dead.headers['access-control-allow-origin'], 'https://paratranz.cn')

  // ---- 6) 没有 Origin 时退化成 * ----
  const bare = await request(pPort, 'GET', '/v1/models', {})
  check('无 Origin：ACAO 为 *', bare.headers['access-control-allow-origin'], '*')

  proxy.close()

  // ---- 7) start()/stop() 的状态机（绑的是私有地址，这里只验状态形状） ----
  const st0 = share.status()
  ok('未开启时 running=false', st0.running === false)
  check('未开启时没有地址', st0.address, '')
  share.stop()
  ok('stop 幂等', true)

  Module._load = origLoad
  try { fs.rmSync(userData, { recursive: true, force: true }) } catch (e) {}

  console.log((failed ? 'FAILED ' : 'ok ') + passed + ' passed, ' + failed + ' failed')
  process.exit(failed ? 1 : 0)
}

main().catch((e) => { console.error(e); process.exit(2) })
