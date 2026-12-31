import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, toNamespacedPath } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { readHistory } from '../src/history.mjs'

const id = '11111111-1111-4111-8111-111111111111'
const at = '2026-01-01T00:00:00.000Z'
const line = (payload, type = 'event_msg') => JSON.stringify({ type, payload, timestamp: at }) + '\n'
const start = line({ type: 'task_started', turn_id: 't1' })
const end = line({ type: 'task_complete', turn_id: 't1', last_agent_message: '收到' })
const item = (type, text, phase) => line({ type: 'item_completed', turn_id: 't1', thread_id: id,
  item: { type, content: [{ type: 'Text', text }], phase } })

async function fixture(t, content) {
  const home = await mkdtemp(join(tmpdir(), 'inbox-history-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  await mkdir(join(home, 'sessions'))
  const row = { id, rollout_path: join(home, 'sessions', 'rollout-example-' + id + '.jsonl') }
  await writeFile(row.rollout_path, content)
  return { home, row, read: () => readHistory(row, home) }
}

test('JSONL only exposes visible events, with the final answer once', async t => {
  const { read } = await fixture(t, start +
    line({ role: 'user', content: 'injected' }, 'response_item') +
    item('UserMessage', '测试') + item('Reasoning', 'hidden') + item('CommandExecution', 'private') +
    item('AgentMessage', '正在核对', 'commentary') + item('AgentMessage', '收到', 'final_answer') + end)
  const result = await read()
  assert.deepEqual(result.messages.map(m => [m.role, m.text, m.phase]), [
    ['user', '测试', undefined], ['assistant', '正在核对', 'progress'], ['assistant', '收到', 'final']
  ])
  assert.equal(result.status, 'idle')
  assert.equal(result.turnId, 't1')
  assert.equal(result.outcome, 'completed')
})

test('an unfinished or interrupted turn is never marked complete', async t => {
  const text = start + line({ type: 'user_message', message: '你好' }) +
    line({ type: 'task_complete', turn_id: 'unrelated' })
  const { read, row } = await fixture(t, text)
  const busy = await read()
  assert.equal(busy.status, 'busy')
  assert.equal(busy.messages[0].text, '你好')
  await writeFile(row.rollout_path, text + line({ type: 'turn_aborted', turn_id: 't1' }))
  assert.equal((await read()).outcome, 'interrupted')
  await writeFile(row.rollout_path, text + end + '{"type":')
  assert.equal((await read()).status, 'unknown')
})

test('large rollout reads a bounded tail and preserves the latest reply', async t => {
  const { read } = await fixture(t, line({ data: '测'.repeat(800_000) }, 'response_item') + start + end)
  const result = await read()
  assert.ok(result.note)
  assert.equal(result.messages[0].text, '收到')
  assert.equal(result.outcome, 'completed')
})

test('the tail keeps an entire first line at the exact byte boundary', async t => {
  const first = item('UserMessage', '边界上的首行')
  const remaining = 2 * 1024 * 1024 - Buffer.byteLength(first + end)
  const { read } = await fixture(t, start + first + ' '.repeat(remaining - 1) + '\n' + end)
  const result = await read()
  assert.deepEqual(result.messages.map(m => m.text), ['边界上的首行', '收到'])
})

test('the final task event also observes the 100-message cap', async t => {
  const { read } = await fixture(t, start + item('UserMessage', '继续').repeat(100) + end)
  const result = await read()
  assert.ok(result.note)
  assert.equal(result.messages.length, 100)
  assert.equal(result.messages.at(-1).phase, 'final')
})

test('legacy and structured events coalesce but repeated sends remain distinct', async t => {
  const user = line({ type: 'user_message', message: '继续' }) + item('UserMessage', '继续')
  const answer = item('AgentMessage', '收到') + line({ type: 'agent_message', message: '收到' })
  const { read } = await fixture(t, start + user + user + answer + end)
  const result = await read()
  assert.deepEqual(result.messages.map(m => m.text), ['继续', '继续', '收到'])
  assert.equal(result.messages.at(-1).phase, 'final')
})

test('Win32 local drive namespaces work without accepting UNC or outside paths',
  { skip: process.platform !== 'win32' }, async t => {
    const { row, home } = await fixture(t, start + end)
    const prefixed = { id, rollout_path: toNamespacedPath(row.rollout_path) }
    assert.equal((await readHistory(prefixed, home)).status, 'idle')
    assert.equal((await readHistory(row, toNamespacedPath(home))).status, 'idle')
    const outside = join(home, 'rollout-' + id + '.jsonl')
    await writeFile(outside, start + end)
    for (const path of [toNamespacedPath(outside), '\\\\?\\UNC\\example\\sessions\\rollout-' + id + '.jsonl',
      '\\\\.\\' + row.rollout_path, '\\\\?\\GLOBALROOT\\' + row.rollout_path]) {
      const result = await readHistory({ id, rollout_path: path }, home)
      assert.equal(result.status, 'unknown')
      assert.equal(result.note, '记录路径不属于此线程。')
    }
  })

test('rejects mismatched UUID and attempts to leave the sessions directory', async t => {
  const { row, home } = await fixture(t, start + end)
  const outside = join(home, 'rollout-' + id + '.jsonl')
  await writeFile(outside, start + end)
  for (const candidate of [{ ...row, id: '2222' }, { id, rollout_path: outside }]) {
    const result = await readHistory(candidate, home)
    assert.equal(result.status, 'unknown')
    assert.deepEqual(result.messages, [])
  }
})

test('index only wins over the rollout if its cursor matches', async t => {
  const { row, read, home } = await fixture(t, start)
  const db = new DatabaseSync(join(home, 'thread_history_1.sqlite'))
  try {
    db.exec('CREATE TABLE thread_history_projection_state(thread_id,next_rollout_byte_offset);' +
      'CREATE TABLE thread_turns(thread_id,turn_id,status,rollout_ordinal,final_agent_item_id);' +
      'CREATE TABLE thread_items(thread_id,turn_id,item_id,rollout_ordinal,created_at_ms,item_type,item_json);')
    db.prepare('INSERT INTO thread_history_projection_state VALUES(?,?)').run(id, Buffer.byteLength(start))
    db.prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?)').run(id, 't1', 'completed', 1, 'a')
    const insert = db.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?,?,?)')
    insert.run(id, 't1', 'u', 2, Date.parse(at), 'userMessage', JSON.stringify({
      type: 'userMessage', clientId: 'client', content: [{ type: 'text', text: '继续' }] }))
    insert.run(id, 't1', 'a', 3, Date.parse(at), 'agentMessage', JSON.stringify({ type: 'agentMessage', text: '好' }))
  } finally {
    db.close()
  }
  const result = await read()
  assert.equal(result.status, 'idle')
  assert.equal(result.messages[0].clientId, 'client')
  assert.equal(result.messages[1].phase, 'final')
  await writeFile(row.rollout_path, start + item('UserMessage', '未同步'))
  const changed = await read()
  assert.equal(changed.status, 'busy')
  assert.equal(changed.messages[0].text, '未同步')
})
