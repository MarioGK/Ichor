/** The list of models as the one who asks may see it: the owner all of it, a member only the servers that work for their Gods. */
import { modelList } from "./catalog.ts"
import { soundSummary } from "./hearing.ts"
import { inside, isMember, seen, seesServer } from "./member.ts"
import { deepSeekWork, type OwnerModelList } from "./deepseek.ts"
import { isFlash, modelChoices, type ModelServer } from "./model-list.ts"
import { rentedCan } from "./rent-models.ts"
import { all, get } from "./store.ts"

const soundIds = (servers: readonly ModelServer[]) => servers.filter(s => s.listed !== false && s.can).map(s => s.id)

export function modelsFor(me: { id: string; owner: boolean }): OwnerModelList | undefined {
  const list = modelList()
  if (me.owner) {
    // Read only recorded answers. Calling answers() here would schedule probes for untried models.
    for (const model of list.models) {
      if (model.maker.toLowerCase() !== "deepseek") continue
      let changed = false
      for (const row of model.servers) {
        const rented = get("server", row.id)?.rented
        if (!row.can || !rented) continue
        const at = rented.answers?.[model.key]
        if (!rentedCan(model.key)) row.why = "Unavailable on rented servers"
        else if (at === undefined) row.why = "Not yet checked on this server"
        else if (!(at > 0)) row.why = "No answer on this server"
        else continue
        row.can = false
        changed = true
      }
      if (changed) model.sound = soundSummary(model.key, soundIds(model.servers))
    }
    const models = modelChoices(list.models)
    const routineRoutes = list.models.filter(m => isFlash(m.key) && !models.includes(m))
    return { ...list, models, routineRoutes, deepseekWork: deepSeekWork(all("task"), all("quest")) }
  }
  if (!isMember(me)) return
  const { gods } = seen(me), sees = (x: { id: string }) => { const s = get("server", x.id); return !!s && seesServer(s, gods) }
  return inside(me, {
    at: list.at,
    models: modelChoices(list.models.map(m => {
      const servers = m.servers.filter(sees)
      return { ...m, servers, sound: soundSummary(m.key, soundIds(servers)) }
    }).filter(m => m.servers.length)),
    servers: list.servers.filter(sees),
  })
}
