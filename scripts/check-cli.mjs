/**
 * Isolated Windows integration check. The installed CLI and lock files are real.
 * A loopback Responses fixture echoes the last message. No desktop or login.
 */
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { locateCodex, Session } from '../src/codex.mjs'
import { Inbox } from '../src/inbox.mjs'
import { createServer as serve } from '../server.mjs'

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1',
  () => resolve('http://127.0.0.1:' + server.address().port)))

const fixture = createServer(async (req, res) => {
  if (req.url !== '/v1/responses') { res.writeHead(404).end(); return }
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const input = JSON.parse(Buffer.concat(chunks).toString())
  const text = 'echo ' + input.input.findLast(x => x.role === 'user').content.at(-1).text
  const item = { type: 'message', role: 'assistant', id: 'msg_' + randomUUID(), status: 'completed',
    phase: 'final_answer', content: [{ type: 'output_text', text, annotations: [] }] }
  const response = { id: 'resp_' + randomUUID(), object: 'response', created_at: Math.floor(Date.now() / 1000),
    status: 'completed', model: input.model, output: [item], usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function event(type, data) {
    res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n')
  }
  event('response.created', { response: { ...response, status: 'in_progress', output: [] } })
  event('response.output_item.added', { output_index: 0, item: { ...item, status: 'in_progress', content: [] } })
  event('response.output_text.delta', { output_index: 0, content_index: 0, item_id: item.id, delta: text })
  event('response.output_item.done', { output_index: 0, item })
  event('response.completed', { response })
  res.end()
})

const temp = mkdtempSync(join(tmpdir(), 'agent-inbox-cli-'))
const home = join(temp, 'home'), cwd = join(temp, 'work')
mkdirSync(home)
mkdirSync(cwd)
const url = await listen(fixture)
writeFileSync(join(home, 'config.toml'), [
  'model_provider = "inbox_fixture"', 'model = "gpt-6.3-astra"',
  '[model_providers.inbox_fixture]', 'name = "Test fixture"',
  'base_url = "' + url + '/v1"', 'wire_api = "responses"', 'requires_openai_auth = false'
].join('\n'))
const options = { exe: locateCodex(), home, cwd, env: { ...process.env, CODEX_HOME: home } }
const external = new Session(options)
let inbox, server, origin
async function api(path, body) {
  const res = await fetch(origin + '/api/threads' + path, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(55000),
    headers: { origin, 'X-Inbox': '1', 'Content-Type': 'application/json' },
    body: body && JSON.stringify({ requestId: randomUUID(), ...body })
  })
  const data = await res.json()
  assert.ok(res.ok, data.error)
  return data
}

async function check(id, message, count) {
  for (let i = 0; i < 80; i++) {
    await sleep(300)
    const t = await api('/' + id)
    if (t.status !== 'idle' || t.pending || t.messages.length < count * 2) continue
    assert.equal(t.id, id)
    assert.equal(t.outcome, 'completed')
    assert.equal(t.messages.length, count * 2)
    const [user, reply] = t.messages.slice(-2)
    assert.equal(user.text, message)
    assert.equal(reply.text, 'echo ' + message)
    assert.equal(reply.phase, 'final')
    assert.equal(user.turnId, t.turnId)
    assert.equal(reply.turnId, t.turnId)
    console.log('OK', id, count, t.route, t.outcome)
    return t
  }
  throw Error('等待测试轮次超时。')
}

try {
  const b = await external.start()
  // The second app-server stands in for an unclassified holder in this isolated fixture.
  inbox = new Inbox(options, { identifyOwner: async () => 'unknown' })
  server = serve(inbox)
  origin = await listen(server)
  const { id: a } = await api('', { message: '入口首轮' })
  assert.equal((await check(a, '入口首轮', 1)).route, 'direct')
  await api('/' + a + '/messages', { message: '入口第二轮', route: 'direct' })
  await check(a, '入口第二轮', 2)
  await api('/' + a + '/release', {})
  assert.equal((await api('/' + a)).owner, 'free')

  // Resume only a known released, synthetic thread. Production never steals ownership.
  const resumed = await external.call('thread/resume', { threadId: a, sandbox: 'read-only', approvalPolicy: 'never' })
  assert.equal(resumed.thread.id, a)
  await external.call('turn/start', { threadId: a, input: [{ type: 'text', text: '外部接续' }] })
  await check(a, '外部接续', 3)

  await external.turn('外部首轮', randomUUID())
  assert.equal((await check(b, '外部首轮', 1)).route, 'queue')
  const message = '- 队列追加 & "hi"\n第二行'
  const receipt = await api('/' + b + '/messages', { route: 'queue', confirmedOpen: true, message })
  assert.ok(receipt.queueId)
  await check(b, message, 2)
  console.log('隔离 CLI 验证通过。使用本地回显，未连接真实模型或桌面。')
} finally {
  server?.close()
  inbox?.close()
  await external.stop()
  fixture.close()
  rmSync(temp, { recursive: true, force: true, maxRetries: 5 })
}
