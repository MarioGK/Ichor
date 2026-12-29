/**
 * Whether the models of a workspace really answer on its rented machine. Each machine asks each of them one tiny question through the relay,
 * with its own token, right after its start. Only then does an agent with that model go there (canRun in catalog.ts). Until then, and when
 * there is no answer, the agent starts on a server that has the model: a machine is never a reason for another model.
 */
import * as a37 from "./agent37.ts"
import { ASK } from "./rent-probe.ts"
import { onRented, probeKey, wished } from "./rent-models.ts"
import { privateTable } from "./private-store.ts"
import { all, get, listen, save } from "./store.ts"
import type { Server } from "./types.ts"

/** After no answer the next question comes so much later. Permanent rejections (400/missing) and rate limits (429) back off longer. What answered is asked again after some hours. */
export const timing = { againMs: 2 * 60_000, limitMs: 10 * 60_000, permanentMs: 30 * 60_000, freshMs: 6 * 60 * 60_000, outageMs: 15_000, retryDelayMs: 2_500, maxRetryAfterS: 7 * 86_400 }

export { ASK } from "./rent-probe.ts"

// Rentals share a single upstream model proxy. A quota is specific to its
// route, while tool installation and the relay's local slot limit are not.
const cooldowns = privateTable<{ until: number }>("rental_model_cooldowns")
/** The same relay quota applies after a wake and on every new machine. */
export const coolingDown = (model: string, now: number) => now < (cooldowns.get(probeKey(model))?.until ?? 0)
/** A model that answered nobody. A second machine asks the same relay with the same programs, so it is no reason to pay for one. */
const failures = privateTable<{ until: number; from?: string }>("rental_model_failures")
/** A full local relay may use one spare. Two distinct refusals in this workspace pause further orders. */
const busyRelay = privateTable<{ until: number; instance: string; blocked: boolean }>("rental_busy_relays")
/** The longest look at the models of one machine, so that its next answer comes before anybody pays. */
const ASK_MS = 60_000
/** `from` is the image of the next machine: programs that an older image lacks can be there. */
export function failing(project: string, model: string, from: string, now: number): boolean {
  const k = probeKey(model), local = `${project} ${k}`, here = failures.get(local), full = busyRelay.get(local)
  return now < (failures.get(k)?.until ?? 0) || (!!here && now < here.until && (here.from ?? from) === from) ||
    (!!full?.blocked && now < full.until)
}
const asking = new Map<string, { instance: string; open: string[] }>(), asked = new Map<string, number>(), lastWarn = new Map<string, Map<string, string>>()
// Sleep and wake retain the instance id. Retire the old check before a new wake can reuse it.
listen(c => {
  if (c.kind !== "server") return
  if ("gone" in c) { asking.delete(c.gone); lastWarn.delete(c.gone); return }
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
  if (code === "relay-full") return timing.outageMs
  if (code === "429") return timing.limitMs
  if (code?.startsWith("429:")) {
    const sec = Number(code.slice(4))
    const maxMs = timing.maxRetryAfterS * 1000
    if (Number.isFinite(sec) && sec > 0) return Math.max(Math.min(sec * 1000, maxMs), timing.limitMs)
    return timing.limitMs
  }
  return timing.againMs
}

const limitedByProvider = (code: string) => code === "429" || code.startsWith("429:")
/** Never admit a model from a failed command or conflicting receipts. Keep even a partial quota refusal. */
function receipts(open: string[], { ok, out, err }: { ok: boolean; out: string; err: string }) {
  const failed = !ok && err === "It took too long." ? "timeout" : "failed"
  const results = new Map<string, string>()
  for (const line of out.split("\n")) {
    const m = /^@(answers|silent) (\S+)(?: (.*))?$/.exec(line)
    if (!m || !open.includes(m[2]!)) continue
    const key = m[2]!, value = m[3] ?? "", first = results.get(key)
    let code = m[1] === "answers" ? ok && m[3] === undefined ? "ok" : failed :
      /^(?:[1-5]\d\d|429:\d+|missing|relay-full|no-tool-call|timeout|failed)$/.test(value) ? value : failed
    if (first) {
      if (limitedByProvider(first) && (!limitedByProvider(code) || backoffFor(first) >= backoffFor(code))) continue
      if (!limitedByProvider(code)) code = "failed"
    }
    results.set(key, code)
  }
  for (const k of open) if (!results.has(k)) results.set(k, failed)
  return results
}

/** Asks what is not known yet. Beside the start of a machine and at each look. Never throws and is never waited for. */
export async function ask(id: string, now = Date.now(), retry = false, force = false) {
  const s = get("server", id), instance = s?.rented?.instance
  if (retry && asking.has(id)) throw new Error("Model checks are already running.")
  if (!s?.rented || s.rented.recoveryUntil !== undefined || !instance || asking.has(id) || (s.rented.state !== "awake" && s.rented.state !== "making")) return
  const old = s.rented.answers ?? {}, retryAt = s.rented.modelRetryAt
  let blockedByCooldown = false
  const due = wants(s.rented.project).filter(k => {
    if (old[k] && now - old[k]! < timing.freshMs) return false
    const cooled = coolingDown(k, now)
    if (!force && cooled) {
      if (retry) blockedByCooldown = true
      return false
    }
    if (!retry && [...asking.values()].some(check => check.open.includes(k))) return false
    const nextTry = retryAt?.[k], key = `${instance} ${k}`
    if (old[k] === undefined) return retry ? (force || now - (asked.get(key) ?? 0) > 15_000) : !(nextTry !== undefined && now < nextTry)
    return retry ? (force || now - (asked.get(key) ?? 0) > 15_000) : now > (nextTry ?? (asked.get(key) ?? 0) + timing.againMs)
  })
  // Leave half the relay slots for running agents. The next look picks up models still waiting.
  const open = due.sort((a, b) => (asked.get(`${instance} ${a}`) ?? 0) - (asked.get(`${instance} ${b}`) ?? 0)).slice(0, 8)
  if (!open.length) {
    if (retry) throw new Error(blockedByCooldown ? "Model is in a provider rate-limit cooldown. Try again after it resets." : "No failed model is due for a retry. Wait at least 15 seconds.")
    return
  }
  const check = { instance, open }
  asking.set(id, check)
  // Agent 37 exec retries can wake an already sleeping machine.
  const recheck = () => { if (asking.get(id) !== check) throw new Error("This rental model check has ended.") }
  for (const k of open) asked.set(`${instance} ${k}`, now)
  try {
    const lines = open.map(k => { const there = onRented(k)!, i = there.indexOf("/"); return `${k} ${there.slice(0, i)} ${there.slice(i + 1).replace(/^cliproxy\//, "")}` })
    const r = await a37.exec(instance, ASK, { ICHOR_PROBE_RETRY_MS: String(timing.retryDelayMs) }, `${lines.join("\n")}\n`, ASK_MS, recheck), cur = get("server", id)
    // It may be another machine by now, or asleep again.
    if (asking.get(id) !== check || cur?.rented?.instance !== instance || cur.rented.state === "asleep") return
    const results = receipts(open, r), finished = Math.max(now, Date.now())
    const outage = open.every(k => ["502", "503", "504", "timeout"].includes(results.get(k)!))
    // Preserve non-expired deadlines even when answers were cleared on wake.
    const deadlines: Record<string, number> = {}
    for (const [k, until] of Object.entries(cur.rented.modelRetryAt ?? {})) {
      if (until > now) deadlines[k] = until
    }
    const warned = lastWarn.get(instance) ?? new Map<string, string>()
    if (outage) {
      // A slow outage must not eat its own backoff or send another paid machine to the same relay.
      for (const k of open) {
        deadlines[k] = finished + timing.outageMs
        failures.set(k, { until: Math.max(failures.get(k)?.until ?? 0, deadlines[k] + ASK_MS) })
      }
      const codes = [...new Set(results.values())].sort().join("/")
      if (warned.get("*") !== codes) {
        warned.set("*", codes)
        lastWarn.set(instance, warned)
        console.warn("Agent 37:", id, `relay/proxy outage (${codes}) across ${open.length} ${open.length === 1 ? "model" : "models"}`)
      }
      save("server", { ...cur, rented: { ...cur.rented, modelRetryAt: Object.keys(deadlines).length ? deadlines : undefined } })
      return
    }
    warned.delete("*")
    const said = Object.fromEntries(open.map(k => [k, results.get(k) === "ok" ? now : 0]))
    const changedSilent: string[] = []
    for (const k of open) {
      const code = results.get(k)!, local = `${cur.rented.project} ${k}`
      if (said[k]) {
        delete deadlines[k]
        cooldowns.del(k)
        failures.del(k)
        failures.del(local)
        busyRelay.del(local)
        warned.delete(k)
      } else {
        const limited = limitedByProvider(code)
        const until = (limited || code === "relay-full" ? finished : now) + backoffFor(code)
        deadlines[k] = until
        if (code === "relay-full") {
          const last = busyRelay.get(local)
          const blocked = !!last && last.until > finished && (last.blocked || last.instance !== instance)
          busyRelay.set(local, { instance, until: until + ASK_MS, blocked })
        } else if (limited) {
          if (until > (cooldowns.get(k)?.until ?? 0)) cooldowns.set(k, { until })
        } else {
          // A missing program or a broken line concerns this workspace.
          const mine = ["missing", "failed", "401", "403"].includes(code)
          failures.set(mine ? local : k, { until: until + ASK_MS, ...(mine && cur.rented.from && { from: cur.rented.from }) })
        }
        if (warned.get(k) !== code) {
          warned.set(k, code)
          changedSilent.push(k)
        }
      }
    }
    if (warned.size) lastWarn.set(instance, warned)
    else lastWarn.delete(instance)
    if (changedSilent.length) {
      const detail = changedSilent.map(k => `@silent ${k} ${results.get(k)}`).join(" / ").slice(0, 300)
      console.warn("Agent 37:", id, "gets no answer from", changedSilent.join(", "), detail)
    }
    save("server", { ...cur, rented: { ...cur.rented, answers: { ...cur.rented.answers, ...said },
      modelRetryAt: Object.keys(deadlines).length ? deadlines : undefined } })
  } finally { if (asking.get(id) === check) asking.delete(id) }
}
export function look(now: number, servers: readonly Server[] = all("server")) {
  for (const s of servers) if (s.rented?.state === "awake") void ask(s.id, now).catch(e => console.error("Agent 37: the models of", s.id, e instanceof Error ? e.message : e))
}
