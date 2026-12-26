/** The list of models as the one who asks may see it: the owner all of it, a member only the servers that work for their Gods. */
import { modelList } from "./catalog.ts"
import { inside, isMember, seen, seesServer } from "./member.ts"
import type { ModelList } from "./model-list.ts"
import { get } from "./store.ts"

export function modelsFor(me: { id: string; owner: boolean }): ModelList | undefined {
  const list = modelList()
  if (me.owner) return list
  if (!isMember(me)) return
  const { gods } = seen(me), sees = (x: { id: string }) => { const s = get("server", x.id); return !!s && seesServer(s, gods) }
  return inside(me, {
    at: list.at,
    models: list.models.map(m => ({ ...m, servers: m.servers.filter(sees) })).filter(m => m.servers.length),
    servers: list.servers.filter(sees),
  })
}
