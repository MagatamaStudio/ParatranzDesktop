'use strict'

// 把本机模型共享给同一局域网里的设备（手机）。
//
// 为什么需要这个：Unsloth 这类服务只绑 127.0.0.1，局域网里连不到。
// 这里在本机开一个转发，把连接转给 127.0.0.1:<模型端口>。
//
// 为什么是 HTTP 代理而不是裸 TCP 转发：
//   手机上的页面是 https://paratranz.cn，它要 POST 到 http://192.168.x.x:8889，
//   浏览器会连过两关 —— 混合内容和 CORS。
//   混合内容由客户端那边放开，CORS 必须在这里解决：
//   Unsloth 的 OPTIONS 预检直接回 400，响应里也没有 Access-Control-Allow-Origin。
//   所以这个代理要自己答预检，并在回包里补上 CORS 头。
//
// 刻意只绑那一个私有地址，不绑 0.0.0.0：
//   绑 0.0.0.0 会把回环以外的所有网卡一起暴露（包括 VPN、虚拟网卡），
//   用户以为自己只开了「局域网」，实际开了「所有网卡」。

const http = require('node:http')
const os = require('node:os')
const { execFile } = require('node:child_process')

const DEFAULT_PORT = 8889
const MIN_PORT = 1024
const MAX_PORT = 65535

// 虚拟网卡常见的名字片段。这些地址不是「同一个 WiFi 里的手机能连到的那张网卡」。
const VIRTUAL_HINTS = ['radmin', 'vmware', 'virtualbox', 'vethernet', 'hyper-v',
  'tap', 'tun', 'zerotier', 'tailscale', 'wsl', 'docker', 'loopback']

// 转发上去时要丢的头：这些是浏览器专属或会干扰上游的判断。
// authorization / x-api-key 绝不能丢 —— 站点自定义模型里填的 Key 得送到服务端。
const DROP_REQUEST_HEADERS = ['host', 'origin', 'referer', 'cookie', 'content-length',
  'accept-encoding', 'connection', 'keep-alive', 'proxy-connection']

// 上游回包里要让位给我们的 CORS 头的字段
const DROP_RESPONSE_HEADERS = ['access-control-allow-origin', 'access-control-allow-methods',
  'access-control-allow-headers', 'access-control-allow-credentials', 'access-control-max-age',
  'connection', 'keep-alive', 'transfer-encoding']

let server = null
let current = null
const stats = { total: 0, active: 0 }

function validPort(value) {
  const n = Number(value)
  return Number.isInteger(n) && n >= MIN_PORT && n <= MAX_PORT ? n : null
}

/**
 * 网络地址打分，数字越小越优先。
 *   192.168/16 → 0（家用路由器最常见）
 *   10/8       → 1
 *   172.16/12  → 2
 * 其余（公网、VPN 段、自动私有地址）不参与。
 */
function scoreOf(address) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(address || ''))
  if (!m) return null
  const a = Number(m[1])
  const b = Number(m[2])
  const d = Number(m[4])
  if (a > 255 || b > 255 || Number(m[3]) > 255 || d > 255) return null
  if (d === 0 || d === 255) return null
  if (a === 192 && b === 168) return 0
  if (a === 10) return 1
  if (a === 172 && b >= 16 && b <= 31) return 2
  return null
}

/**
 * 挑一个局域网地址。接口表可以由调用方传进来（测试用）。
 */
function pickLanAddress(interfaces) {
  const all = interfaces || os.networkInterfaces()
  const candidates = []
  for (const name of Object.keys(all)) {
    const lower = String(name).toLowerCase()
    if (VIRTUAL_HINTS.some((h) => lower.indexOf(h) >= 0)) continue
    for (const info of all[name] || []) {
      if (!info || info.internal) continue
      if (info.family !== 'IPv4' && info.family !== 4) continue
      const score = scoreOf(info.address)
      if (score === null) continue
      candidates.push({ address: info.address, iface: name, score })
    }
  }
  if (!candidates.length) return null
  candidates.sort((x, y) => (x.score - y.score) || x.address.localeCompare(y.address))
  return { address: candidates[0].address, iface: candidates[0].iface }
}

/**
 * 回给浏览器的 CORS 头。
 * 用回显 Origin 而不是 `*`：一旦带凭证，`*` 是非法的，回显才能两边都兼容。
 */
function corsHeaders(origin) {
  const allow = origin && origin !== 'null' ? origin : '*'
  const out = {
    'access-control-allow-origin': allow,
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, x-api-key, accept, x-requested-with',
    'access-control-max-age': '600',
    'vary': 'origin'
  }
  if (allow !== '*') out['access-control-allow-credentials'] = 'true'
  return out
}

function status() {
  return {
    running: Boolean(server),
    listenHost: current ? current.listenHost : '',
    listenPort: current ? current.listenPort : 0,
    targetHost: current ? current.targetHost : '127.0.0.1',
    targetPort: current ? current.targetPort : 0,
    address: current && current.listenHost ? 'http://' + current.listenHost + ':' + current.listenPort + '/v1' : '',
    total: stats.total,
    active: stats.active,
    lan: pickLanAddress(),
    error: current ? current.error : null
  }
}

function stop() {
  if (server) {
    try { server.close() } catch (e) {}
    server = null
  }
  stats.active = 0
  current = null
}

function proxyTo(targetHost, targetPort) {
  return (req, res) => {
    const origin = req.headers.origin || ''
    stats.total++
    stats.active++

    const done = () => { stats.active = Math.max(0, stats.active - 1) }
    res.on('close', done)

    // 预检自己答，不要转给上游 —— Unsloth 那边直接 400
    if (String(req.method || '').toUpperCase() === 'OPTIONS') {
      res.writeHead(204, Object.assign({ 'content-length': '0' }, corsHeaders(origin)))
      res.end()
      return
    }

    const headers = {}
    for (const k of Object.keys(req.headers)) {
      if (DROP_REQUEST_HEADERS.indexOf(String(k).toLowerCase()) >= 0) continue
      headers[k] = req.headers[k]
    }
    headers.host = targetHost + ':' + targetPort

    const up = http.request({
      hostname: targetHost,
      port: targetPort,
      path: req.url,
      method: req.method,
      headers: headers
    }, (upRes) => {
      const out = {}
      for (const k of Object.keys(upRes.headers)) {
        if (DROP_RESPONSE_HEADERS.indexOf(String(k).toLowerCase()) >= 0) continue
        out[k] = upRes.headers[k]
      }
      Object.assign(out, corsHeaders(origin))
      try {
        res.writeHead(upRes.statusCode || 502, out)
      } catch (e) {}
      // 直接 pipe，SSE 的分块才能一段段吐给页面
      upRes.pipe(res)
    })

    up.on('error', (e) => {
      if (res.headersSent) { try { res.destroy() } catch (err) {} return }
      const body = JSON.stringify({
        error: '转发失败：' + (e && e.message ? e.message : e) + '（本机模型服务开着吗？）'
      })
      try {
        res.writeHead(502, Object.assign({ 'content-type': 'application/json; charset=utf-8' }, corsHeaders(origin)))
        res.end(body)
      } catch (err) {}
    })

    req.on('aborted', () => { try { up.destroy() } catch (e) {} })
    req.pipe(up)
  }
}

/**
 * 开代理。port 是局域网侧端口，targetPort 是本机模型端口。
 * 返回 status()。失败时 status().error 有原因。
 */
function start(options) {
  const opts = options || {}
  const listenPort = validPort(opts.port) || DEFAULT_PORT
  const targetPort = validPort(opts.targetPort) || 8888
  const targetHost = String(opts.targetHost || '127.0.0.1')

  stop()

  const lan = pickLanAddress()
  if (!lan) {
    current = { error: '这台机器没有可用的局域网地址（没连 WiFi / 网线？）' }
    return Promise.resolve(status())
  }

  return new Promise((resolve) => {
    let settled = false
    const finish = (err) => {
      if (settled) return
      settled = true
      if (err) {
        stop()
        current = { error: err }
        resolve(status())
        return
      }
      resolve(status())
    }

    const srv = http.createServer(proxyTo(targetHost, targetPort))

    srv.on('clientError', (err, socket) => {
      try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n') } catch (e) {}
    })

    srv.on('error', (e) => {
      const msg = e && e.code === 'EADDRINUSE'
        ? '端口 ' + listenPort + ' 被占用了，换一个'
        : '监听 ' + lan.address + ':' + listenPort + ' 失败：' + (e && e.message ? e.message : e)
      finish(msg)
    })

    // 只绑局域网那张网卡，不绑 0.0.0.0
    srv.listen(listenPort, lan.address, () => {
      server = srv
      current = {
        listenHost: lan.address,
        listenPort: listenPort,
        targetHost: targetHost,
        targetPort: targetPort,
        error: null
      }
      finish(null)
    })
  })
}

/** 防火墙命令的纯文本版本，给界面「复制命令」用。 */
function firewallCommand(port) {
  const p = validPort(port) || DEFAULT_PORT
  return 'netsh advfirewall firewall add rule name="ParatranzDesktop LAN ' + p +
    '" dir=in action=allow protocol=TCP localport=' + p
}

/**
 * 申请防火墙入站放行。要管理员权限，所以用 UAC 提权跑 netsh。
 */
function ensureFirewall(port) {
  const p = validPort(port) || DEFAULT_PORT
  const rule = 'ParatranzDesktop LAN ' + p
  const argList = 'advfirewall firewall add rule name="' + rule +
    '" dir=in action=allow protocol=TCP localport=' + p
  const script = "Start-Process -FilePath 'netsh' -ArgumentList '" + argList + "' -Verb RunAs -Wait"
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 60000 },
      (err) => {
        if (err) {
          resolve({ ok: false, error: '添加防火墙规则失败（可能是取消了 UAC 授权）', rule: rule })
          return
        }
        resolve({ ok: true, rule: rule })
      })
  })
}

module.exports = {
  start,
  stop,
  status,
  pickLanAddress,
  scoreOf,
  validPort,
  corsHeaders,
  proxyTo,
  firewallCommand,
  ensureFirewall,
  DEFAULT_PORT,
  MIN_PORT,
  MAX_PORT
}
