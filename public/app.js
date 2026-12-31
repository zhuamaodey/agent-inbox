const $ = selector => document.querySelector(selector)
const node = (tag, text, cls) => {
  const el = document.createElement(tag)
  if (text != null) el.textContent = text
  if (cls) el.className = cls
  return el
}
const input = $('#message')
const drafts = new Map()
let threads = [], selected = null, current = null, cwd = '', problem = '', connected = false
let filter = 'all', sending = false, generation = 0, refreshing = false, toastTimer, lastHistory
const labels = {
  inbox: ['入口管理', 'managed'], desktop: ['桌面已加载', 'live'],
  held: ['已加载 · 待确认', 'check'], other: ['其他进程', 'check'],
  free: ['未检测到加载', ''], unknown: ['加载未知', '']
}
function toast(message) {
  $('#toast').textContent = message
  $('#toast').hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { $('#toast').hidden = true }, 3200)
}
function error(message = '') {
  $('#error').textContent = message
  $('#error').hidden = !message
}
async function api(path = '', body) {
  const response = await fetch('/api/threads' + path, {
    method: body ? 'POST' : 'GET', headers: { 'X-Inbox': '1', 'Content-Type': 'application/json' },
    body: body && JSON.stringify({ ...body, requestId: crypto.randomUUID() }),
    signal: AbortSignal.timeout(body ? 110000 : 12000)
  })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || '访问失败，请刷新。')
  return data
}
function shortTime(at) {
  const d = new Date(at)
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    : (d.getMonth() + 1) + '/' + d.getDate()
}
function renderList() {
  const query = $('#searchbox').value.trim().toLowerCase()
  const items = document.createDocumentFragment()
  let count = 0
  for (const t of threads) {
    if (filter === 'inbox' && t.owner !== 'inbox') continue
    if (filter === 'loaded' && !['held','inbox','desktop','other'].includes(t.owner)) continue
    if (query && ![t.title,t.cwd,t.id,t.firstUserPrefix].some(v => v?.toLowerCase().includes(query))) continue
    const button = node('button', null, 'row')
    button.dataset.id = t.id
    button.setAttribute('aria-current', String(t.id === selected))
    button.title = [t.title, t.cwd, t.id].join('\n')
    const folder = node('span')
    folder.append($('.controls svg').cloneNode(true), node('i', t.cwd.split(/[\\/]/).filter(Boolean).pop() || '本机'))
    const [name, cls] = labels[t.owner]
    button.append(node('strong', t.title), node('time', shortTime(t.updatedAt * 1000)), folder, node('small', name, cls))
    items.append(button)
    count++
  }
  $('#count').textContent = threads.length
  if (!count) items.append(node('p', '没有符合条件的线程', 'empty'))
  const focusId = document.activeElement?.dataset.id
  $('#list').replaceChildren(items)
  if (focusId) $('#list').querySelector('[data-id="' + focusId + '"]')?.focus({ preventScroll: true })
}

function renderHistory(t) {
  const key = JSON.stringify([t.messages,t.note])
  if (lastHistory === key) return
  const panel = $('#history')
  const nearBottom = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 95
  const fragment = document.createDocumentFragment()
  if (t.note) fragment.append(node('p', t.note))
  let progress
  for (const m of t.messages) {
    if (m.phase === 'progress') {
      if (!progress) {
        progress = node('details')
        progress.append(node('summary', '查看处理进展'))
        fragment.append(progress)
      }
      progress.append(node('div', m.text))
      continue
    }
    progress = null
    const el = node('section', null, 'turn ' + m.role)
    const label = node('small')
    if (m.role === 'assistant') label.append($('.brand img').cloneNode())
    label.append(node('b', m.role === 'user' ? '你' : 'Codex'), node('time', shortTime(m.at)))
    el.append(label, node('div', m.text))
    fragment.append(el)
  }
  if (!t.messages.length && !t.note) fragment.append(node('p', '等待 Codex 写入本轮记录…', 'empty'))
  $('article').replaceChildren(fragment)
  if (!lastHistory || nearBottom) panel.scrollTop = panel.scrollHeight
  lastHistory = key
}

function stateText(t) {
  if (t.pending) return t.pending
  if (t.status === 'busy') return '正在回复，请等待本轮结束'
  if (t.queued) return '已有消息排队，暂不能追加'
  if (t.owner === 'free') return '请先在 Codex 桌面端打开此线程'
  if (t.owner === 'other') return '由其他进程持有，请先在原端结束'
  if (t.owner === 'unknown') return '无法读取写锁，暂不能续聊'
  if (t.status === 'unknown') return '无法确认末轮状态，暂不能续聊'
  if (t.owner !== 'inbox' && t.queued == null) return '无法读取队列，暂不能续聊'
  if (t.route === 'direct') return '空闲，可直接续聊'
  if (t.route === 'queue') return t.owner === 'held' ? '请确认桌面已打开此线程，再追加' : '空闲，可追加到桌面'
  return '暂不能续聊'
}

function updateComposer() {
  const t = current
  const can = Boolean(connected && !problem && !sending && (selected ? t?.route : cwd))
  input.disabled = !can
  input.placeholder = can ? '给 Codex 发消息…' : sending ? '正在提交…' : '暂时不能发送'
  $('#submit').disabled = !can || !input.value.trim()
  $('#submit span').textContent = sending ? '提交中' : t?.route === 'queue' ? '追加' : '发送'
  $('#release').hidden = t?.owner !== 'inbox'
  $('#release').disabled = !can
  $('#copyId').hidden = !selected
  $('#cwd').textContent = t?.cwd || (selected ? '' : cwd)
  $('#cwd').title = $('#cwd').textContent
  $('#policy').textContent = !selected || t?.owner === 'inbox' ? '只读' : '沿用原权限'
  $('#help').textContent = !selected ? '使用 Codex 默认模型' : t?.route === 'queue' ? '追加后由桌面处理' : t?.notice || ''
  $('#status').replaceChildren()
  if (t) {
    const [name] = labels[t.owner]
    const text = node('span', stateText(t))
    if (t.queueId) text.title = '队列 ID ' + t.queueId
    $('#status').append(node('span', name, 'dot ' + (t.owner === 'held' ? 'check' : t.route ? 'good' : '')), text)
    if (['failed','interrupted'].includes(t.outcome)) $('#status').append(node('span', '上轮未正常完成', 'check'))
  } else if (selected) $('#status').textContent = '正在核对本机记录…'
  $('#problem').textContent = problem
  $('#problem').hidden = !problem
  $('#connection').textContent = !connected ? '未连接' : problem ? '仅查看' : '已连接'
  $('#connection').className = connected && !problem ? 'ok' : 'check'
}

async function refresh(force = false) {
  if (refreshing && !force) return
  const token = ++generation
  refreshing = true
  try {
    const list = await api()
    if (token !== generation) return
    connected = true
    threads = list.threads
    cwd = list.cwd
    problem = list.problem
    renderList()
    if (selected) {
      const t = await api('/' + selected)
      if (token !== generation || t.id !== selected) return
      current = t
      $('#title').textContent = t.title
      $('#title').title = t.title
      $('#meta').textContent = [t.model, t.effort, t.id.slice(0,8)].filter(Boolean).join('  ·  ')
      $('#meta').title = t.id
      renderHistory(t)
    }
  } catch (err) {
    if (token !== generation) return
    connected = false
    current = null
    problem = err instanceof TypeError ? '无法连接本机入口，请检查服务是否正在运行。' : err.message
  } finally {
    if (token === generation) {
      refreshing = false
      updateComposer()
    }
  }
}

async function select(id) {
  if (sending) return
  drafts.set(selected, input.value)
  selected = id
  current = null
  lastHistory = null
  input.value = drafts.get(id) || ''
  $('main').classList.toggle('new', !id)
  $('#title').textContent = id ? threads.find(t => t.id === id)?.title || '读取线程…' : '新建线程'
  $('#title').title = $('#title').textContent
  $('#meta').textContent = $('#meta').title = ''
  $('article').replaceChildren()
  error()
  updateComposer()
  renderList()
  if (id) history.replaceState(null, '', '#' + id)
  else history.replaceState(null, '', '/')
  await refresh(true)
  if (!id && !selected) input.focus()
}

async function dispatch(release) {
  if (sending || (release ? $('#release').disabled : $('#submit').disabled)) return
  const route = current?.route
  const confirmedOpen = current?.owner === 'held'
  if (release && !confirm('释放入口连接后，请在 Codex 桌面打开同一线程继续。现在交给桌面？')) return
  if (route === 'queue' && !confirm(
    (current.owner === 'held' ? '检测到本机写锁，无法确认持有者。请确认桌面已打开且空闲。\n\n' : '') +
    '向「' + current.title + '」追加消息？\n' + current.cwd + '\n' + current.id +
    '\n将沿用原线程工具和文件权限。')) return
  sending = true
  error()
  updateComposer()
  try {
    const path = !selected ? '' : '/' + selected + (release ? '/release' : '/messages')
    const data = await api(path, release ? {} : { message: input.value, route, confirmedOpen })
    if (!release) input.value = ''
    toast(release ? '已请求释放，请在桌面打开原线程' : data.queueId ? '已入队，等待桌面处理' : '已提交到 Codex')
    sending = false
    if (!selected) {
      $('#searchbox').value = ''
      setFilter('all')
      $('#list').scrollTop = 0
      await select(data.id)
    } else await refresh(true)
  } catch (err) {
    sending = false
    error(err instanceof TypeError || err.name === 'TimeoutError' ? '回执未知，请核对原线程，勿重复发送。' : err.message)
    await refresh(true)
  }
}

function setFilter(value) {
  filter = value
  for (const btn of document.querySelectorAll('nav button')) btn.setAttribute('aria-pressed', String(btn.dataset.filter === filter))
  renderList()
}
$('#list').onclick = event => {
  const row = event.target.closest('.row')
  if (row) select(row.dataset.id)
}
$('#searchbox').oninput = renderList
for (const btn of document.querySelectorAll('nav button')) btn.onclick = () => setFilter(btn.dataset.filter)
$('#new').onclick = () => select(null)
$('#release').onclick = () => dispatch(true)
$('#reload').onclick = () => refresh(true)
$('#copyId').onclick = async () => {
  try { await navigator.clipboard.writeText(selected); toast('已复制线程 ID') }
  catch { error('复制失败，线程 ID 为 ' + selected) }
}
input.oninput = () => { $('#submit').disabled = input.disabled || !input.value.trim() }
input.onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault()
    dispatch(false)
  }
}
$('form').onsubmit = event => { event.preventDefault(); dispatch(false) }
document.onkeydown = event => { if (event.altKey && event.code === 'KeyN') { event.preventDefault(); select(null) } }
const saved = location.hash.slice(1)
await select(/^[a-f\d-]{36}$/.test(saved) ? saved : null)
setInterval(() => { if (!sending && !document.hidden) refresh() }, 3300)
document.onvisibilitychange = () => { if (!document.hidden) refresh(true) }
