import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { promisify } from 'node:util'

export const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const run = promisify(execFile)
export class InboxError extends Error {
  constructor(message, status = 409) {
    super(message)
    this.status = status
  }
}

export function locateCodex() {
  if (process.env.CODEX_BIN) return process.env.CODEX_BIN
  if (process.platform !== 'win32') return 'codex'
  // The Store installation path changes on updates. Prefer the running app.
  try {
    const script = [
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
      '$path = (Get-Process -Name ChatGPT -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "*OpenAI.Codex_*" } | Select-Object -First 1).Path',
      'if ($path) { Split-Path -Parent $path } else { $package = Get-AppxPackage OpenAI.Codex | Select-Object -First 1; if ($package) { Join-Path $package.InstallLocation app } }'
    ].join('; ')
    const app = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    if (app && existsSync(join(app, 'resources', 'codex.exe'))) return join(app, 'resources', 'codex.exe')
  } catch { /* fallback to PATH */ }
  return 'codex.exe'
}

function startupError(err) {
  const detail = [err.code, err.stderr].join(' ')
  if (/os error 5|EPERM|EACCES|denied|拒绝访问/i.test(detail))
    return new InboxError('Codex 运行目录访问被拒绝。请用登录 Codex 的 Windows 用户双击 start.cmd。', 503)
  if (/ENOENT/.test(detail)) return new InboxError('找不到 Codex。请打开桌面端或设置 CODEX_BIN 后重启。', 503)
  return new InboxError('Codex 未能启动，请检查本机登录、版本和运行目录。', 503)
}

export class Session {
  constructor(options, onExit) {
    this.options = options
    this.onExit = onExit
    this.pending = new Map()
    this.sequence = 0
    this.early = []
    this.busy = false
  }

  async start() {
    this.exited = new Promise(resolve => { this.finishExit = resolve })
    const { exe, cwd, env } = this.options
    const proc = this.proc = spawn(exe, ['app-server', '--listen', 'stdio://'], {
      windowsHide: true, cwd, env, stdio: ['pipe', 'pipe', 'pipe']
    })
    let stderr = ''
    proc.stderr.on('data', data => { stderr = (stderr + data).slice(-2048) })
    proc.once('error', err => this.closed(startupError(err)))
    proc.once('close', () => this.closed(startupError({ stderr })))
    proc.stdin.on('error', () => this.stop())
    createInterface({ input: proc.stdout, crlfDelay: Infinity }).on('line', line => {
      try { this.receive(JSON.parse(line)) } catch { /* Ignore unrelated log lines. */ }
    })
    await this.call('initialize', {
      clientInfo: { name: 'agent_inbox', title: 'Agent Inbox', version: '0.1.0' },
      capabilities: { experimentalApi: true }
    })
    this.send({ method: 'initialized' })
    const info = await this.call('thread/start', {
      cwd, sandbox: 'read-only', approvalPolicy: 'never', ephemeral: false, serviceTier: 'default'
    })
    if (!uuid.test(info.thread?.id) || info.sandbox?.type !== 'readOnly' || info.approvalPolicy !== 'never')
      throw new InboxError('无法确认新线程的只读设置，已停止发送。')
    this.id = info.thread.id
    this.metadata = { model: info.model, effort: info.reasoningEffort }
    return this.id
  }

  send(data) {
    if (!this.dead && this.proc.stdin.writable) this.proc.stdin.write(JSON.stringify(data) + '\n')
  }

  call(method, params) {
    if (this.dead) throw new InboxError('入口连接已关闭，请在桌面打开此线程。')
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id)
        reject(new InboxError(method + ' 等待超时，请先核对原线程，勿重复发送。', 504))
      }, 45000)
      this.pending.set(id, { method, resolve, reject, timeout })
      this.send({ id, method, params })
    })
  }

  receive(event) {
    if (event.id != null && event.method) {
      this.send({ id: event.id, error: { code: -32601, message: 'Interactive requests unsupported' } })
      return
    }
    const rpc = this.pending.get(event.id)
    if (rpc) {
      this.pending.delete(event.id)
      clearTimeout(rpc.timeout)
      if (event.error) rpc.reject(new InboxError(rpc.method + ' 被 Codex 拒绝，请检查登录与线程状态。'))
      else rpc.resolve(event.result)
      return
    }
    const p = event.params
    if (!this.id || p?.threadId !== this.id) return
    if (!['item/completed', 'turn/completed'].includes(event.method)) return
    if (event.method === 'item/completed' && p.item?.type !== 'agentMessage') return
    if (this.busy && !this.turnId) this.early.push(event)
    else if (this.busy && this.turnId === (p.turnId || p.turn?.id)) {
      if (event.method === 'turn/completed') {
        this.busy = false
        this.outcome = p.turn.status
        if (this.outcome !== 'completed') this.notice = '本轮未正常完成，请在桌面核对。'
        else if (!this.final) this.notice = '本轮已结束，未收到独立终稿。'
      } else if (p.item.phase !== 'commentary' && p.item.text?.trim()) {
        this.final = p.item.text
      }
    }
  }

  async turn(text, requestId) {
    if (this.busy || this.dead) throw new InboxError('入口连接忙碌或已断开。')
    this.busy = true
    this.early = []
    this.turnId = this.outcome = this.final = this.notice = null
    try {
      const result = await this.call('turn/start', {
        threadId: this.id, input: [{ type: 'text', text }], clientUserMessageId: requestId
      })
      this.turnId = result.turn?.id
      if (!this.turnId) throw new InboxError('没有收到轮次编号，请核对原线程。')
      for (const event of this.early.splice(0)) this.receive(event)
      return this.turnId
    } catch (error) {
      this.stop()
      throw error
    }
  }

  closed(error) {
    if (this.dead) return
    this.dead = true
    for (const rpc of this.pending.values()) {
      clearTimeout(rpc.timeout)
      rpc.reject(error)
    }
    this.pending.clear()
    this.onExit?.(this)
    this.finishExit?.()
  }

  stop() {
    if (!this.proc || this.dead || this.stopping) return this.exited
    this.stopping = true
    this.proc.stdin.end()
    setTimeout(() => { if (!this.dead) this.proc.kill() }, 5000).unref()
    return this.exited
  }
}

export async function enqueue({ exe, cwd, env }, id, message) {
  let stdout
  try {
    // A single argument handles multiline messages and leading hyphens. No shell.
    ;({ stdout } = await run(exe, ['queue', '--thread', id, '--message=' + message],
      { windowsHide: true, cwd, env, timeout: 25000, maxBuffer: 65536 }))
  } catch (error) {
    if (error.code === 'ENOENT' || /os error 5/.test(error.stderr)) throw startupError(error)
    throw new InboxError('queue 未返回有效回执，请先在桌面检查队列，勿重复发送。', 502)
  }
  const match = /Queued message ([a-f0-9-]+) for thread ([a-f0-9-]+)/i.exec(stdout)
  if (match?.[2] !== id || !uuid.test(match[1]))
    throw new InboxError('无法确认入队结果，请先核对桌面队列，勿重复发送。', 502)
  return match[1]
}
