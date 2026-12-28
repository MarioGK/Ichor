/**
 * Whether the models of a workspace really answer on its rented machine. Each machine asks each of them one tiny question through the relay,
 * with its own token, right after its start. Only then does an agent with that model go there (canRun in catalog.ts). Until then, and when
 * there is no answer, the agent starts on a server that has the model: a machine is never a reason for another model.
 */
import * as a37 from "./agent37.ts"
import { onRented, probeKey, wished } from "./rent-models.ts"
import { privateTable } from "./private-store.ts"
import { all, get, listen, save } from "./store.ts"
import type { Server } from "./types.ts"

/** After no answer the next question comes so much later. Permanent rejections (400/missing) and rate limits (429) back off longer. What answered is asked again after some hours. */
export const timing = { againMs: 2 * 60_000, limitMs: 10 * 60_000, permanentMs: 30 * 60_000, freshMs: 6 * 60 * 60_000 }

/** Check the installed adapter's route and require an actual reply, even on HTTP 200. */
const ASK = `. ~/.ichor/env
one() { local k=$1 p=$2 m=$3 c=missing tool
  case "$p" in codex) tool=codex;; claudeAgent) tool=claude;; *) tool=opencode;; esac
  if command -v "$tool" >/dev/null; then
    c=$(node -e '
const [tool, model] = process.argv.slice(1), env = process.env
async function probe() {
  let route = tool === "claude" ? "messages" : "responses"
  if (tool === "opencode") {
    const cfg = require(env.HOME + "/.config/opencode/opencode.json").provider.cliproxy
    if (!Object.hasOwn(cfg.models, model)) return "missing"
    if ((cfg.models[model].provider?.npm ?? cfg.npm) === "@ai-sdk/openai-compatible") route = "chat/completions"
  }
  const messages = [{ role: "user", content: "Call sum with a=73 and b=29. No text." }]
  const parameters = { type: "object", properties: { a: { type: "integer" }, b: { type: "integer" } }, required: ["a", "b"] }
  const fn = { name: "sum", description: "Add two integers.", parameters }
  const body = route === "responses" ? { model, input: messages, tools: [{ type: "function", ...fn }] } :
    route === "messages" ? { model, messages, max_tokens: 512, tools: [{ name: fn.name, description: fn.description, input_schema: parameters }] } :
    { model, messages, tools: [{ type: "function", function: fn }] }
  const r = await fetch(env.ANTHROPIC_BASE_URL + "/v1/" + route, {
    method: "POST", signal: AbortSignal.timeout(45000), body: JSON.stringify(body),
    headers: { authorization: "Bearer " + env.ICHOR_MODEL_KEY, "content-type": "application/json", ...(route === "messages" && { "anthropic-version": "2023-06-01" }) }
  })
  if (!r.ok) {
    if (r.status !== 429) return r.status
    if (r.headers.get("x-ichor-limit") === "machine") return "relay-full"
    const header = r.headers.get("retry-after")?.trim() || ""
    const seconds = /^\\d+$/.test(header) ? Number(header) : Math.ceil((Date.parse(header) - Date.now()) / 1000)
    return Number.isSafeInteger(seconds) && seconds > 0 ? "429:" + seconds : 429
  }
  const data = await r.json()
  const call = route === "messages" ? data.content?.find(x => x.type === "tool_use") :
    route === "responses" ? data.output?.find(x => x.type === "function_call") :
    data.choices?.[0]?.message?.tool_calls?.[0]?.function
  const args = call?.input ?? JSON.parse(call?.arguments || "{}")
  return !data.error && call?.name === "sum" && args.a === 73 && args.b === 29 ? "ok" : "no-tool-call"
}
probe().then(console.log, () => console.log("failed"))' "$tool" "$m")
  fi
  [ "$c" = ok ] && echo "@answers $k" || echo "@silent $k $c"; }
while read -r k p m; do [ -z "$k" ] || one "$k" "$p" "$m" & done; wait`

// Rentals share a single upstream model proxy. A quota is specific to its
// route, while tool installation and the relay's local slot limit are not.
const cooldowns = privateTable<{ until: number }>("rental_model_cooldowns")
const asking = new Map<string, { instance: string; open: string[] }>(), asked = new Map<string, number>(), lastWarn = new Map<string, string>()
// Sleep and wake retain the instance id. Retire the old check before a new wake can reuse it.
listen(c => {
  if (c.kind !== "server") return
  if ("gone" in c) return void asking.delete(c.gone)
  const check = asking.get(c.doc.id), r = c.doc.rented
  if (check && (r?.instance !== check.instance || r.recoveryUntil !== undefined || (r.state !== "awake" && r.state !== "making"))) asking.delete(c.doc.id)
})
/** The models that somebody of this workspace may want there, by the names that everybody knows. */
export const wants = (project: string | undefined): string[] => {
  const p = project ? get("project", project) : undefined
  return [...new Set([...Object.values(p?.models ?? {}), ...Object.values(p?.allowed ?? {}).flat(), ...(wished.get(project ?? "") ?? [])].filter((m): m is string => !!m && !!onRented(m)).map(probeKey))]
}

function backoffFor(code: string | undefined): number {
  if (code === "400" || code === "missing") return timing.permanentMs
  if (code === "429" || code === "relay-full") return timing.limitMs
  if (code?.startsWith("429:")) {
    const sec = Number(code.slice(4))
    if (Number.isSafeInteger(sec * 1000) && sec > 0) return Math.max(sec * 1000, timing.limitMs)
    return timing.limitMs
  }
  return timing.againMs
}

/** Asks what is not known yet. Beside the start of a machine and at each look. Never throws and is never waited for. */
export async function ask(id: string, now = Date.now(), retry = false) {
  const s = get("server", id), instance = s?.rented?.instance
  if (retry && asking.has(id)) throw new Error("Model checks are already running.")
  if (!s?.rented || s.rented.recoveryUntil !== undefined || !instance || asking.has(id) || (s.rented.state !== "awake" && s.rented.state !== "making")) return
  const old = s.rented.answers ?? {}, retryAt = s.rented.modelRetryAt
  const due = wants(s.rented.project).filter(k => {
    if (old[k] && now - old[k]! < timing.freshMs) return false
    if (!retry && (now < (cooldowns.get(k)?.until ?? 0) || [...asking.values()].some(check => check.open.includes(k)))) return false
    if (old[k] === undefined) return true
    const key = `${instance} ${k}`
    return retry ? now - (asked.get(key) ?? 0) > 15_000 : now > (retryAt?.[k] ?? (asked.get(key) ?? 0) + timing.againMs)
  })
  // Leave half the relay slots for running agents. The next look picks up models still waiting.
  const open = due.sort((a, b) => (asked.get(`${instance} ${a}`) ?? 0) - (asked.get(`${instance} ${b}`) ?? 0)).slice(0, 8)
  if (!open.length) { if (retry) throw new Error("No failed model is due for a retry. Wait at least 15 seconds."); return }
  const check = { instance, open }
  asking.set(id, check)
  // Agent 37 exec retries can wake an already sleeping machine.
  const recheck = () => { if (asking.get(id) !== check) throw new Error("This rental model check has ended.") }
  for (const k of open) asked.set(`${instance} ${k}`, now)
  try {
    const lines = open.map(k => { const there = onRented(k)!, i = there.indexOf("/"); return `${k} ${there.slice(0, i)} ${there.slice(i + 1).replace(/^cliproxy\//, "")}` })
    const r = await a37.exec(instance, ASK, {}, `${lines.join("\n")}\n`, 60_000, recheck), cur = get("server", id)
    // It may be another machine by now, or asleep again.
    if (asking.get(id) !== check || cur?.rented?.instance !== instance || cur.rented.state === "asleep") return
    const silentCodes = new Map<string, string>()
    for (const m of r.out.matchAll(/^@silent (\S+) (\S+)$/gm)) silentCodes.set(m[1]!, m[2]!)
    const answered = new Set(r.out.split("\n").filter(l => l.startsWith("@answers ")).map(l => l.slice(9)))
    const said = Object.fromEntries(open.map(k => [k, answered.has(k) ? now : 0]))
    // Save deadlines with the answers so a release cannot trigger early probes.
    const deadlines = { ...(cur.rented.answers && cur.rented.modelRetryAt) }
    for (const k of open) {
      const code = silentCodes.get(k)
      if (said[k]) {
        delete deadlines[k]
        cooldowns.del(k)
      } else {
        const limited = code === "429" || code?.startsWith("429:")
        const until = (limited ? Math.max(now, Date.now()) : now) + backoffFor(code)
        deadlines[k] = until
        if (limited) {
          if (until > (cooldowns.get(k)?.until ?? 0)) cooldowns.set(k, { until })
        }
      }
    }
    const silent = open.filter(k => !said[k])
    if (silent.length) {
      const detail = (r.out.match(/^@silent .*$/gm)?.sort() ?? [r.err]).join(" / ").slice(0, 300)
      if (lastWarn.get(instance) !== detail) {
        lastWarn.set(instance, detail)
        console.warn("Agent 37:", id, "gets no answer from", silent.join(", "), detail)
      }
    } else if (open.length === wants(cur.rented.project).length) {
      lastWarn.delete(instance)
    }
    save("server", { ...cur, rented: { ...cur.rented, answers: { ...cur.rented.answers, ...said },
      modelRetryAt: Object.keys(deadlines).length ? deadlines : undefined } })
  } finally { if (asking.get(id) === check) asking.delete(id) }
}
export function look(now: number) {
  for (const s of all("server") as Server[]) if (s.rented?.state === "awake") void ask(s.id, now).catch(e => console.error("Agent 37: the models of", s.id, e instanceof Error ? e.message : e))
}
