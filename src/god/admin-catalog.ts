import { catalogFor } from "../admin/mcp-catalog.ts"
import { discoveryOrigin } from "../admin/intake.ts"
import { context } from "../capabilities/access.ts"
import { rank } from "../capabilities/rank.ts"
import { registry } from "../capabilities/registry.ts"
import type { Context, Entry } from "../capabilities/types.ts"
import type { Message } from "../types.ts"
import { requestedChanges, fallback } from "./admin-intent.ts"
import { suggestedControl } from "./admin-discovery.ts"

// Only static forward schemas and choice labels. Never include observations,
// target IDs, restore values, session data or the text of the request.
function guidance(e: Entry, value: unknown) {
  const schema = value as { enum?: unknown[]; const?: boolean; type?: string; properties?: object;
    description?: string; minimum?: number; maximum?: number; oneOf?: object[] }
  if (schema.enum) return schema.enum.map(v => {
    const label = e.choices.find(c => c.value === v)?.label
    return (label && label !== String(v) ? label + "=" : "") + JSON.stringify(v)
  }).join(", ")
  if (schema.const !== undefined) return String(schema.const)
  if (schema.properties) return "fields " + Object.keys(schema.properties).join(", ")
  if (schema.minimum !== undefined) return schema.type + " " + schema.minimum + "–" + schema.maximum
  return schema.description ?? schema.type ?? "inspect options"
}

export function writerHints(c: Context, text: string) {
  const rows = new Map(catalogFor(c).filter(r => r.mode === "one-off" && r.change).map(r => [r.id, r]))
  const eligible = registry.filter(e => rows.has(e.id))
  const query = text.slice(0, 256)
  const exact = query.match(/\b(?:setting|order|move|control)\.[\w.-]+/)?.[0]
  const preferred = exact ?? requestedChanges(text)?.[0]?.id ??
    (/^(?:why did it switch|what would happen if i changed it)\??$/i.test(query) ? fallback : suggestedControl(query))
  const ranked = rank(query, eligible)
  const top = eligible.find(e => e.id === preferred)
  return [...new Set(top ? [top, ...ranked] : ranked)].slice(0, 4).map(e => {
    const change = rows.get(e.id)!.change!
    const target = change.required.includes("target") ? " target required" : ""
    return [e.id, e.title, e.scope + target, e.risk, guidance(e, change.properties.value).slice(0, 180)].join("|")
  })
}

export function promptCatalog(note: Message) {
  const origin = discoveryOrigin(note)
  if (!origin || origin.audience !== "private") return
  try {
    const c = context(origin.me, { project: origin.project, quest: origin.quest, audience: origin.audience }, origin.socket)
    return { policy: c.me.owner && !c.quest, lines: writerHints(c, note.text) }
  } catch {
    // A removed quest or expired account cannot supply private hints.
    return
  }
}
