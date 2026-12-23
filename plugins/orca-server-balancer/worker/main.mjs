// Runs beside Orca for as long as the plugin is on. It answers the page, starts threads and keeps the status bar current.
import { mkdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { orcaCli } from './orca-cli.mjs'
import { LOCAL, readServers, readWorkspaces } from './servers.mjs'
import { blocker, pickServer, roomOn } from '../shared/placement.mjs'
import { pickAgent, readQuota } from '../shared/quota.mjs'

const READING_KEPT_MS = 10_000
/** A thread that just started takes a while to show in a server's memory and load. */
const PENDING_MS = 3 * 60_000
const RECENT_KEPT = 12
/** Answers after which the thread may be running anyway, so starting it again could run it twice. */
const UNCERTAIN = ['timeout', 'agent_session_operation_unknown']

/** @type {import('orca/worker').Activate} */
export default async function activate(orca) {
  let reading = null
  let inFlight = null
  /** Threads that just started, by server, so several starts in a row spread out. */
  let pending = []

  async function limits() {
    const all = await orca.settings.get()
    return {
      memoryPerThreadGb: all.memoryPerThreadGb ?? 2,
      keepFreeGb: all.keepFreeGb ?? 4,
      useThisComputer: all.useThisComputer === true,
      skip: String(all.skipServers ?? '').split(',').map((name) => name.trim().toLowerCase()).filter(Boolean)
    }
  }

  async function withRoom(servers) {
    const rules = await limits()
    pending = pending.filter((entry) => Date.now() - entry.at < PENDING_MS)
    return servers.map((server) => ({
      ...server,
      skipped: server.id === LOCAL ? !rules.useThisComputer : rules.skip.includes(server.name.toLowerCase()),
      room: roomOn(server, rules, pending.filter((entry) => entry.server === server.id).length)
    }))
  }

  /** One reading at a time: the page, the sidebar and the status bar share it. */
  async function read(fresh = false) {
    if (!fresh && reading && Date.now() - reading.at < READING_KEPT_MS) return reading
    inFlight ??= (async () => {
      const [servers, quota] = await Promise.all([
        readServers({ fresh }),
        orcaCli(['account', 'list']).then(readQuota, (error) => ({ accounts: [], missing: [], error: error.message }))
      ])
      reading = { at: Date.now(), servers, quota }
    })().finally(() => {
      inFlight = null
    })
    await inFlight
    void updateStatusBar()
    return reading
  }

  async function updateStatusBar() {
    const servers = (await withRoom(reading.servers)).filter((server) => server.id !== LOCAL)
    const online = servers.filter((server) => server.online)
    const room = online.filter((server) => !server.skipped).reduce((sum, server) => sum + server.room, 0)
    const lines = servers.map((server) => `${server.name}: ${server.online ? `room for ${server.room}` : 'not reachable'}`)
    await orca.host.call('statusBar.update', {
      id: 'servers',
      text: servers.length === 0 ? 'No servers' : `${online.length}/${servers.length} servers, room for ${room}`,
      tone: online.length < servers.length || (servers.length > 0 && room === 0) ? 'warning' : 'neutral',
      tooltip: (lines.join('\n') || 'Pair a server in Settings to see it here').slice(0, 256)
    }).catch((error) => orca.log(`Status bar: ${error.message}`))
  }

  /** Recent threads with their state. Orca tells plugins about this computer's workspaces only, so each server is asked. */
  async function recentThreads(servers) {
    const recent = (await orca.storage.get('recent')) ?? []
    const online = servers.filter((server) => server.online && recent.some((thread) => thread.serverId === server.id))
    const states = new Map()
    await Promise.all(online.map(async (server) => {
      const rows = await readWorkspaces(server.id).catch(() => null)
      if (rows) states.set(server.id, rows)
    }))
    // A server that answered without the thread no longer has it. One that did not answer says nothing about it.
    return recent
      .filter((thread) => states.get(thread.serverId)?.has(thread.id) ?? true)
      .map((thread) => ({ ...thread, state: states.get(thread.serverId)?.get(thread.id) ?? null }))
  }

  orca.panels.handle('overview', async (input) => {
    const { at, servers, quota } = await read(input?.fresh === true)
    return { at, servers: await withRoom(servers), quota, recent: await recentThreads(servers) }
  })

  orca.panels.handle('start', async (input) => {
    const prompt = String(input?.prompt ?? '').trim()
    const projectKey = String(input?.projectKey ?? '')
    if (!prompt) throw refuse('invalid_params', 'Write what the thread should do.')
    if (!projectKey) throw refuse('invalid_params', 'Choose a project.')

    const { servers: readings, quota } = await read(true)
    const agent = input.agent || pickAgent(quota.accounts)?.agent || 'claude'
    const servers = await withRoom(readings)
    let server
    if (input.serverId) {
      server = servers.find((entry) => entry.id === input.serverId)
      const reason = server ? blocker(server, { projectKey, agent }) : 'is no longer paired'
      if (reason) throw refuse('conflict', `${server?.name ?? 'That server'} ${reason}.`)
    } else {
      const pick = pickServer(servers, { projectKey, agent })
      if (!pick.server) {
        const why = pick.passed.map((entry) => `${entry.name}: ${entry.reason}`).join('. ')
        throw refuse('conflict', `No server can take this thread. ${why}.`)
      }
      server = pick.server
    }

    const project = server.projects.find((entry) => entry.key === projectKey)
    const claim = { server: server.id, at: Date.now() }
    pending.push(claim)
    const args = ['worktree', 'create', '--repo', `id:${project.repoId}`, '--name', nameFor(prompt), '--agent', agent]
    // Written as one word so a prompt that starts with dashes is not taken for an option.
    args.push(`--prompt=${prompt}`)
    if (input.model) args.push(`--model=${String(input.model).trim()}`)
    let created
    try {
      created = await orcaCli(args, { server: server.id === LOCAL ? undefined : server.id, timeout: 110_000 })
    } catch (error) {
      if (UNCERTAIN.includes(error.code)) {
        throw refuse('timeout', `${server.name} did not confirm the start. Look there before you try again, or it may run twice.`)
      }
      pending = pending.filter((entry) => entry !== claim)
      throw refuse('action_failed', `${server.name}: ${error.message}`)
    }
    const worktree = created.worktree
    const thread = {
      id: worktree.id,
      serverId: server.id,
      serverName: server.name,
      project: project.name,
      name: worktree.displayName,
      agent,
      startedAt: Date.now()
    }
    const recent = (await orca.storage.get('recent')) ?? []
    await orca.storage.set('recent', [thread, ...recent].slice(0, RECENT_KEPT))
    void updateStatusBar()
    return thread
  })

  // Orca opens a plugin's full page through a file, so the page gets a small one in a folder of its own.
  orca.commands.register('servers.open', async () => {
    const folder = join(homedir(), '.local', 'share', 'orca-server-balancer', 'Servers')
    const file = join(folder, 'Servers and quota')
    await mkdir(folder, { recursive: true })
    await writeFile(file, 'Orca shows the Server Balancer page when you open this file.\n')
    const { plugins } = await orcaCli(['plugin', 'list'])
    const key = plugins.map((plugin) => plugin.pluginKey).find((name) => name.endsWith('.server-balancer'))
    await orcaCli(['plugin', 'open', key, '--editor', file])
  })

  async function keepCurrent() {
    try {
      await read()
    } catch (error) {
      orca.log(`Refresh: ${error.message}`)
    }
    const minutes = Number((await orca.settings.get('refreshMinutes').catch(() => 5)) ?? 5)
    setTimeout(keepCurrent, Math.max(1, minutes) * 60_000)
  }
  void keepCurrent()
}

/** A short branch name from the first words of the prompt. */
function nameFor(prompt) {
  const words = prompt.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[a-z0-9]+/g) ?? []
  let name = ''
  for (const word of words) {
    if (name.length + word.length > 40) break
    name += (name && '-') + word
  }
  return name || 'thread'
}

function refuse(code, message) {
  return Object.assign(new Error(message), { code })
}
