import { catalogFor } from "../admin/mcp-catalog.ts"
import { discoveryOrigin } from "../admin/intake.ts"
import { context, reader } from "../capabilities/access.ts"
import { rank } from "../capabilities/rank.ts"
import { registry } from "../capabilities/registry.ts"
import type { Context, Entry } from "../capabilities/types.ts"
import type { Message } from "../types.ts"
import { resolveLanguage } from "./admin-language.ts"
import { adminRequest, fallback } from "./admin-intent.ts"
import { suggestedControl } from "./admin-discovery.ts"

// Called lazily after the cheap lane check. A discussion may require a
// clarification even when it deliberately has no executable interpretation.
export function adminMessage(text: string) {
  if (adminRequest(text)) return true
  const subject = text.trim().replace(/^please +/i, "").replace(/[.!?]$/, "")
    .replace(/^(?:show|explain|inspect|set|change|enable|disable|turn on|turn off) (?:the |my )?/i, "")
  return /^(?:(?:browser |push )?notifications|(?:workspace )?(?:rental|rent|agent ?37) (?:key|credential))$/i.test(subject) ||
    registry.some(e => (e.risk === "read" || e.risk === "protected") && e.title.toLowerCase() === subject.toLowerCase()) ||
    /\b(?:defina|ajuste|mude|aumente|diminua)\b/i.test(text) && !!suggestedControl(text) ||
    /[?"“”«»`]/.test(text) && /\b(?:set|change|turn|stop|mute|enable|disable)\b/i.test(text) &&
      /\b(?:models?|repository|live version|quiet hours|care at night|inbox priority|fallback|sounds?|volume|settings?)\b/i.test(text)
}

// Only static forward schemas and choice labels. Never include observations,
// target IDs, restore values, session data or the text of the request.
function guidance(e: Entry, value: unknown): string {
  const schema = value as { enum?: unknown[]; const?: boolean; type?: string; properties?: Record<string, unknown>; items?: unknown; pattern?: string;
    description?: string; minimum?: number; maximum?: number; oneOf?: object[] }
  if (schema.enum) return schema.enum.map(v => {
    const label = e.choices.find(c => c.value === v)?.label
    return (label && label !== String(v) ? label + "=" : "") + JSON.stringify(v)
  }).join(", ")
  if (schema.const !== undefined) return String(schema.const)
  if (schema.items) return "array of " + guidance(e, schema.items)
  if (schema.oneOf) return schema.oneOf.map(option => guidance(e, option)).join(" or ")
  if (schema.properties) return "fields " + Object.entries(schema.properties)
    .filter(([key]) => !["order.todo", "order.habit", "order.schedule"].includes(e.id) || !["id", "changed"].includes(key))
    .map(([key, field]) => key + "=" + guidance(e, field).slice(0, 36)).join(", ")
  if (schema.pattern?.includes(":[0-5][0-9]") && schema.type === "string") return "HH:MM"
  if (schema.minimum !== undefined) return schema.type + " " + schema.minimum + "–" + schema.maximum
  return schema.description ?? schema.type ?? "inspect options"
}

export function writerHints(c: Context, text: string) {
  return hints(c, text, false)
}

function hints(c: Context, text: string, includeReads: boolean) {
  if (c.audience !== "private") return []
  const resolved = resolveLanguage(text, c)
  // Only an independently resolved named quest can narrow discovery.
  const single = resolved.kind === "exact" && resolved.changes.length === 1 ? resolved.changes[0] : undefined
  const bound = single?.target && !c.quest && registry.some(e => e.id === single.id && e.scope === "quest")
    ? context(c.me, { project: c.project?.id, quest: single.target, audience: c.audience }, undefined, () => { reader(c) })
    : c
  const rows = new Map(catalogFor(bound).filter(r => includeReads || r.mode === "one-off" && r.change).map(r => [r.id, r]))
  const eligible = registry.filter(e => rows.has(e.id))
  const query = text.slice(0, 256)
  const exact = query.match(/\b(?:setting|order|move|control)\.[\w.-]+/)?.[0]
  const preferred = resolved.kind === "exact" ? resolved.changes.map(x => x.id) :
    [exact ?? (/^(?:why did it switch|what would happen if i changed it)\??$/i.test(query) ? fallback : suggestedControl(query))]
  const top = preferred.flatMap(id => eligible.filter(e => e.id === id))
  return [...new Set([...top, ...rank(query, eligible)])].slice(0, 4).map(e => {
    const row = rows.get(e.id)!
    const change = row.change
    if (!change || row.mode !== "one-off") return [e.id, e.title, e.scope, e.risk, "explain only"].join("|")
    const target = change.required.includes("target") ? " named target" : ""
    return [e.id, e.title, e.scope + target, e.risk, guidance(e, change.properties.value).slice(0, 180)].join("|")
  })
}

export function promptCatalog(note: Message) {
  const origin = discoveryOrigin(note)
  if (!origin || origin.audience !== "private") return
  try {
    const c = context(origin.me, { project: origin.project, quest: origin.quest, audience: origin.audience }, origin.socket)
    return { policy: c.me.owner && !c.quest, lines: hints(c, note.text, true) }
  } catch {
    // A removed quest or expired account cannot supply private hints.
    return
  }
}
