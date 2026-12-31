import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { setTimeout as sleep } from 'node:timers/promises'

const port = Number(process.env.INBOX_PORT || 43127)
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('INBOX_PORT 端口无效。')
const origin = 'http://127.0.0.1:' + port
const directory = new URL('../.local/', import.meta.url)
const now = () => new Date().toISOString()
const code = () => randomUUID().slice(0, 8).toUpperCase()
const report = { startedAt: now(), status: 'running', steps: {} }
function record(step, status, id, turnId) {
  report.steps[step] = { at: now(), status, id, turnId }
  writeFileSync(new URL('verification.json', directory), JSON.stringify(report, null, 2))
}

async function api(path = '', body) {
  const res = await fetch(origin + '/api/threads' + path, {
    method: body ? 'POST' : 'GET', redirect: 'error',
    headers: { Origin: origin, 'X-Inbox': '1', 'Content-Type': 'application/json' },
    body: body && JSON.stringify({ ...body, requestId: randomUUID() }),
    signal: AbortSignal.timeout(body ? 90_000 : 8_000)
  })
  const data = await res.json()
  if (!res.ok) throw Error(data.error || '本机接口返回 HTTP ' + res.status + '，请到入口查看状态。')
  if (data.problem) throw Error(data.problem)
  if (!path && !body && !Array.isArray(data.threads)) throw Error('端口对应的服务不是 Agent Inbox。')
  return data
}

async function waitFor(label, read, seconds = 360) {
  console.log(label + '…')
  const end = Date.now() + seconds * 1000
  while (Date.now() < end) {
    const value = await read()
    if (value) return value
    await sleep(1500)
  }
  throw Error(label + '超时。')
}

const validId = id => /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)
async function checkTurn(step, id, message, answer, route) {
  if (!validId(id)) throw Error('无有效线程 ID。')
  record(step, 'waiting', id)
  const turnId = await waitFor('核对 ' + step + ' · ' + id, async () => {
    const t = await api('/' + id)
    if (t.id !== id) throw Error('线程 ID 不符。')
    const users = t.messages.filter(m => m.role === 'user')
    const last = users.at(-1)
    if (!last?.turnId) return
    if ((step.startsWith('desktop') ? last.text.trimEnd() : last.text) !== message) return
    if (t.turnId && t.turnId !== last.turnId) return
    if (step === 'desktopStart' && users.length !== 1) throw Error('需要单独新建桌面验证线程。')
    if (['failed', 'interrupted'].includes(t.outcome)) throw Error('本轮未正常完成。')
    if (t.status !== 'idle' || t.outcome !== 'completed') return
    const reply = t.messages.findLast(m => m.role === 'assistant' &&
      m.turnId === last.turnId && m.phase === 'final')
    if (!reply) return
    if (reply.text.trim() !== answer) throw Error('终稿与预期暗号不符。')
    if (route && t.route !== route) return
    return last.turnId
  })
  if (Object.values(report.steps).some(s => s.turnId === turnId)) throw Error('轮次重复。')
  record(step, 'passed', id, turnId)
}

async function verify() {
  mkdirSync(directory, { recursive: true })
  record('service', 'waiting')
  await waitFor('等待本机服务', () => api().catch(e => {
    if (e.cause?.code !== 'ECONNREFUSED') throw e
  }), 30)
  record('service', 'passed')
  const a = code(), b = code(), c = code()
  const first = `入口验收 ${a}。请记住暗号 ${a}，不要调用工具，只回复 ${a}`
  const second = '不要调用工具，只回复上一轮的暗号，不加标点。'
  const { id } = await api('', { message: first })
  await checkTurn('inboxStart', id, first, a, 'direct')
  if ((await api('/' + id + '/messages', { route: 'direct', message: second })).id !== id)
    throw Error('入口续聊返回的线程 ID 不符。')
  await checkTurn('inboxContinue', id, second, a, 'direct')
  if ((await api('/' + id + '/release', {})).id !== id) throw Error('交接的线程 ID 不符。')
  record('release', 'passed', id)

  const third = `不要调用工具，只回复前两轮的暗号并在末尾紧接 ${b}，不加空格或标点。`
  console.log(`\n请在 Codex 桌面打开“入口验收 ${a}”，确认前两轮可见，复制下行发送。\n${third}\n`)
  await checkTurn('desktopContinue', id, third, a + b)

  const seen = new Set((await api()).threads.map(t => t.id))
  const marker = '桌面验收 ' + c
  const desktop = `${marker}。请记住暗号 ${c}，不要调用工具，只回复 ${c}`
  console.log(`\n请在 Codex 桌面的个人项目新建聊天，复制下行发送，保持打开，等待入口追加。\n${desktop}\n`)
  const target = await waitFor('查找本次新建的桌面线程', async () => {
    const matches = (await api()).threads.filter(t => !seen.has(t.id) &&
      t.originator === 'Codex Desktop' && [t.firstUserPrefix, t.title].some(value => value?.startsWith(marker)))
    if (matches.length > 1) throw Error('找到多个同标识的桌面线程。')
    return matches[0]?.id
  })
  await checkTurn('desktopStart', target, desktop, c, 'queue')
  const follow = '不要调用工具，只回复上一轮的暗号并在末尾紧接 OK，不加空格或标点。'
  if ((await api('/' + target + '/messages', { route: 'queue', confirmedOpen: true, message: follow })).id !== target)
    throw Error('入队返回的线程 ID 不符。')
  await checkTurn('inboxQueue', target, follow, c + 'OK')
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const reply = await rl.question(`桌面上第一条线程可见前两轮，第二条也可见追加消息及回复 ${c}OK？均可见请输入 y 并回车。 `)
    if (reply.trim().toLowerCase() !== 'y') throw Error('桌面可见性未确认。')
  } finally { rl.close() }
  report.status = 'passed'
  record('visual', 'confirmed')
  console.log('双向验证通过。记录见 .local/verification.json')
}

if (process.argv.includes('--probe')) {
  await api().catch(e => {
    process.exitCode = e.cause?.code === 'ECONNREFUSED' ? 1 : 2
    if (process.exitCode === 2) console.error(e.message)
  })
} else {
  await verify().catch(e => {
    report.status = 'not_verified'
    process.exitCode = 1
    console.error('验收未通过。', e.message, '请先检查原线程，脚本不会自动重发。')
    record('stop', 'not_verified')
  })
}
