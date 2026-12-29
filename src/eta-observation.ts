import { startEstimate } from "./status/eta.ts"
import { ETA_STEP_MS } from "./eta.ts"
import { recordFirstEta } from "./first-eta.ts"
import { eta, usual } from "./status.ts"
import { MAX_SENTENCE } from "./status/shared.ts"
import { all, get } from "./store.ts"

export type EtaSeen = { quest: string; form: "full" | "short"; text: string }

export function isSeen(body: unknown): body is EtaSeen {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false
  if (Reflect.ownKeys(body).length !== 3 || !Object.hasOwn(body, "quest")
    || !Object.hasOwn(body, "form") || !Object.hasOwn(body, "text")) return false
  const { quest, form, text } = body as Partial<EtaSeen>
  return typeof quest === "string" && /^[\w.-]{1,120}$/.test(quest)
    && (form === "full" || form === "short")
    && typeof text === "string" && text.length > 0 && text.length <= MAX_SENTENCE
}

/** The authenticated caller supplies the channel and workspace scope. Only the formatter supplies evidence. */
export async function observeEta(body: unknown, source: "page" | "cli" | "api", project?: string): Promise<boolean> {
  if (!isSeen(body)) return false
  const q = get("quest", body.quest)
  if (!q || (project !== undefined && q.project !== project)) return false
  const workspace = get("project", q.project)
  if (!workspace || workspace.archived) return false

  const at = Date.now()
  const allTasks = all("task")
  const tasks = allTasks.filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)
  const peers = all("quest").filter(peer => peer.project === q.project)
  const live = !!workspace.live
  const history = usual(peers, allTasks, q.project, { live })

  // A report can cross one formatter tick in transit. Keep the presentation from the matching tick.
  for (const now of [at, at - ETA_STEP_MS]) {
    const forecast = eta(q, tasks, history, { now, live, archived: !!workspace.archived })
    const full = body.form === "full"
    // Other pages and earlier clients still use the original approval wording.
    const est = source === "page" && full && body.text !== forecast?.text ? startEstimate(forecast) : forecast
    if (!est?.known) continue
    if (body.text !== (full ? est.text : est.short)) continue
    const shown = full ? est.presentation : est.shortPresentation
    if (!shown || (shown.middleMin === undefined && shown.upperMin === undefined)) continue
    return !!await recordFirstEta({ ...shown, at, source })
  }
  return false
}
