/** The authenticated machine socket carries public keywords and bounded readings only.
 * No file access, user-supplied URL, command dispatch or rental wake. */
import { tooMany } from "../auth.ts"
import { firecrawlEnabled } from "../god/firecrawl.ts"
import { readSearch, searchPublic } from "../god/plan-search.ts"
import { all, automationPaused, get } from "../store.ts"
import { conns, keysTable, sendFrame, VALID_ID, type Conn } from "./machine-state.ts"

const active = new WeakMap<Conn, number>()

export function researching(conn: Conn) {
  return (active.get(conn) ?? 0) > 0
}

function permitted(conn: Conn) {
  const s = get("server", conn.server)
  return !automationPaused && conn.welcomed && !conn.updating && conns.get(conn.server) === conn
    && keysTable.get(conn.server)?.hash === conn.keyHash && s?.on && s.agent?.joined && !s.agent.revoked
    && (!s.rented || (s.rented.state === "awake" && !s.rented.drain)) && firecrawlEnabled()
}

export async function research(conn: Conn, msg: Record<string, unknown>) {
  const { id, query } = msg
  if (typeof id !== "string" || !VALID_ID.test(id)) return
  const reply = (readings?: Awaited<ReturnType<typeof searchPublic>>) => {
    if (conns.get(conn.server) === conn) sendFrame(conn, { t: "research.result", id, readings })
  }
  const count = active.get(conn) ?? 0
  if (typeof query !== "string" || query.length > 120 || !permitted(conn) || count >= 3
      || tooMany("research " + conn.server, 12)) return reply()
  const request = readSearch(JSON.stringify({ search: query }))
  if (!request) return reply()
  active.set(conn, count + 1)
  try {
    const readings = await searchPublic(request, all("project"), { firecrawlOnly: true })
    reply(permitted(conn) ? readings : undefined)
  } catch { reply() }
  finally { active.set(conn, active.get(conn)! - 1) }
}
