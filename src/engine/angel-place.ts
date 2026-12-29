import { godWaitingForBeta } from "../god.ts"
import { wakeEngine } from "../hear.ts"
import { isIll } from "../ill.ts"
import type { Wait } from "../models.ts"
import { projectProvider } from "../project-providers.ts"
import { allowed, angelHost, forGods, GOD_HOME } from "../server-role.ts"
import { crowd, reserve, room } from "../servers.ts"
import { usable } from "../startup-memory.ts"
import { all, get } from "../store.ts"
import { ready } from "../t3.ts"
import { supportsTask } from "../task-dispatch.ts"
import type { Project, Server } from "../types.ts"

type Seat = { server: Server; release: () => void }
const wait = (why: string): Wait => ({ cause: "room", wait: "The Angel is waiting. " + why })
const hostLabel = (s: Server | undefined) => !s || s.id === GOD_HOME ? "beta" : s.id

function checkServer(p: Project, s: Server | undefined, model: string, quest?: string, spare?: boolean): Server | Wait {
  const who = hostLabel(s)
  if (!s?.on || !angelHost(p, s)) return wait(`${who === "beta" ? "Beta" : who} is unavailable.`)
  if (isIll(s, p.id)) return wait(`${who === "beta" ? "Beta" : who} is recovering from a recent failure.`)
  if (!s.load || (s.load.online && !usable(s.load, Date.now()))) return wait(`${who === "beta" ? "Beta" : who} is being measured.`)
  if (!s.load.online) return wait(`${who === "beta" ? "Beta" : who} does not answer right now.`)
  if (!room(s, quest)) return wait(`${who === "beta" ? "Beta" : who} is full right now.`)
  // A Seraph makes a review faster. The last place stays for who could not begin at all without it.
  if (spare) {
    const c = crowd(s.id, quest, s.load)
    if (!room(s, undefined, { ...c, agents: c.agents + 1, fresh: c.fresh + 1, memoryPending: c.memoryPending + 1 })) return wait(`${who === "beta" ? "Beta" : who} has only one place left.`)
  }
  if (!supportsTask(s, model)) return wait(`${who === "beta" ? "Beta" : who} does not currently offer the selected model.`)
  if (forGods(s)) {
    const c = crowd(s.id, quest, s.load)
    const afterAngel = { ...c, agents: c.agents + 1, fresh: c.fresh + 1, memoryPending: c.memoryPending + 1 }
    if (!room(s, undefined, afterAngel) && godWaitingForBeta()) {
      wakeEngine()
      return wait("A God conversation is waiting for beta.")
    }
  }
  return s
}

/** Owned workers with room come first so Gods keep beta-gods free; beta-gods stays available as fallback. */
function readyServers(p: Project, model: string, quest?: string, exclude?: ReadonlySet<string>, spare?: boolean): { ready: Server[]; fallback: Wait } {
  const owned = all("server")
    .filter(s => !s.rented && allowed(p, s) && !exclude?.has(s.id))
    .sort((a, b) => room(b, quest) - room(a, quest))
  const ready: Server[] = []
  let workerWait: Wait | undefined
  for (const s of owned) {
    const res = checkServer(p, s, model, quest, spare)
    if ("wait" in res) workerWait ??= res
    else ready.push(res)
  }
  const beta = exclude?.has(GOD_HOME) ? undefined : get("server", GOD_HOME)
  const betaRes = exclude?.has(GOD_HOME) ? undefined : checkServer(p, beta, model, quest, spare)
  if (betaRes && !("wait" in betaRes)) ready.push(betaRes)
  const fallback = (betaRes && "wait" in betaRes ? betaRes : undefined) ?? workerWait ?? wait("No eligible server is available.")
  return { ready, fallback }
}

/** Angels can review on eligible owned workers or beta-gods (never rented machines). */
export function reviewServer(p: Project, model: string, quest?: string, exclude?: ReadonlySet<string>): Server | Wait {
  const project = get("project", p.id) ?? p
  if (project.archived) return { wait: "This workspace is archived." }
  const { ready, fallback } = readyServers(project, model, quest, exclude)
  return ready[0] ?? fallback
}

export async function angelPlace(p: Project, quest: string | undefined, model: string, exclude?: ReadonlySet<string>, spare?: boolean): Promise<Seat | Wait> {
  const project = get("project", p.id) ?? p
  if (project.archived) return { wait: "This workspace is archived." }
  const { ready: candidates, fallback } = readyServers(project, model, quest, exclude, spare)
  if (!candidates.length) return fallback
  let waiting: Wait | undefined
  for (const s of candidates) {
    const who = hostLabel(s)
    let state = await projectProvider(s, project, model)
    if (state === "unknown") {
      const current = checkServer(project, get("server", s.id), model, quest, spare)
      if ("wait" in current) { waiting ??= current; continue }
      const release = reserve(s.id, quest)
      try { await ready(s, project, true) } catch { waiting ??= wait(`${who === "beta" ? "Beta" : who} could not prepare this workspace.`); continue } finally { release() }
      state = await projectProvider(s, project, model)
    }
    if (state !== "enabled") {
      waiting ??= wait(state === "disabled"
        ? `Enable the selected provider for this workspace on ${who}.`
        : `I could not confirm provider access on ${who}.`)
      continue
    }
    // A different review may have taken the remaining capacity during the provider check.
    const current = checkServer(project, get("server", s.id), model, quest, spare)
    if ("wait" in current) { waiting ??= current; continue }
    if (current.ssh !== s.ssh) { waiting ??= wait(`The connection to ${who} changed.`); continue }
    return { server: current, release: reserve(current.id, quest) }
  }
  return waiting ?? fallback
}
