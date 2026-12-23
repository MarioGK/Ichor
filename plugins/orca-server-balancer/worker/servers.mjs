// Reads what each server is doing. Load is read every time; the lists that rarely change are kept for a few minutes.
import { orcaCli } from './orca-cli.mjs'

const LISTS_KEPT_MS = 5 * 60_000
const lists = new Map()

export const LOCAL = 'local'

async function readLists(id, server, fresh) {
  const kept = lists.get(id)
  if (!fresh && kept && Date.now() - kept.at < LISTS_KEPT_MS) return kept
  const [repos, checkouts, installed] = await Promise.all([
    orcaCli(['repo', 'list'], { server }),
    orcaCli(['worktree', 'list', '--limit', '1000'], { server }),
    // Older servers cannot answer this. An empty list means "unknown" and does not rule a server out.
    orcaCli(['agent', 'installed'], { server }).catch(() => null)
  ])
  // Orca keeps listing a project after its folder is gone. Its main checkout then has no commit.
  const gone = new Set(checkouts.worktrees.filter((row) => row.isMainWorktree && row.head === '').map((row) => row.repoId))
  const listed = (repos.repos ?? []).filter((repo) => repo.kind !== 'folder')
  const read = {
    at: Date.now(),
    missing: listed.filter((repo) => gone.has(repo.id)).map((repo) => repo.displayName),
    projects: listed
      .filter((repo) => !gone.has(repo.id))
      .map((repo) => ({
        // The same project has another id and path on each server, so its Git remote identifies it.
        key: repo.gitRemoteIdentity?.canonicalKey ?? `name:${repo.displayName}`,
        name: repo.displayName,
        repoId: repo.id
      })),
    agents: (installed?.agents ?? []).map(({ id: agent, name }) => ({ id: agent, name }))
  }
  lists.set(id, read)
  return read
}

async function readServer(host, fresh) {
  const server = host.id === LOCAL ? undefined : host.id
  const base = { id: host.id, name: host.name, platform: host.platform, projects: [], missing: [], agents: [], room: 0 }
  try {
    const [memory, running, { projects, missing, agents }] = await Promise.all([
      orcaCli(['diagnostics', 'memory'], { server }),
      orcaCli(['agent', 'list'], { server }),
      readLists(host.id, server, fresh)
    ])
    const count = (...states) => (running.agents ?? []).filter((agent) => states.includes(agent.state)).length
    return {
      ...base,
      online: true,
      memory: { total: memory.host.totalMemory, available: memory.host.availableMemory ?? memory.host.freeMemory },
      cores: memory.host.cpuCoreCount,
      load: memory.host.loadAverage1m,
      working: count('working'),
      needsYou: count('blocked', 'waiting'),
      done: count('done'),
      projects,
      missing,
      agents
    }
  } catch (error) {
    return { ...base, online: false, error: error.message }
  }
}

/** Every paired server, then this computer. */
export async function readServers({ fresh = false } = {}) {
  const { hosts } = await orcaCli(['host', 'list'])
  const known = hosts
    .filter((host) => host.kind === 'environment' || host.kind === 'local')
    .map((host) => ({
      id: host.kind === 'local' ? LOCAL : host.id,
      name: host.kind === 'local' ? 'This computer' : host.name,
      platform: host.platform ?? null
    }))
    .sort((a, b) => (a.id === LOCAL) - (b.id === LOCAL) || a.name.localeCompare(b.name))
  return Promise.all(known.map((host) => readServer(host, fresh)))
}

/** The state of each workspace on one server, by workspace id. */
export async function readWorkspaces(id) {
  const { worktrees } = await orcaCli(['worktree', 'ps', '--limit', '500'], { server: id === LOCAL ? undefined : id })
  return new Map(worktrees.map((worktree) => [worktree.worktreeId, threadState(worktree)]))
}

/** Orca calls a workspace "active" while its terminal is open, also after the agent has finished, so the agents decide. */
function threadState({ status, agents }) {
  const states = (agents ?? []).map((agent) => agent.state)
  if (states.some((state) => state === 'blocked' || state === 'waiting')) return 'permission'
  if (states.includes('working')) return 'working'
  return states.includes('done') ? 'done' : status
}
