/**
 * Whether the models of a workspace really answer on its rented machine. Each machine asks each of them one tiny question through the relay,
 * with its own token, right after its start. Only then does an agent with that model go there (canRun in catalog.ts). Until then, and when
 * there is no answer, the agent starts on a server that has the model: a machine is never a reason for another model.
 */
import * as a37 from "./agent37.ts"
import { onRented, wished } from "./rent-models.ts"
import { all, get, save } from "./store.ts"
import type { Server } from "./types.ts"

/** After no answer the next question comes so much later. What answered is asked again after some hours. */
export const timing = { againMs: 2 * 60_000, freshMs: 6 * 60 * 60_000 }
const key = (model: string) => model.split(":")[0]!

/** One line for each model that answered. OpenCode's models speak one of two languages. */
const ASK = `. ~/.ichor/env
q() { curl -s -m 45 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $ICHOR_MODEL_KEY" -H 'content-type: application/json' -H 'anthropic-version: 2023-06-01' "$ANTHROPIC_BASE_URL/v1/$1" -d "$2"; }
one() { local k=$1 p=$2 m=$3 c=
  case "$p" in
    codex) command -v codex >/dev/null && c=$(q responses "{\\"model\\":\\"$m\\",\\"input\\":\\"Say ok.\\"}");;
    claudeAgent) command -v claude >/dev/null && c=$(q messages "{\\"model\\":\\"$m\\",\\"max_tokens\\":8,\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"Say ok.\\"}]}");;
    *) command -v opencode >/dev/null && { c=$(q responses "{\\"model\\":\\"$m\\",\\"input\\":\\"Say ok.\\"}"); [ "$c" = 200 ] || c=$(q chat/completions "{\\"model\\":\\"$m\\",\\"max_tokens\\":8,\\"messages\\":[{\\"role\\":\\"user\\",\\"content\\":\\"Say ok.\\"}]}"); };;
  esac
  [ "$c" = 200 ] && echo "@answers $k" || echo "@silent $k $c"; }
while read -r k p m; do [ -z "$k" ] || one "$k" "$p" "$m" & done; wait`

const asking = new Set<string>(), asked = new Map<string, number>()
/** The models that somebody of this workspace may want there, by the names that everybody knows. */
export const wants = (project: string | undefined): string[] => {
  const p = project ? get("project", project) : undefined
  return [...new Set([...Object.values(p?.models ?? {}), ...Object.values(p?.allowed ?? {}).flat(), ...(wished.get(project ?? "") ?? [])].filter((m): m is string => !!m && !!onRented(m)).map(key))]
}

/** Asks what is not known yet. Beside the start of a machine and at each look. Never throws and is never waited for. */
export async function ask(id: string, now = Date.now(), retry = false) {
  const s = get("server", id), instance = s?.rented?.instance
  if (retry && asking.has(id)) throw new Error("Model checks are already running.")
  if (!s?.rented || !instance || asking.has(id) || (s.rented.state !== "awake" && s.rented.state !== "making")) return
  const old = s.rented.answers ?? {}
  const open = wants(s.rented.project).filter(k => !(old[k] && now - old[k]! < timing.freshMs) && (old[k] === undefined || now - (asked.get(`${instance} ${k}`) ?? 0) > (retry ? 15_000 : timing.againMs)))
  if (!open.length) { if (retry) throw new Error("No failed model is due for a retry. Wait at least 15 seconds."); return }
  asking.add(id)
  for (const k of open) asked.set(`${instance} ${k}`, now)
  try {
    const lines = open.map(k => { const there = onRented(k)!, i = there.indexOf("/"); return `${k} ${there.slice(0, i)} ${there.slice(i + 1).replace(/^cliproxy\//, "")}` })
    const r = await a37.exec(instance, ASK, {}, `${lines.join("\n")}\n`, 60_000), cur = get("server", id)
    // It may be another machine by now, or asleep again.
    if (cur?.rented?.instance !== instance || cur.rented.state === "asleep") return
    const said = Object.fromEntries(open.map(k => [k, r.out.split("\n").includes(`@answers ${k}`) ? now : 0]))
    const silent = open.filter(k => !said[k])
    if (silent.length) console.warn("Agent 37:", id, "gets no answer from", silent.join(", "), (r.out.match(/^@silent .*$/gm) ?? [r.err]).join(" / ").slice(0, 300))
    save("server", { ...cur, rented: { ...cur.rented, answers: { ...cur.rented.answers, ...said } } })
  } finally { asking.delete(id) }
}
export function look(now: number) {
  for (const s of all("server") as Server[]) if (s.rented?.state === "awake") void ask(s.id, now).catch(e => console.error("Agent 37: the models of", s.id, e instanceof Error ? e.message : e))
}
