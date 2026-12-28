import { registry } from "../capabilities/registry.ts"
import type { Entry } from "../capabilities/types.ts"
import type { Writer } from "./contracts.ts"
import { workspaceWriters } from "./workspace.ts"
import { actionWriters } from "./actions.ts"
import { workWriters } from "./work.ts"
import { fleetWriters } from "./fleet.ts"
import { personalWriters } from "./personal.ts"
import { deviceWriters } from "./device.ts"

/** No prefix matching, order dispatch or fallback. Protected rental simulations
 * have fleet intent too, so intent alone never authorizes registration. */
export function buildWriters(entries: readonly Entry[], groups: readonly (readonly Writer[])[]): ReadonlyMap<string, Writer> {
  const expected = new Map<string, Entry>()
  const result = new Map<string, Writer>()
  for (const entry of entries) {
    if (expected.has(entry.id)) throw Error("Duplicate capability " + entry.id)
    expected.set(entry.id, entry)
  }
  for (const group of groups) for (const writer of group) {
    if (!Array.isArray(writer.ids) || !writer.ids.length ||
        [writer.read, writer.apply, writer.verify].some(fn => typeof fn !== "function"))
      throw Error("Incomplete administration writer")
    for (const id of writer.ids) {
      const entry = expected.get(id)
      if (!entry) throw Error("Unknown writer " + id)
      if (result.has(id)) throw Error("Duplicate writer " + id)
      if (entry.risk === "protected" || entry.risk === "read" ||
          ["inspect", "protected-ui"].includes(entry.adapter.intent.kind)) throw Error("Forbidden writer " + id)
      if (entry.reversibility === "undo" && typeof writer.inverse !== "function") throw Error("Missing inverse " + id)
      result.set(id, writer)
    }
  }
  for (const entry of entries) {
    if (["low", "consequential"].includes(entry.risk) && !result.has(entry.id)) throw Error("Missing writer " + entry.id)
  }
  return result
}

export const writers = buildWriters(registry, [
  workspaceWriters, actionWriters, workWriters, fleetWriters, personalWriters, deviceWriters,
])
