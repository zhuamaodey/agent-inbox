import { open, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const maxBytes = 2 * 1024 * 1024
const maxItems = 100
const empty = note => ({ messages: [], status: 'unknown', turnId: null, outcome: null, note })

// Codex may store the same drive path with or without the Win32 long-path
// prefix. Do not turn UNC paths or device namespaces into local paths.
function localPath(value) {
  if (process.platform !== 'win32') return value
  const path = value.replaceAll('/', '\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i, '')
  return /^[a-z]:\\/i.test(path) ? path : ''
}

// Check the lexical path before following links, and the resolved path afterwards.
function allowed(home, path, id) {
  if (!isAbsolute(home) || !isAbsolute(path) || !/^[a-f0-9-]+$/i.test(id)) return false
  const parts = relative(home, path).split(sep)
  return ['sessions', 'archived_sessions'].includes(parts[0]) &&
    parts.every(part => !part.includes(':') && part !== '..') &&
    basename(path).endsWith('-' + id + '.jsonl')
}

function finish(result, state, turnId) {
  result.turnId = turnId || null
  result.outcome = ['completed', 'failed', 'interrupted'].includes(state) ? state : null
  result.status = !turnId ? 'unknown' : result.outcome ? 'idle' : state === 'inProgress' ? 'busy' : 'unknown'
}

function message(item, turnId, timestamp, final) {
  const user = ['UserMessage', 'userMessage'].includes(item.type)
  if (!user && !['AgentMessage', 'agentMessage'].includes(item.type)) return null
  const text = typeof item.text === 'string' ? item.text : Array.isArray(item.content)
    ? item.content.filter(p => ['Text', 'text'].includes(p.type) && typeof p.text === 'string')
      .map(p => p.text).join('\n') : ''
  if (!text.trim()) return null
  const at = new Date(timestamp)
  if (!Number.isFinite(at.getTime())) return null
  return {
    role: user ? 'user' : 'assistant', text, at: at.toISOString(), turnId,
    itemId: item.id ?? null,
    ...(user ? { clientId: item.clientId ?? item.client_id ?? null }
      : { phase: final || item.phase === 'final_answer' ? 'final' : 'progress' })
  }
}

// The Codex projection indexes visible items by UUID and ordinal. Only trust a
// snapshot covering exactly the observed rollout length, including WAL data.
function projection(path, id, size) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('BEGIN')
    const cursor = db.prepare('SELECT next_rollout_byte_offset FROM thread_history_projection_state WHERE thread_id=?').get(id)
    if (cursor?.next_rollout_byte_offset !== size) return null
    const turn = db.prepare('SELECT status, turn_id FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1').get(id)
    if (!turn) return null
    const items = db.prepare("SELECT i.turn_id, i.created_at_ms, i.item_json, i.item_id = t.final_agent_item_id AS final " +
      "FROM thread_items i JOIN thread_turns t ON i.thread_id=t.thread_id AND i.turn_id=t.turn_id " +
      "WHERE i.thread_id=? AND i.item_type IN ('userMessage','agentMessage') ORDER BY i.rollout_ordinal DESC LIMIT ?")
    const result = empty('')
    finish(result, turn.status, turn.turn_id)
    let bytes = 0
    for (const row of items.iterate(id, maxItems + 1)) {
      bytes += Buffer.byteLength(row.item_json)
      if (bytes > maxBytes || result.messages.length >= maxItems) {
        result.note = '仅显示最近的对话记录。'
        break
      }
      const entry = message(JSON.parse(row.item_json), row.turn_id, row.created_at_ms, row.final)
      if (entry) result.messages.push(entry)
    }
    result.messages.reverse()
    return result
  } finally {
    db.close()
  }
}

async function tail(file, size, id) {
  // Include the byte preceding the window. If it is a newline, the first
  // complete record belongs to the window and must not be discarded.
  const start = Math.max(0, size - maxBytes - 1)
  const buf = Buffer.alloc(size - start)
  const { bytesRead } = await file.read(buf, 0, buf.length, start)
  const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n')
  const clipped = '仅显示最近的对话记录。'
  if (size > maxBytes) lines.shift()
  const result = empty(size > maxBytes ? clipped : '')
  let incomplete = bytesRead !== buf.length
  let previousType
  function append(entry, type) {
    const last = result.messages.at(-1)
    // Older rollouts can emit both legacy events and item_completed. Only
    // coalesce matching pairs, preserving repeated sends and richer item IDs.
    const paired = previousType && previousType !== type && [previousType, type].includes('item_completed')
    if (last && last.turnId === entry.turnId && last.role === entry.role &&
        last.text === entry.text && (type === 'task_complete' || paired ||
        (entry.itemId && entry.itemId === last.itemId))) {
      const final = entry.phase === 'final' || last.phase === 'final'
      if (type === 'item_completed') Object.assign(last, entry)
      if (final) last.phase = 'final'
      previousType = null
      return false
    }
    previousType = type
    result.messages.push(entry)
    if (result.messages.length > maxItems) {
      result.messages.shift()
      result.note = clipped
    }
    return true
  }
  for (const line of lines) {
    if (!line.trim()) continue
    let event
    try { event = JSON.parse(line) } catch { incomplete = true; continue }
    const { payload: p, timestamp } = event
    if (event.type === 'session_meta' && p?.id && p.id !== id) return empty('线程标识与记录不匹配。')
    if (event.type !== 'event_msg' || !p || (p.thread_id && p.thread_id !== id)) continue
    const turnId = p.turn_id || result.turnId
    if (p.type === 'task_started') {
      finish(result, 'inProgress', p.turn_id)
    } else if (p.type === 'item_completed' || p.type === 'user_message' || p.type === 'agent_message') {
      const item = p.type === 'item_completed' ? p.item
        : { type: p.type === 'user_message' ? 'userMessage' : 'agentMessage', text: p.message, phase: p.phase }
      const entry = item && message(item, turnId, timestamp)
      if (entry && append(entry, p.type)) {
        if (turnId !== result.turnId || result.status === 'idle') finish(result, 'inProgress', turnId)
      }
    } else if (p.type === 'task_complete' || p.type === 'turn_aborted') {
      if (result.status === 'busy' && turnId !== result.turnId) continue
      const completed = p.type === 'task_complete'
      finish(result, completed ? 'completed' : 'interrupted', turnId)
      if (completed && typeof p.last_agent_message === 'string' && p.last_agent_message.trim()) {
        const entry = message({ type: 'agentMessage', text: p.last_agent_message }, turnId, timestamp, true)
        if (entry) append(entry, p.type)
      }
    } else if (p.type === 'thread_rolled_back') {
      // A truncated tail cannot reliably reconstruct a rollback.
      return empty('线程发生过回退，等待 Codex 更新历史索引。')
    }
  }
  if (incomplete) {
    finish(result, null, null)
    result.note = '记录尚未写完或有损坏，暂时无法确定状态。'
  }
  return result
}

export async function readHistory({ id, rollout_path: path }, home) {
  try {
    home = localPath(home)
    path = localPath(path)
    if (!allowed(home, path, id)) return empty('记录路径不属于此线程。')
    const root = localPath(await realpath(home))
    const resolved = localPath(await realpath(path))
    if (!allowed(root, resolved, id)) return empty('记录路径超出会话目录。')
    const file = await open(resolved, 'r')
    try {
      const { size } = await file.stat()
      if (!size) return empty('尚无可读记录。')
      try {
        const index = join(root, 'thread_history_1.sqlite')
        if (await realpath(index) === index) {
          const result = projection(index, id, size)
          if (result) return result
        }
      } catch { /* Legacy sessions or an unavailable index can use the rollout. */ }
      return await tail(file, size, id)
    } finally {
      await file.close()
    }
  } catch {
    return empty('未能读取本机记录，请在 Codex 桌面端查看。')
  }
}
