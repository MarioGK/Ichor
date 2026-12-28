import { isDeepStrictEqual } from "node:util"
import { allow } from "../allow.ts"
import { sha } from "../auth.ts"
import { authorized } from "../capabilities/access.ts"
import { entries } from "../capabilities/fleet.ts"
import type { Change, Context } from "../capabilities/types.ts"
import { modelList } from "../catalog.ts"
import { orders } from "../orders/server.ts"
import { projectChange } from "../project-change.ts"
import { forGods, worker } from "../server-role.ts"
import { all, confirmWrite, get, save } from "../store.ts"
import type { Writer } from "./contracts.ts"

const rule = "setting.god.servers.rule"
const workers = "setting.god.servers.servers"
const use = "setting.ichor.servers.use"
const quiet = "order.server.quiet"
// Rental estimates also have fleet intent. Never derive this list from intent alone.
const ids = [rule, workers, use, quiet] as const

function deny(): never { throw Error("Fleet selection unavailable.") }

function resolve(c: Context, x: Change) {
  const entry = entries.find(e => e.id === x.id)
  if (!entry || !ids.some(id => id === x.id) || !authorized(c, entry, x.target, "change") ||
      !entry.adapter.validate(c, x).ok) deny()
  if (x.id === rule || x.id === workers) {
    const project = c.project && get("project", c.project.id)
    if (!project || project.archived) deny()
    const field = x.id === rule ? "rule" : "servers"
    if (field === "servers" && (!Array.isArray(x.value) || !x.value.every(id => {
      const server = get("server", id)
      return server && !server.rented && worker(server)
    }))) deny()
    return { kind: "project", id: project.id, project, field, value: structuredClone(project[field]) } as const
  }
  const server = x.target && get("server", x.target)
  if (!server || !(worker(server) || forGods(server))) deny()
  const r = server.rented
  if (r && (x.id !== use || !c.project || r.project !== c.project.id || r.state !== "awake")) deny()
  const value = x.id === use ? server.on : { on: server.quietThreads?.on ?? false, days: server.quietThreads?.days ?? 7 }
  return { kind: "server", id: server.id, server, value } as const
}

export const fleetWriters: readonly Writer[] = [{
  ids,
  async read(c, x) {
    const target = resolve(c, x)
    await confirmWrite(target.kind, target.id)
    const current = resolve(c, x)
    const identity = current.kind === "server"
      ? [current.server.rented?.instance, current.server.rented?.made, current.server.only, current.server.ssh]
      : current.id
    return {
      value: current.value,
      revision: sha(JSON.stringify([x.id, current.id, identity])) + "." + sha(JSON.stringify(current.value)),
      evidence: [current.kind === "project" ? "Saved workspace placement." : "Saved server preference."],
    }
  },
  async apply(c, x, guard) {
    const live = guard.recheck()
    if (live.me.session !== c.me.session || live.me.id !== c.me.id || live.project?.id !== c.project?.id) deny()
    const target = resolve(live, x)
    const { id } = target
    if (target.kind === "project") {
      const { project, field } = target
      const patch = { id, [field]: x.value }
      if (!live.me.owner) allow(live.me, "project", patch)
      const next = projectChange(project, patch, { id, now: live.now, projects: all("project"), servers: all("server"), catalog: modelList })
      // A placement edit must not normalize unrelated legacy model choices.
      save("project", { ...project, [field]: next[field] })
    } else if (x.id === use) {
      const patch = { id, on: x.value }
      if (!live.me.owner) allow(live.me, "server", patch)
      orders.server(patch)
    } else {
      const { on, days } = x.value as { on: boolean; days: number }
      orders["server.quiet"]({ id, on, days })
    }
    await confirmWrite(target.kind, id)
  },
  verify(before, after, x) {
    // A replacement machine with the same name and switch state is not a receipt.
    return before.revision.split(".")[0] === after.revision.split(".")[0] && isDeepStrictEqual(after.value, x.value)
  },
  inverse(before, x) { return { ...x, value: before.value } },
}]
