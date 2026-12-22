// The page shown in a tab and in the sidebar. It asks the worker for numbers and draws them.
import { blocker, pickServer } from '../shared/placement.mjs'
import { paceOf, pickAgent } from '../shared/quota.mjs'

const REFRESH_MS = 30_000
const GB = 1024 ** 3
const $ = (id) => document.getElementById(id)
let data = null
let busy = false

/** Builds an element. Text always goes in as text, never as HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  const { className, style, ...rest } = props
  if (className) node.className = className
  if (style) Object.assign(node.style, style)
  for (const [name, value] of Object.entries(rest)) {
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value)
    else if (value !== null && value !== undefined) node.setAttribute(name, value)
  }
  node.append(...children.filter((child) => child !== null && child !== undefined && child !== ''))
  return node
}

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`
const time = (at) => new Date(at).toLocaleTimeString(orca.locale, { hour: '2-digit', minute: '2-digit' })

function moment(at) {
  const day = new Date(at)
  if (day.toDateString() === new Date().toDateString()) return time(at)
  const near = at - Date.now() < 6 * 86_400_000
  const date = near ? { weekday: 'short' } : { month: 'short', day: 'numeric' }
  return `${day.toLocaleDateString(orca.locale, date)} ${time(at)}`
}

/** A line of text over a bar. `mark` draws the even-use line. */
function measure(label, percent, tone, mark, left, right) {
  const bar = el('div', {
    className: `bar ${tone}`,
    role: 'meter',
    'aria-label': label,
    'aria-valuemin': 0,
    'aria-valuemax': 100,
    'aria-valuenow': Math.round(percent)
  })
  bar.append(el('i', { style: { width: `${Math.min(100, Math.max(0, percent))}%` } }))
  if (mark !== null) bar.append(el('b', { style: { left: `${mark}%` } }))
  return el('div', { className: 'measure' },
    el('div', { className: 'says' }, el('span', {}, el('span', { className: 'quiet' }, `${label} `), left), right), bar)
}

const toneOf = (percent) => (percent >= 90 ? 'bad' : percent >= 75 ? 'warn' : '')

function agentsText(server) {
  const parts = []
  if (server.working) parts.push(`${server.working} working`)
  if (server.needsYou) parts.push(`${server.needsYou} waiting for you`)
  if (server.done) parts.push(`${server.done} finished`)
  return parts.join(', ') || 'No agents'
}

function drawServer(server) {
  const system = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' }[server.platform] ?? ''
  const title = el('h3', {}, server.name)
  if (!server.online) {
    return el('div', { className: 'row' },
      el('div', { className: 'title' }, title, el('span', { className: 'bad' }, 'Not reachable')),
      el('p', { className: 'quiet' }, server.error ?? ''))
  }
  const { total, available } = server.memory
  const memory = ((total - available) / total) * 100
  const cpu = (server.load / server.cores) * 100
  return el('div', { className: 'row server' },
    el('div', { className: 'title' }, title, el('span', { className: 'quiet' }, system),
      el('div', { className: server.room > 0 ? 'room' : 'room warn' },
        server.room > 0 ? `Room for ${plural(server.room, 'thread', 'threads')}` : 'Full')),
    measure('Memory', memory, toneOf(memory), null, `${(available / GB).toFixed(0)} GB free`,
      el('span', { className: 'quiet' }, `of ${(total / GB).toFixed(0)} GB`)),
    measure('CPU', cpu, toneOf(cpu), null, `load ${server.load.toFixed(1)}`,
      el('span', { className: 'quiet' }, `of ${server.cores} cores`)),
    el('div', { className: server.needsYou ? 'agents warn' : 'agents quiet' }, agentsText(server),
      server.skipped ? el('span', { className: 'quiet' }, server.id === 'local' ? ', only used when you choose it' : ', skipped in settings') : null,
      server.missing.length > 0
        ? el('div', { className: 'quiet' }, `No folder for ${server.missing.join(', ')}`)
        : null))
}

function drawAccount(row, best) {
  const now = Date.now()
  const lines = row.windows.map((window) => {
    const pace = paceOf(window, now)
    return measure(window.label, window.used, toneOf(window.used), pace ? pace.elapsed : null,
      el('span', {}, `${Math.round(100 - window.used)}% left`,
        pace ? el('span', { className: pace.tone === 'ok' ? 'quiet' : pace.tone }, `, ${pace.label.toLowerCase()}`) : null),
      el('span', { className: 'quiet' }, window.resetsAt ? `resets ${moment(window.resetsAt)}` : ''))
  })
  const about = [row.label, row.plan, row.active ? null : 'not in use'].filter(Boolean).join(', ')
  return el('div', { className: 'row account' },
    el('div', { className: 'title' }, el('h3', {}, row.name),
      el('div', { className: 'quiet' }, about),
      best && row.active && best.agent === row.provider ? el('div', { className: 'good' }, 'Use next') : null),
    el('div', { className: 'lines' }, ...lines,
      row.money ? el('p', {}, row.money) : null,
      row.resets > 0 ? el('p', { className: 'quiet' }, `${plural(row.resets, 'limit reset', 'limit resets')} saved`) : null,
      row.stale ? el('p', { className: 'warn' }, `Numbers from ${row.updatedAt ? moment(row.updatedAt) : 'earlier'}: ${row.stale}`) : null))
}

function drawQuota({ accounts, missing, error }) {
  if (error) return [el('p', { className: 'bad' }, error)]
  if (accounts.length === 0) {
    return [el('p', { className: 'quiet' }, 'No quota yet. Sign in to Claude or Codex on this computer, then refresh.')]
  }
  const best = pickAgent(accounts)
  const parts = accounts.map((row) => drawAccount(row, best))
  parts.push(el('p', { className: 'quiet' },
    'The line on each bar marks even use of that period. Quota is for the accounts on this computer.',
    missing.length > 0 ? ` No numbers for ${missing.map((entry) => entry.name).join(', ')}.` : ''))
  return parts
}

/** Fills a select without losing what was chosen. */
function fill(select, options) {
  const chosen = select.value || saved()[select.id]
  select.replaceChildren(...options.map(([value, text]) => el('option', { value }, text)))
  if (options.some(([value]) => value === chosen)) select.value = chosen
}

function drawForm() {
  const projects = new Map()
  const agents = new Map()
  for (const server of data.servers) {
    if (server.id === 'local' && server.skipped) continue
    for (const project of server.projects) if (!projects.has(project.key)) projects.set(project.key, project.name)
    for (const agent of server.agents) agents.set(agent.id, agent.name)
  }
  fill($('project'), [...projects].sort((a, b) => a[1].localeCompare(b[1])))
  const best = pickAgent(data.quota.accounts)
  fill($('agent'), [['', best ? `Most quota (${best.name})` : 'Claude'], ...agents])
  fill($('server'), [['', 'Most room'], ...data.servers.filter((server) => server.online).map((server) => [server.id, server.name])])
  drawChoice()
}

/** Says where the thread would go with the numbers on screen. */
function drawChoice() {
  if (!data) return
  const wanted = {
    projectKey: $('project').value,
    agent: $('agent').value || pickAgent(data.quota.accounts)?.agent || 'claude'
  }
  const chosen = data.servers.find((server) => server.id === $('server').value)
  let text
  let possible = true
  if (!wanted.projectKey) {
    text = 'Add a project to one of your servers first.'
    possible = false
  } else if (chosen) {
    const reason = blocker(chosen, wanted)
    possible = !reason
    text = reason ? `${chosen.name} ${reason}.` : `Starts on ${chosen.name}${chosen.room > 0 ? '' : ', which is already full'}.`
  } else {
    const { server, passed } = pickServer(data.servers, wanted)
    possible = server !== null
    text = server
      ? `Starts on ${server.name}, which has room for ${plural(server.room, 'thread', 'threads')}.`
      : `No server can take it. ${passed.map((entry) => `${entry.name}: ${entry.reason}`).join('. ')}.`
  }
  $('where').textContent = text
  $('start').disabled = busy || !possible
}

const STATES = {
  working: 'Working',
  permission: 'Waiting for you',
  done: 'Finished',
  active: 'Open',
  inactive: 'Idle',
  removed: 'Removed'
}

function drawRecent() {
  $('recent').hidden = data.recent.length === 0
  $('recent-list').replaceChildren(...data.recent.map((thread) => el('li', {},
    el('div', {}, thread.name,
      el('div', { className: 'quiet' }, `${thread.project} on ${thread.serverName}, ${moment(thread.startedAt)}`)),
    el('span', { className: thread.state === 'permission' ? 'warn' : 'quiet' }, STATES[thread.state] ?? 'Unknown'))))
}

function problem(text) {
  $('problem').hidden = !text
  $('problem').textContent = text ?? ''
}

async function refresh(fresh = false) {
  $('refresh').disabled = true
  try {
    data = await orca.plugin.request('overview', { fresh }, { timeoutMs: 60_000 })
    problem(null)
    $('updated').replaceChildren(el('span', { className: 'word' }, 'Updated '), time(data.at))
    $('server-list').replaceChildren(...data.servers.map(drawServer),
      data.servers.length < 2
        ? el('p', { className: 'quiet' }, 'Pair your servers in Settings, Remote Orca Servers, to see them here.')
        : '')
    $('quota-list').replaceChildren(...drawQuota(data.quota))
    drawRecent()
    drawForm()
  } catch (error) {
    problem(`Could not refresh: ${error.message}`)
  } finally {
    $('refresh').disabled = false
  }
}

// The sidebar closes the page when another tab opens, so a half-written task is kept.
function saved() {
  try {
    return JSON.parse(localStorage.getItem('draft')) ?? {}
  } catch {
    return {}
  }
}
function save() {
  try {
    localStorage.setItem('draft', JSON.stringify(
      Object.fromEntries(['project', 'agent', 'server', 'model', 'prompt'].map((id) => [id, $(id).value]))))
  } catch {
    // Without storage the draft lasts as long as the page.
  }
}

$('form').addEventListener('input', () => {
  save()
  drawChoice()
})
$('form').addEventListener('submit', async (event) => {
  event.preventDefault()
  if (busy) return
  busy = true
  drawChoice()
  $('result').className = 'quiet'
  $('result').textContent = 'Starting…'
  try {
    const thread = await orca.plugin.request('start', {
      projectKey: $('project').value,
      agent: $('agent').value,
      serverId: $('server').value,
      model: $('model').value.trim(),
      prompt: $('prompt').value
    }, { timeoutMs: 120_000 })
    $('prompt').value = ''
    save()
    $('result').className = 'good'
    $('result').textContent = `Started “${thread.name}” on ${thread.serverName}. Open it from the sidebar on the left.`
    await refresh()
  } catch (error) {
    $('result').className = 'bad'
    $('result').textContent = error.message
  } finally {
    busy = false
    drawChoice()
  }
})
$('refresh').addEventListener('click', () => refresh(true))

const draft = saved()
$('model').value = draft.model ?? ''
$('prompt').value = draft.prompt ?? ''
// Orca expects a tab's page to ask for its file. The page only needs the tab, so the text is not used.
orca.document?.get().catch(() => {})
await refresh()
setInterval(() => refresh(), REFRESH_MS)
