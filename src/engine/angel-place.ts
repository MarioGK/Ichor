import { godWaitingForBeta } from "../god.ts"
import { wakeEngine } from "../hear.ts"
import { isIll } from "../ill.ts"
import type { Wait } from "../models.ts"
import { projectProvider } from "../project-providers.ts"
import { forGods, GOD_HOME } from "../server-role.ts"
import { crowd, reserve, room } from "../servers.ts"
import { usable } from "../startup-memory.ts"
import { get } from "../store.ts"
import { ready } from "../t3.ts"
import { supportsTask } from "../task-dispatch.ts"
import type { Project, Server } from "../types.ts"

type Seat = { server: Server; release: () => void }
const wait = (why: string): Wait => ({ cause: "room", wait: "The Angel is waiting. " + why })

/** Workspace server rules apply to workers. An Angel can only review on beta. */
export function reviewServer(p: Project, model: string, quest?: string): Server | Wait {
  if ((get("project", p.id) ?? p).archived) return { wait: "This workspace is archived." }
  const s = get("server", GOD_HOME)
  if (!s?.on || !forGods(s)) return wait("Beta is unavailable.")
  if (isIll(s, p.id)) return wait("Beta is recovering from a recent failure.")
  if (!s.load || (s.load.online && !usable(s.load, Date.now()))) return wait("Beta is being measured.")
  if (!s.load.online) return wait("Beta does not answer right now.")
  if (!room(s, quest)) return wait("Beta is full right now.")
  if (!supportsTask(s, model)) return wait("Beta does not currently offer the selected model.")
  const c = crowd(s.id, quest, s.load)
  const afterAngel = { ...c, agents: c.agents + 1, fresh: c.fresh + 1, memoryPending: c.memoryPending + 1 }
  if (!room(s, undefined, afterAngel) && godWaitingForBeta()) {
    wakeEngine()
    return wait("A God conversation is waiting for beta.")
  }
  return s
}

export async function angelPlace(p: Project, quest: string | undefined, model: string): Promise<Seat | Wait> {
  const s = reviewServer(p, model, quest)
  if ("wait" in s) return s
  let state = await projectProvider(s, p, model)
  if (state === "unknown") {
    const current = reviewServer(p, model, quest)
    if ("wait" in current) return current
    const release = reserve(s.id, quest)
    try { await ready(s, p, true) } catch { return wait("Beta could not prepare this workspace.") } finally { release() }
    state = await projectProvider(s, p, model)
  }
  if (state !== "enabled") return wait(state === "disabled"
    ? "Enable the selected provider for this workspace on beta."
    : "I could not confirm provider access on beta.")
  // A different review may have taken the remaining capacity during the provider check.
  const current = reviewServer(p, model, quest)
  if ("wait" in current) return current
  if (current.ssh !== s.ssh) return wait("The connection to beta changed.")
  return { server: current, release: reserve(current.id, quest) }
}
