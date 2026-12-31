import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Inbox, routeFor } from '../src/inbox.mjs'
import { Session } from '../src/codex.mjs'
import { createServer } from '../server.mjs'

const body = extra => ({ requestId: randomUUID(), message: '测试 - / " & \n第二行', ...extra })

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'inbox-test-'))
  const id = randomUUID()
  const hidden = randomUUID()
  const db = new DatabaseSync(join(home, 'state_5.sqlite'))
  db.exec('CREATE TABLE threads (id, name, title, first_user_message, model, reasoning_effort, updated_at, ' +
    'source, cwd, originator, rollout_path, archived)')
  const add = db.prepare("INSERT INTO threads VALUES(?,null,'test','test','model','high',1,?,?,'Codex Desktop',null,?)")
  add.run(id, 'vscode', home, 0)
  add.run(hidden, 'vscode', '\\\\?\\E:\\work\\example', 0)
  add.run(randomUUID(), '{"subagent":{}}', home, 0)
  add.run(randomUUID(), 'vscode', home, 1)
  db.close()
  const state = { lock: 'held', owner: 'desktop', queued: false, calls: 0, turnId: randomUUID(), status: 'idle' }
  const messages = []
  class Local {
    constructor(opts, close) { this.close = close }
    async start() { this.id = randomUUID(); return this.id }
    async turn() { state.calls++; return state.turnId }
    async stop() { await sleep(15); this.close(this) }
  }
  const inbox = new Inbox({ home, cwd: home }, {
    Session: Local,
    readHistory: async () => ({ messages, turnId: state.turnId, status: state.status }),
    probeLock: () => state.lock, identifyOwner: async () => state.owner,
    inQueue: () => state.queued, enqueue: async () => { state.calls++; return randomUUID() }
  })
  t.after(() => {
    inbox.close()
    rmSync(home, { recursive: true, force: true })
  })
  return { inbox, state, id, hidden, messages }
}

test('thread list excludes archived, subagents and excluded work paths, also on direct lookup', async t => {
  const { inbox, id, hidden } = setup(t)
  assert.deepEqual(inbox.list().threads.map(x => x.id), [id])
  await assert.rejects(inbox.detail(hidden), { status: 404 })
  await assert.rejects(inbox.detail('../wrong'), { status: 400 })
})

test('route is explicit for owned, confirmed, ambiguous and busy threads', () => {
  const route = (owner, status = 'idle', queued = false) => routeFor({ owner, status, queued })
  assert.equal(route('inbox'), 'direct')
  for (const owner of ['desktop', 'held']) {
    assert.equal(route(owner), 'queue')
    assert.equal(route(owner, 'busy'), null)
    assert.equal(route(owner, 'idle', true), null)
    assert.equal(route(owner, 'idle', null), null)
    assert.equal(route(owner, 'unknown'), null)
  }
  for (const owner of ['other','free','unknown']) assert.equal(route(owner), null)
})

test('same request id, simultaneous sends, and old replies cannot trigger a second dispatch', async t => {
  const { inbox, id, state, messages } = setup(t)
  const request = body({ route: 'queue' })
  messages.push({ text: request.message, role: 'user', at: new Date().toISOString(), turnId: state.turnId })
  const pending = inbox.perform(id, 'messages', request)
  assert.equal(inbox.perform(id, 'messages', request), pending)
  await assert.rejects(inbox.perform(id, 'messages', body({ route: 'queue' })), { status: 409 })
  const result = await pending
  assert.ok(result.queueId)
  assert.equal((await inbox.detail(id)).route, null)
  await assert.rejects(inbox.perform(id, 'messages', body({ route: 'queue' })), { status: 409 })
  assert.equal(state.calls, 1)
  messages.push({ text: request.message, role: 'user', at: new Date().toISOString(), turnId: randomUUID() })
  assert.equal((await inbox.detail(id)).route, 'queue')
})

test('owner, route, lock, queue and busy status rechecked on submission', async t => {
  const { inbox, id, state } = setup(t)
  assert.equal((await inbox.detail(id)).route, 'queue')
  for (const edit of [{owner:'other'}, {owner:'desktop',status:'busy'}, {status:'idle',queued:true}, {queued:false,lock:'free'}]) {
    Object.assign(state, edit)
    await assert.rejects(inbox.perform(id, 'messages', body({ route: 'queue' })), { status: 409 })
  }
  state.lock = 'held'
  await assert.rejects(inbox.perform(id, 'messages', body({route:'direct'})), { status: 409 })
  assert.equal(state.calls, 0)
})

test('a locally held lock with unknown owner requires explicit confirmation', async t => {
  const { inbox, id, state } = setup(t)
  state.owner = 'unknown'
  assert.equal((await inbox.detail(id)).owner, 'held')
  await assert.rejects(inbox.perform(id, 'messages', body({ route:'queue' })), { status:409 })
  assert.equal(state.calls, 0)
  await inbox.perform(id, 'messages', body({ route: 'queue', confirmedOpen: true }))
  assert.equal(state.calls, 1)
})

test('new thread stays on one session and release waits until close', async t => {
  const { inbox, state } = setup(t)
  const { id } = await inbox.perform(undefined, 'new', body())
  assert.equal((await inbox.detail(id)).route, 'direct')
  assert.equal((await inbox.perform(id, 'messages', body({ route: 'direct' }))).id, id)
  assert.equal(state.calls, 2)
  state.status = 'busy'
  await assert.rejects(inbox.perform(id, 'release', body()), { status: 409 })
  state.status = 'idle'
  await inbox.perform(id, 'release', body())
  assert.equal(inbox.sessions.size, 0)
})

test('RPC ignores foreign threads and turns, refuses prompts, handles completion before turn/start result', async () => {
  const session = new Session({})
  const threadId = session.id = randomUUID(), turnId = randomUUID()
  const item = { type: 'agentMessage', text: 'OK', phase: 'final_answer' }
  const sent = []
  session.send = m => sent.push(m)
  const pending = session.turn('hello',randomUUID())
  session.receive({ method: 'item/completed', params: { threadId, turnId: 'other', item: { ...item, text: 'foreign' } } })
  session.receive({ method: 'turn/completed', params: { threadId: 'other', turn: { id: turnId, status:'failed' } } })
  session.receive({ id: 0, method: 'requestApproval' })
  assert.equal(sent[1].error.code, -32601)
  session.receive({ method:'item/completed', params: { threadId, turnId, item } })
  session.receive({ method:'turn/completed', params: { threadId, turn: { id: turnId, status:'completed' } } })
  session.receive({ id: 1, result: { turn: { id: turnId } } })
  assert.equal(await pending, turnId)
  assert.equal(session.busy, false)
  assert.equal(session.final, 'OK')
  assert.equal(session.outcome, 'completed')
})

test('local HTTP guards, JSON size, validation and static file allowlist', async t => {
  const { inbox, state } = setup(t)
  const server = createServer(inbox)
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
  t.after(() => server.close())
  const origin = 'http://127.0.0.1:' + server.address().port
  const call = (path, init) => fetch(origin + path, init)
  const headers = { 'X-Inbox': '1', origin, 'Content-Type':'application/json' }
  const post = (data, changes) => call('/api/threads', { method: 'POST', headers: { ...headers, ...changes }, body: JSON.stringify(data) })
  assert.equal((await call('/')).status, 200)
  assert.equal((await call('/.git/config',{headers})).status,404)
  assert.equal((await call('/api/threads')).status,403)
  assert.equal((await post(body(), { origin: 'https://example.org' })).status, 403)
  assert.equal((await post(body(), { 'Content-Type':'text/plain' })).status,415)
  assert.equal((await post(body({message:'x'.repeat(67000)}))).status,413)
  assert.equal((await post(body({message:'  '}))).status,400)
  assert.equal(state.calls,0)
  assert.equal((await post(body())).status,202)
  assert.equal(state.calls,1)
})
