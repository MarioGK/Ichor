// Decides which server gets the next thread. The page uses it to say where a thread would go, and the worker decides
// again with fresh numbers when the thread starts.

const GB = 1024 ** 3

/** Processor share one thread is expected to need on average. Agents mostly wait for the model. */
const CORES_PER_THREAD = 1

/** How many more threads fit. `pending` threads were just started and do not show in the numbers yet. */
export function roomOn(server, limits, pending = 0) {
  if (!server.online || !server.memory) return 0
  const byMemory = (server.memory.available - limits.keepFreeGb * GB) / (limits.memoryPerThreadGb * GB)
  const byCpu = (server.cores - server.load) / CORES_PER_THREAD
  return Math.max(0, Math.floor(Math.min(byMemory, byCpu)) - pending)
}

/** Why a server cannot take this thread, or null when it can. */
export function blocker(server, { projectKey, agent }) {
  if (!server.online) return 'not reachable'
  if (projectKey && !server.projects.some((project) => project.key === projectKey)) return 'does not have this project'
  if (agent && server.agents.length > 0 && !server.agents.some((entry) => entry.id === agent)) {
    return `does not have ${agent} installed`
  }
  return null
}

/** The server with the most room, or null with the reason each one was passed over. */
export function pickServer(servers, wanted) {
  const passed = []
  const fits = []
  for (const server of servers) {
    const reason = blocker(server, wanted) ?? (server.skipped ? 'skipped in settings' : server.room > 0 ? null : 'full')
    if (reason) passed.push({ name: server.name, reason })
    else fits.push(server)
  }
  fits.sort((a, b) => b.room - a.room || a.load / a.cores - b.load / b.cores || a.name.localeCompare(b.name))
  return { server: fits[0] ?? null, passed }
}
