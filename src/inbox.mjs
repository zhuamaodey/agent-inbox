import { DatabaseSync } from 'node:sqlite'
import { openSync, readSync, closeSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { Session, enqueue, uuid, InboxError } from './codex.mjs'
import { readHistory } from './history.mjs'
import { identifyOwner } from './owner.mjs'

const clean = path => path.replace(/^\\\\\?\\/, '')
const eligible = row => row && uuid.test(row.id) && !/^e:[\\/]work(?:[\\/]|$)/i.test(clean(row.cwd))
const columns = 'id, name, substr(title,1,160) title, substr(first_user_message,1,48) firstUserPrefix, ' +
  'model, reasoning_effort effort, updated_at updatedAt, source, cwd, originator, rollout_path'
const filter = " FROM threads WHERE archived=0 AND source NOT LIKE '{%'"
function summary(row) {
  return {
    id: row.id, title: (row.name || row.title || '新线程').replace(/\s+/g, ' ').slice(0, 120),
    cwd: clean(row.cwd), model: row.model, effort: row.effort, updatedAt: row.updatedAt,
    originator: row.originator || '', source: row.source, firstUserPrefix: row.firstUserPrefix || ''
  }
}

export function probeLock(path) {
  // A stale .lock file can survive its process. Test the byte-range lock read-only.
  if (process.platform !== 'win32') return 'unknown'
  let fd
  try {
    fd = openSync(path, 'r')
    readSync(fd, Buffer.alloc(1), 0, 1, 0)
    return 'free'
  } catch (err) {
    return err.code === 'EBUSY' ? 'held' : err.code === 'ENOENT' ? 'free' : 'unknown'
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function inQueue(home, id) {
  const path = join(home, 'queue_1.sqlite')
  if (!existsSync(path)) return null
  let db
  try {
    db = new DatabaseSync(path, { readOnly: true })
    return Boolean(db.prepare('SELECT 1 FROM queued_items WHERE thread_id=? LIMIT 1').get(id))
  } catch { return null } finally { db?.close() }
}

export function routeFor({ owner, status, queued, blocked }) {
  if (blocked || status !== 'idle' || queued === true) return null
  if (owner === 'inbox') return 'direct'
  if (queued === false && (owner === 'desktop' || owner === 'held')) return 'queue'
  return null
}

export class Inbox {
  sessions = new Map()
  owners = new Map()
  receipts = new Map()
  sending = new Set()
  requests = new Map()

  constructor(options, adapters = {}) {
    this.options = options
    this.home = options.home
    this.adapters = { Session, enqueue, readHistory, identifyOwner, probeLock, inQueue, ...adapters }
    this.db = new DatabaseSync(join(this.home, 'state_5.sqlite'), { readOnly: true })
    this.all = this.db.prepare('SELECT ' + columns + filter + ' ORDER BY updated_at DESC, id DESC')
    this.find = this.db.prepare('SELECT ' + columns + filter + ' AND id=?')
  }

  lockPath(id) { return join(this.home, 'thread-writer-locks', id + '.lock') }

  owner(id) {
    if (this.sessions.has(id)) return 'inbox'
    const lock = this.adapters.probeLock(this.lockPath(id))
    if (lock !== 'held') {
      this.owners.delete(id)
      return lock
    }
    const prior = this.owners.get(id)
    return prior?.until > Date.now() ? prior.owner : 'held'
  }

  async inspect(id, fresh) {
    if (this.sessions.has(id)) return 'inbox'
    let owner = this.owner(id)
    if (['unknown', 'free'].includes(owner)) return owner
    const cached = this.owners.get(id)
    if (fresh || !cached || cached.until <= Date.now()) {
      const value = await this.adapters.identifyOwner(this.lockPath(id))
      owner = value === 'unknown' ? 'held' : value
      this.owners.set(id, { owner, until: Date.now() + 30000 })
    }
    return this.owner(id)
  }

  list() {
    const threads = this.all.all().filter(eligible).map(row => ({ ...summary(row), owner: this.owner(row.id) }))
    for (const [id, session] of this.sessions) {
      if (!threads.some(t => t.id === id)) threads.unshift({ ...session.row, owner: 'inbox' })
    }
    return { threads, cwd: this.options.cwd, problem: this.problem || '' }
  }

  row(id) {
    if (!uuid.test(id)) throw new InboxError('线程编号有误。', 400)
    const row = this.find.get(id) || this.sessions.get(id)?.row
    if (!eligible(row)) throw new InboxError('找不到可用的个人线程。', 404)
    return row
  }

  async detail(id, fresh = false) {
    const row = this.row(id)
    const owner = await this.inspect(id, fresh)
    const history = await this.adapters.readHistory(row, this.home)
    const session = this.sessions.get(id)
    const queued = this.adapters.inQueue(this.home, id)
    const receipt = this.receipts.get(id)
    let pending = ''
    if (receipt) {
      if (receipt.route === 'direct') {
        if (history.turnId === receipt.turnId) this.receipts.delete(id)
        else pending = '已提交，等待本轮写入历史'
      } else {
        // Queue item IDs and client message IDs are not necessarily identical.
        const observed = history.messages.some(m => m.role === 'user' && m.turnId &&
          m.turnId !== receipt.previous && m.text.replaceAll('\r\n', '\n') === receipt.text.replaceAll('\r\n', '\n') &&
          Date.parse(m.at) >= receipt.time - 1000)
        if (observed) this.receipts.delete(id)
        else pending = '已入队，等待原线程出现新消息'
      }
    }
    if (session?.busy) history.status = 'busy'
    if (session?.stopping) pending = '正在释放入口连接'
    const blocked = Boolean(this.problem || pending || (!fresh && this.sending.has(id)))
    const route = routeFor({ owner, status: history.status, queued, blocked })
    return { ...summary(row), ...history, owner, queued, route, pending, queueId: receipt?.queueId,
      problem: this.problem || '', notice: session?.notice || '' }
  }

  perform(id, action, body) {
    if (!body || !uuid.test(body.requestId)) throw new InboxError('缺少请求编号。', 400)
    const key = body.requestId
    // Keep the same promise even after a lost response. Never retry an ambiguous write.
    if (this.requests.has(key)) return this.requests.get(key)
    if (this.requests.size >= 500) this.requests.delete(this.requests.keys().next().value)
    const work = this.dispatch(id, action, body).catch(error => {
      if (error.status === 503) this.problem = error.message
      throw error
    })
    this.requests.set(key, work)
    return work
  }

  async dispatch(id, action, { message, requestId, route, confirmedOpen }) {
    if (this.problem) throw new InboxError(this.problem, 503)
    if (action !== 'release' && (typeof message !== 'string' || !message.trim() || message.length > 12000 || message.includes('\0')))
      throw new InboxError('消息应为 1 至 12000 个字符。', 400)
    if (this.sending.has(id)) throw new InboxError('正在提交，请稍候。')
    this.sending.add(id)
    try {
      if (action === 'new') return await this.create(message, requestId)
      const state = await this.detail(id, true)
      if (!state.route) throw new InboxError('线程状态已变化，请查看最新记录后再发送。')
      const session = this.sessions.get(id)
      if (action === 'release') {
        if (!session || state.route !== 'direct') throw new InboxError('无法释放非入口线程。')
        await session.stop()
        return { id }
      }
      if (route !== state.route) throw new InboxError('线程管理方已变，请核对后再发。')
      if (route === 'direct') return await this.direct(session, message, requestId)
      if (state.owner === 'held' && confirmedOpen !== true)
        throw new InboxError('只能确认本机持锁。请在桌面打开原线程，并确认当前空闲。')
      if (this.owner(id) !== state.owner) throw new InboxError('写锁已变化，请在桌面核对线程。')
      const time = Date.now()
      const queueId = await this.adapters.enqueue(this.options, id, message)
      this.receipts.set(id, { route, time, text: message, queueId, previous: state.turnId })
      return { id, queueId }
    } finally {
      this.sending.delete(id)
    }
  }

  async direct(session, message, requestId) {
    const turnId = await session.turn(message, requestId)
    this.receipts.set(session.id, { route: 'direct', turnId })
    return { id: session.id, turnId }
  }

  async create(message, requestId) {
    const session = new this.adapters.Session(this.options, s => this.sessions.delete(s.id))
    try {
      const id = await session.start()
      session.row = { id, title: message.slice(0, 80), originator: 'agent_inbox', ...session.metadata,
        source: 'vscode', cwd: this.options.cwd, updatedAt: Math.floor(Date.now()/1000) }
      this.sessions.set(id, session)
      return await this.direct(session, message, requestId)
    } catch (error) {
      session.stop()
      throw error
    }
  }

  close() {
    for (const session of this.sessions.values()) session.stop()
    this.db.close()
  }
}
