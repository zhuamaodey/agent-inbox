import http from 'node:http'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { InboxError, locateCodex } from './src/codex.mjs'
import { Inbox } from './src/inbox.mjs'

const assets = new Map([['/', ['index.html', 'text/html']], ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']], ['/logo.svg', ['logo.svg', 'image/svg+xml']]])

async function payload(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json')
    throw new InboxError('仅支持 JSON。', 415)
  const chunks = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > 65536) throw new InboxError('请求过大。', 413)
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new InboxError('JSON 无效。', 400) }
}

export function createServer(inbox) {
  return http.createServer(async (req, res) => {
    const host = '127.0.0.1:' + req.socket.localPort
    const origin = 'http://' + host
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
    const json = (value, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(value))
    }
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin))
        throw new InboxError('仅限本机页面。', 403)
      if (req.method === 'GET' && assets.has(req.url)) {
        const [file, mime] = assets.get(req.url)
        const content = readFileSync(new URL('./public/' + file, import.meta.url))
        res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' })
        return res.end(content)
      }
      if (req.headers['x-inbox'] !== '1' || (req.method === 'POST' && req.headers.origin !== origin))
        throw new InboxError('请从本机入口访问。', 403)
      const route = /^\/api\/threads(?:\/([0-9a-f-]{36})(?:\/(messages|release))?)?$/.exec(req.url)
      if (route) {
        const [, id, action] = route
        if (req.method === 'GET' && !action) return json(id ? await inbox.detail(id) : inbox.list())
        if (req.method === 'POST' && (!id || action))
          return json(await inbox.perform(id, action || 'new', await payload(req)), 202)
      }
      json({ error: '找不到接口。' }, 404)
    } catch (error) {
      if (error instanceof InboxError) json({ error: error.message }, error.status)
      else {
        console.error('读取或执行失败', error.code || error.name)
        json({ error: '本机数据暂不可用，请检查 Codex 版本和访问权限。' }, 500)
      }
    }
  })
}

export function settings() {
  const home = resolve(process.env.CODEX_HOME || join(process.env.USERPROFILE || homedir(), '.codex'))
  const defaultCwd = 'E:\\Codex生成'
  const cwd = realpathSync(process.env.INBOX_CWD || (existsSync(defaultCwd) ? defaultCwd : process.cwd()))
  if (/^e:[\\/]work(?:[\\/]|$)/i.test(cwd)) throw new Error('请选择个人工作目录。')
  return { home, cwd, exe: locateCodex(), env: { ...process.env, CODEX_HOME: home } }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const port = Number(process.env.INBOX_PORT || 43127)
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || [13094,13095,13092,64994,64995,3456].includes(port))
    throw new Error('请选择未占用的本地端口。')
  const url = 'http://127.0.0.1:' + port + '/'
  function open() {
    console.log('Agent Inbox  ' + url)
    if (process.argv.includes('--open') && process.platform === 'win32') {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Start-Process '" + url + "'"],
        { windowsHide: true }, err => { if (err) console.log('请在浏览器打开上方地址。') })
    }
  }
  const options = settings()
  if (!existsSync(join(options.home, 'state_5.sqlite'))) throw new Error('找不到 state_5.sqlite，请先用本机 Codex 开一次聊天。')
  const inbox = new Inbox(options)
  const server = createServer(inbox)
  server.once('error', async err => {
    inbox.close()
    if (err.code === 'EADDRINUSE') {
      try {
        const res = await fetch(url + 'api/threads', { headers: { 'X-Inbox': '1' }, redirect: 'error', signal: AbortSignal.timeout(3000) })
        if (res.ok && Array.isArray((await res.json()).threads)) return open()
      } catch {}
    }
    console.error('启动失败，请检查端口。', err.code)
    process.exitCode = 1
  })
  server.listen(port, '127.0.0.1', open)
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    server.close()
    inbox.close()
  })
}
