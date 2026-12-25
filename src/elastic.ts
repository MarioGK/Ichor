/**
 * Rented machines at Agent 37. Own servers come first. Only work that found no room wakes a sleeping machine or makes
 * one, one step at a time and within the limits of money. An idle machine saves its work and sleeps, and it is deleted
 * much later, only when the work is saved. Every step is written down in the Server document, so a restart goes on.
 */
import * as a37 from "./agent37.ts"
import { origin } from "./auth.ts"
import { ready } from "./github.ts"
import * as relay from "./relay.ts"
import { reach } from "./rent-reach.ts"
import { hourly, type Size } from "./rent-sizes.ts"
import { allowed, running, wanting } from "./servers.ts"
import { all, get, remove, save, secret } from "./store.ts"
import { park, stop } from "./t3.ts"
import type { Project, Server, Settings } from "./types.ts"

export const defaults: Settings["rent"] = { on: false, most: 2, day_usd: 1, month_usd: 10, cpu: 4, memory_gb: 8, disk_gb: 20, idle_min: 10, delete_days: 3 }

/** Marks the machines of this Ichor at Agent 37. Two installations on one account need two names. Others are never touched. */
const NAME = process.env.ICHOR_RENT_NAME || "ichor-rent"
const TICK_MS = 2_000
/** Work waits so long for an own server before a machine is worth it. */
const PATIENCE_MS = 10_000
/** A new or woken machine needs this long until its load is known. */
const SETTLE_MS = 90_000
const RETRY_MS = 5 * 60_000
const PING_MS = 8 * 60_000
/** How long a machine can stay awake while Ichor is away: it sleeps by itself after this. */
const ALONE_MS = 15 * 60_000

type Machine = Server & { rented: NonNullable<Server["rented"]> }
const machines = () => all("server").filter((s): s is Machine => !!s.rented)
const awake = (s: Machine) => s.rented.state === "awake" || s.rented.state === "making"
/** Agents at work there. A quest that waits for the owner keeps no machine awake, its thread wakes it later. */
const busyRuns = (id: string) => running(id).filter(r => !all("quest").some(q => (q.state === "asking" || q.state === "push?" || q.state === "going") && q.leader?.thread === r.thread))
const settings = (): Settings => get("settings", "main") ?? { id: "main", rent: defaults }
const rent = () => ({ ...defaults, ...settings().rent })
const why = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300)

function change(id: string, c: Partial<Server>, r: Partial<Machine["rented"]> = {}) {
  const s = get("server", id)
  if (s?.rented) save("server", { ...s, ...c, rented: { ...s.rented, ...r } })
}

// --- Money ---

/** What a machine has. It is in its document, so that the count is right from the first moment after a restart. */
const size = (instance: string): Size => (instance && machines().find(s => s.rented.instance === instance)?.rented.size) || rent()
function price(instance: string, asleep: boolean) {
  return hourly(size(instance), asleep) / 3_600_000
}
/** What Agent 37 says it has. A type that Ichor does not know is kept as it is: it counts as the dearest. */
const real = (i: a37.Instance): Size | undefined => i.resources && { type: (i.type ?? "default") as Size["type"], cpu: i.resources.cpu, memory_gb: i.resources.memory, disk_gb: i.resources.disk }

const ledger = { at: 0, day: 0, month: 0 }
/** Ids that were Ichor's, to find their part in the bill of Agent 37. */
const mine = new Set<string>()
const date = (at: number) => new Date(at).toISOString().slice(0, 10)

/** Counts the minutes since the last look. After a time away a machine was awake only until it fell asleep by itself. */
function count(now = Date.now()) {
  if (!ledger.at) {
    const old = settings().rent_state
    Object.assign(ledger, { at: old?.at ?? now, day: old?.day_usd ?? 0, month: old?.month_usd ?? 0 })
  }
  if (date(now) !== date(ledger.at)) ledger.day = 0
  if (date(now).slice(0, 7) !== date(ledger.at).slice(0, 7)) ledger.month = 0
  // Only the part of the gap that falls into today counts for today.
  const gap = Math.max(0, now - ledger.at), today = Math.min(gap, now % 86_400_000)
  for (const s of machines()) {
    // One that is being made counts too: the answer can come late, and it costs from its own first minute.
    if (s.rented.instance) mine.add(s.rented.instance)
    const up = awake(s) ? Math.min(gap, ALONE_MS) : 0, x = s.rented.size ?? rent()
    const cost = (up * hourly(x) + (gap - up) * hourly(x, true)) / 3_600_000
    ledger.month += cost
    ledger.day += gap ? cost * today / gap : 0
  }
  ledger.at = now
}

export type Spent = { why: string; owner: boolean }

/** Checks whether adding `more` USD crosses the month limit (owner needed) or day limit (resets tomorrow). */
export function rentLimit(x: { day: number; month: number; more: number; day_usd: number; month_usd: number }): Spent | undefined {
  if (x.month + x.more >= x.month_usd) return { why: `The limit for this month (${x.month_usd} USD) is used up.`, owner: true }
  if (x.day + x.more >= x.day_usd) return { why: `The limit for one day (${x.day_usd} USD) is used up.`, owner: false }
}

/** Decides `rent_state.why` and `rent_state.owner` (true only for missing key, past due, low balance, or month limit). */
export function rentStatus(x: {
  hasKey: boolean
  rentOn: boolean
  halted?: boolean
  spent?: Spent
  barred?: Spent
  pastDue?: boolean
  missing?: string
  problem?: string
}): { why?: string; owner: boolean } {
  if (!x.hasKey) return { why: "The key of Agent 37 is missing (AGENT37_KEY), so no machine is rented.", owner: true }
  if (x.halted) return { why: "Everything is stopped until you say go.", owner: false }
  if (x.spent) return x.spent
  if (x.pastDue) return { why: "The account at Agent 37 is past due.", owner: true }
  if (x.rentOn && x.missing) return { why: x.missing, owner: true }
  if (x.rentOn && x.barred) return x.barred
  return { why: x.problem, owner: false }
}

/** Why the limits do not allow these machines to be awake for some minutes more. */
function over(instances: string[], minutes: number): Spent | undefined {
  const more = instances.reduce((sum, id) => sum + price(id, false) * minutes * 60_000, 0)
  return rentLimit({ day: ledger.day, month: ledger.month, more, day_usd: rent().day_usd, month_usd: rent().month_usd })
}

let wallet: a37.Billing | undefined
/** Why no machine may be woken or made: the limits, or the wallet. `instance` is "" for a new one. */
function checkBarred(instance: string, b: a37.Billing): Spent | undefined {
  const limit = over([...machines().filter(awake).map(s => s.rented.instance), instance], rent().idle_min + 5)
  if (limit) return limit
  if (b.past_due) return { why: "The account at Agent 37 is past due.", owner: true }
  if (b.balance_usd < price(instance, false) * 86_400_000) {
    return { why: `The balance at Agent 37 (${b.balance_usd.toFixed(2)} USD) does not cover one day of a machine.`, owner: true }
  }
  const memory = (id: string) => size(id).memory_gb
  const up = machines().filter(s => awake(s) && s.rented.instance !== instance).reduce((sum, s) => sum + memory(s.rented.instance), 0)
  if (b.memory_limit_gb && up + memory(instance) > b.memory_limit_gb) {
    return { why: `Agent 37 lets this account have ${b.memory_limit_gb} GB of memory awake at once. ${up ? `${up} GB are awake already, and one more machine needs ${memory(instance)} GB.` : `One machine of this size needs ${memory(instance)} GB.`}`, owner: !up }
  }
}

async function barred(instance: string): Promise<Spent | undefined> {
  wallet = await a37.billing()
  return checkBarred(instance, wallet)
}

/** What Agent 37 counted itself wins when it is more. Their numbers can be two hours late. */
async function compare() {
  const today = date(Date.now())
  for (const [from, key] of [[today, "day"], [`${today.slice(0, 7)}-01`, "month"]] as const) {
    const theirs = (await a37.usage(from, today)).instances?.filter(i => mine.has(i.id)).reduce((s, i) => s + i.total_micros / 1e6, 0) ?? 0
    ledger[key] = Math.max(ledger[key], theirs)
  }
}

const stripNums = (s?: string) => (s ?? "").replace(/\d+(?:[.,]\d+)?/g, "").replace(/\s+/g, " ").trim().toLowerCase()
const utcMonth = (at: number) => new Date(Number.isFinite(at) ? at : 0).toISOString().slice(0, 7)

/** When the current owner-blocking rent condition began; resets once cleared, reason changes, or a new month begins for a month limit. */
export function rentSince(
  prev: Settings["rent_state"],
  next: { at: number; why?: string; owner?: boolean },
): number | undefined {
  if (!next.owner) return undefined
  const prevWhy = stripNums(prev?.why)
  const nextWhy = stripNums(next.why)
  if (prev?.owner && prevWhy === nextWhy) {
    const started = prev.since ?? prev.at
    if (nextWhy.includes("month") && utcMonth(started) !== utcMonth(next.at)) return next.at
    return started
  }
  return next.at
}

let problem: string | undefined
let refused: { spent: Spent; instance: string } | undefined
/** Why the repositories cannot be reached. A dead key stops every workspace, so it is said at once and not only when work waits. */
function unreachable(waiting: Project[]): Spent | undefined {
  const dead = all("project").filter(p => !p.archived).map(reach).find(r => r?.dead)
  if (dead) return { why: dead.why!, owner: true }
  for (const p of waiting) {
    const r = reach(p)
    if (r && !r.ok) return { why: `${p.name}: ${r.why}`, owner: false }
  }
}
let halted: boolean | undefined
let written = ""
let writtenAt = 0
function tell(reason: string | undefined, owner = false) {
  const cur = settings()
  const at = ledger.at || Date.now()
  const since = rentSince(cur.rent_state, { at, why: reason, owner })
  const x = {
    at,
    balance_usd: wallet?.balance_usd,
    day_usd: +ledger.day.toFixed(6),
    month_usd: +ledger.month.toFixed(6),
    why: reason,
    halted,
    ...(owner && { owner: true }),
    ...(since !== undefined && { since }),
  }
  const print = JSON.stringify([x.balance_usd?.toFixed(2), x.day_usd.toFixed(3), x.month_usd.toFixed(3), x.why, x.halted, x.owner, x.since])
  // A write every two seconds would be noise, but the count must survive a restart.
  if (print === written && !(machines().length && Date.now() - writtenAt > 60_000)) return
  written = print
  writtenAt = Date.now()
  save("settings", { ...cur, rent_state: x })
}

// --- A new machine ---

/** What Ichor itself needs, to lend it to the machines through the relay. */
const NEEDS = { MODEL_URL: "the address of your model proxy", MODEL_KEY: "the key of your model proxy", GITHUB_TOKEN: "a token for GitHub" }
const missing = () => {
  const lacking = Object.entries(NEEDS).filter(([name]) => name === "GITHUB_TOKEN" ? !ready() : !secret(name)).map(([name, what]) => `${what} (${name})`)
  if (!origin) lacking.unshift("the address under which machines reach it (ICHOR_ORIGIN)")
  if (lacking.length) return `No machine can be made. Ichor still needs ${new Intl.ListFormat("en").format(lacking)}.`
}

/**
 * Makes a machine ready, and does it again after each wake: a fresh boot has lost the running programs. The base image
 * is Debian 12 with Node 24, git and curl; the user `node` has no root, so everything goes into the home folder.
 * No key of the owner comes here: models and GitHub are reached through the relay of Ichor, with the machine's token.
 */
const SETUP = `set -e
umask 077
export PATH="$HOME/.npm-global/bin:$PATH"
mkdir -p ~/.ichor ~/.codex ~/.config/opencode
{ echo 'export PATH="$HOME/.npm-global/bin:$PATH"'
  for k in ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ICHOR_MODEL_KEY; do printf 'export %s=%q\\n' "$k" "\${!k}"; done
} > ~/.ichor/env.new
changed=; cmp -s ~/.ichor/env.new ~/.ichor/env || changed=1
mv ~/.ichor/env.new ~/.ichor/env
grep -qs ichor/env ~/.profile || echo '. "$HOME/.ichor/env"' >> ~/.profile
git config --global --unset-all credential.helper || true
git config --global "credential.$ICHOR_ORIGIN.helper" store
git config --global --unset-all "url.$ICHOR_ORIGIN/relay/git/.insteadOf" || true
for u in https://github.com/ git@github.com: ssh://git@github.com/; do git config --global --add "url.$ICHOR_ORIGIN/relay/git/.insteadOf" "$u"; done
git config --global user.name >/dev/null || git config --global user.name Ichor
git config --global user.email >/dev/null || git config --global user.email ichor@localhost
printf '%s://ichor:%s@%s\\n' "\${ICHOR_ORIGIN%%://*}" "$ICHOR_MODEL_KEY" "\${ICHOR_ORIGIN#*://}" > ~/.git-credentials
code=$(curl -s -m 20 -o ~/.ichor/models.json -w '%{http_code}' -H "Authorization: Bearer $ICHOR_MODEL_KEY" "$ANTHROPIC_BASE_URL/v1/models") || true
[ "$code" = 200 ] || { echo "The machine cannot use the models through Ichor at $ICHOR_ORIGIN (HTTP $code)." >&2; exit 3; }
[ "$(command -v t3 claude codex opencode bun | wc -l)" = 5 ] ||
  npm install -g --no-fund --no-audit --allow-scripts=@anthropic-ai/claude-code,opencode-ai,bun "t3@$T3_VERSION" @anthropic-ai/claude-code @openai/codex opencode-ai bun >~/.ichor/npm.log 2>&1 ||
  { tail -3 ~/.ichor/npm.log >&2; exit 4; }
printf 'model_provider = "ichor"\\n[model_providers.ichor]\\nname = "Ichor"\\nbase_url = "%s/v1"\\nenv_key = "ICHOR_MODEL_KEY"\\nwire_api = "responses"\\n' "$ANTHROPIC_BASE_URL" > ~/.codex/config.toml
node -e '
const fs = require("fs"), home = process.env.HOME
let ids = []; try { ids = JSON.parse(fs.readFileSync(home + "/.ichor/models.json")).data.map(m => m.id) } catch {}
fs.writeFileSync(home + "/.config/opencode/opencode.json", JSON.stringify({ provider: { cliproxy: { npm: "@ai-sdk/openai", name: "CLI proxy",
  options: { baseURL: process.env.ANTHROPIC_BASE_URL + "/v1", apiKey: "{env:ICHOR_MODEL_KEY}" }, models: Object.fromEntries(ids.map(id => [id, {}])) } } }))'
up() { [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' http://127.0.0.1:3773/)" = 200 ]; }
[ -z "$changed" ] || pkill -f 't3 serve' && sleep 2 || true
up || { . ~/.ichor/env; cd ~; nohup setsid t3 serve --host 127.0.0.1 --port 3773 --no-browser >~/.ichor/t3.log 2>&1 </dev/null & }
for i in $(seq 90); do up && break; sleep 1; done
up || { echo "T3 Code did not start." >&2; exit 5; }
t3 thread list --project "$HOME" --json >/dev/null 2>&1 || t3 project add "$HOME" --title Home >/dev/null`

async function setup(instance: string) {
  const lacking = missing()
  if (lacking) throw new Error(lacking)
  const token = relay.issue(instance)
  const r = await a37.exec(instance, SETUP, { ICHOR_ORIGIN: origin, ANTHROPIC_BASE_URL: `${origin}/relay/model`, ANTHROPIC_AUTH_TOKEN: token, ICHOR_MODEL_KEY: token, T3_VERSION: process.env.RENT_T3_VERSION || "nightly" }, "", 600_000)
  if (!r.ok) throw new Error(`The machine could not be set up: ${r.err}`)
}

async function started(instance: string) {
  for (const end = Date.now() + 180_000; Date.now() < end; await Bun.sleep(2_000)) {
    const found = (await a37.list()).find(i => i.id === instance)
    if (found?.status === "running") return
    if (!found || found.status === "failed") break
  }
  throw new Error("The machine did not start.")
}

// --- Steps ---

async function make(p: Project) {
  const lacking = missing()
  if (lacking) throw new Error(lacking)
  const no = await barred("")
  if (no) { refused = { spent: no, instance: "" }; problem = undefined; failed = Date.now(); return }
  refused = undefined
  const { cpu, memory_gb, disk_gb, type = "default" } = rent()
  const id = `a37-${crypto.randomUUID().slice(0, 6)}`
  save("server", { id, ssh: null, on: false, rented: { instance: "", state: "making", made: Date.now(), project: p.id, size: { type, cpu, memory_gb, disk_gb } } })
  let instance = ""
  try {
    const made = await a37.create({ template: "agent37-base", name: `${NAME}-${id}`, metadata: { ichor: NAME, server: id, project: p.id }, type, resources: { cpu, memory: memory_gb, disk: disk_gb }, auto_sleep: true, idle_timeout_seconds: ALONE_MS / 1000 }, `${NAME}-${id}`)
    instance = made.id
    mine.add(instance)
    change(id, {}, { instance, size: real(made) ?? { type, cpu, memory_gb, disk_gb } })
    await started(instance)
    if (!halted) await setup(instance)
    if (halted) return
    change(id, { on: true }, { state: "awake", made: Date.now() })
    grown = Date.now()
    problem = undefined
  } catch (e) {
    // Nothing ran on it yet, so nothing is lost. A lost answer to the create is found again by comparing with the list.
    if (instance) { relay.revoke(instance); await a37.remove(instance); remove("server", id) }
    else if (e instanceof a37.Refused) remove("server", id)
    throw e
  }
}

async function wake(s: Machine) {
  const id = s.rented.instance
  const lacking = missing()
  if (lacking) throw new Error(lacking)
  const no = await barred(id)
  if (no) { refused = { spent: no, instance: id }; problem = undefined; failed = Date.now(); return }
  refused = undefined
  a37.wanted.delete(id)
  // What it had before the sleep is over. The setup gives it a new token.
  relay.revoke(id)
  change(s.id, { on: false }, { state: "making", idle_since: undefined })
  try {
    await a37.start(id)
    await started(id)
    if (!halted) await setup(id)
    if (halted) return
    change(s.id, { on: true }, { state: "awake", why: undefined })
    grown = Date.now()
    problem = undefined
  } catch (e) {
    await rest(s.id, "force").catch(x => console.error("Agent 37:", why(x)))
    throw e
  }
}

/** Saves the work and puts the machine to sleep. Unforced, it stays awake when work arrived meanwhile. */
async function rest(id: string, how: "idle" | "force", patience = 120_000) {
  const s = get("server", id) as Machine | undefined
  if (!s?.rented?.instance) return
  change(id, { on: false })
  // A machine that was never ready has nothing new to save, and keeps what was known before.
  let unsaved = s.rented.why
  if (s.rented.state === "awake") {
    // Saving the work is Ichor's own step, also when the machine's token is refused already.
    const pass = { origin, token: relay.issue(s.rented.instance, "park", patience + 60_000) }
    const r = await Promise.race([park(s, pass).catch(e => ({ ok: false, why: why(e) })), Bun.sleep(patience).then(() => ({ ok: false, why: "Saving the work took too long." }))])
    relay.revoke(s.rented.instance, "park")
    unsaved = r.ok ? undefined : `It is kept: ${r.why ?? "its work could not be saved."}`
    if (how === "idle" && busyRuns(id).length) return change(id, { on: true }, { idle_since: undefined })
  }
  // Said before the call, so that nothing wakes it with a command meanwhile.
  change(id, { load: undefined }, { state: "asleep", idle_since: Date.now(), why: unsaved })
  a37.wanted.delete(s.rented.instance)
  try { await a37.sleep(s.rented.instance) } catch (e) {
    change(id, {}, { state: "awake", why: why(e) })
    throw e
  }
  relay.revoke(s.rented.instance)
}

async function leave(s: Machine) {
  change(s.id, { on: false }, { state: "leaving" })
  relay.revoke(s.rented.instance)
  await a37.remove(s.rented.instance)
  remove("server", s.id)
}

/** Puts the documents and the list of Agent 37 side by side. Only runs while no step does. */
async function reconcile() {
  const list = await a37.list()
  for (const s of machines()) {
    const found = list.find(i => s.rented.instance ? i.id === s.rented.instance : i.metadata?.ichor === NAME && i.metadata.server === s.id)
    if (!found) { remove("server", s.id); continue }
    mine.add(found.id)
    const now = real(found)
    if (!s.rented.instance || (now && JSON.stringify(now) !== JSON.stringify(s.rented.size))) change(s.id, {}, { instance: found.id, size: now ?? s.rented.size })
    // A step was cut off. It goes to sleep like an idle one.
    if (s.rented.state === "making") change(s.id, { on: false }, { state: "awake", idle_since: 0 })
    else if (s.rented.state === "leaving") await leave(s)
    else if (s.rented.state === "awake" && (found.status === "sleeping" || found.status === "stopped")) change(s.id, { on: false }, { state: "asleep", idle_since: Date.now(), why: "It is kept: it fell asleep before its work was saved." })
    else if (s.rented.state === "asleep" && found.status === "running") await a37.sleep(found.id)
  }
  for (const i of list) {
    if (i.metadata?.ichor !== NAME || machines().some(s => s.rented.instance === i.id)) continue
    const id = i.metadata.server && !get("server", i.metadata.server) ? i.metadata.server : `a37-${i.id.slice(0, 6)}`
    const asleep = i.status !== "running"
    mine.add(i.id)
    save("server", { id, ssh: null, on: false, rented: { instance: i.id, state: asleep ? "asleep" : "awake", made: Date.now(), idle_since: asleep ? Date.now() : 0, project: i.metadata.project, size: real(i), why: asleep ? "It is kept: found again, and its work may not be saved." : undefined } })
  }
}

// --- The loop ---

let busy: Promise<void> | undefined
let failed = 0
function fail(e: unknown) {
  problem = why(e)
  failed = Date.now()
  console.error("Agent 37:", problem)
}
function step(f: () => Promise<void>) {
  busy = f().catch(fail).finally(() => { busy = undefined })
}

let asked = ""
let waitsSince = 0
let grown = 0
let looked = 0
let compared = 0

function waitingProjects(now = Date.now()): Project[] {
  const w = wanting()
  return now - w.at < 15_000 ? w.projects.flatMap(id => get("project", id) ?? []) : []
}

function tick(opts: { patienceMs?: number; retryMs?: number; lookMs?: number; settleMs?: number } = {}) {
  const patienceMs = opts.patienceMs ?? PATIENCE_MS
  const retryMs = opts.retryMs ?? RETRY_MS
  const lookMs = opts.lookMs ?? 60_000
  const now = Date.now()
  count(now)
  // The owner changed a setting: what was refused a moment ago may be allowed now.
  const limits = JSON.stringify(rent())
  if (limits !== asked) { asked = limits; failed = 0; problem = undefined; refused = undefined }
  const list = machines()
  // The tokens of the machines that are awake go on, and what has lost its right is cut off.
  for (const s of list.filter(awake)) relay.keep(s.rented.instance)
  relay.sweep()

  for (const s of list.filter(s => s.rented.state === "awake" && busyRuns(s.id).length)) {
    if (s.rented.idle_since !== undefined) change(s.id, {}, { idle_since: undefined })
    if (now - (s.rented.pinged ?? 0) > PING_MS) {
      change(s.id, {}, { pinged: now })
      void a37.exec(s.rented.instance, "true")
    }
  }

  // Money comes first: at the limit everything sleeps. Running programs sleep with it and go on after the wake.
  const spent: Spent | undefined = over(list.filter(awake).map(s => s.rented.instance), 2)
    ?? (wallet?.past_due ? { why: "The account at Agent 37 is past due.", owner: true } : undefined)
  const projects = waitingProjects(now)
  const fits = (s: Server) => projects.some(p => allowed(p, s))
  // A workspace whose repository the key cannot write to would get a machine that can do nothing for it.
  const grows = projects.filter(p => allowed(p, { id: "a37-new", ssh: null, on: true, rented: { instance: "", state: "making", made: now, project: p.id } }) && reach(p)?.ok)
  const room = grows.length > 0 || list.some(fits)
  waitsSince = room ? waitsSince || now : 0

  if (problem && now - failed > retryMs) problem = undefined
  if (busy) return spent
  // What failed is tried again later, but the limits and the switch do not wait that long.
  const ready = now - failed > (spent || halted ? 30_000 : retryMs)
  if (now - looked > lookMs) {
    looked = now
    step(async () => {
      await reconcile()
      wallet = await a37.billing()
      if (now - compared > 5 * 60_000) { compared = now; await compare() }
      if (refused) {
        const still = checkBarred(refused.instance, wallet)
        if (still) refused = { spent: still, instance: refused.instance }
        else { refused = undefined; failed = 0 }
      }
    })
    return spent
  }

  for (const s of list.filter(s => s.rented.state === "awake")) {
    const idle = !busyRuns(s.id).length
    if (idle && s.rented.idle_since === undefined) change(s.id, {}, { idle_since: now })
    const since = s.rented.idle_since
    // One that was switched off takes nothing new and sleeps as soon as it is done.
    if (spent || halted || (idle && since !== undefined && (!s.on || now - since > rent().idle_min * 60_000))) {
      // What failed before is no reason to let an idle machine cost money for minutes.
      if (now - failed > Math.min(retryMs, 30_000)) step(() => rest(s.id, spent || halted ? "force" : "idle"))
      return spent
    }
  }
  const old = list.find(s => s.rented.state === "leaving" || (s.rented.state === "asleep" && !s.rented.why && !busyRuns(s.id).length && now - (s.rented.idle_since ?? now) > rent().delete_days * 86_400_000))
  if (old && ready) { step(() => leave(old)); return spent }

  if (!rent().on || halted || spent || !ready) return spent
  // A thread on a sleeping machine wants to go on.
  const asleep = list.filter(s => s.rented.state === "asleep")
  const called = asleep.find(s => a37.wanted.has(s.rented.instance) || busyRuns(s.id).length)
  if (called) { step(() => wake(called)); return spent }

  if (!waitsSince || now - waitsSince < patienceMs || now - grown < (opts.settleMs ?? SETTLE_MS)) return spent
  const sleeper = asleep.find(fits)
  if (sleeper) step(() => wake(sleeper))
  else if (list.length < rent().most && grows[0]) { const p = grows[0]; step(() => make(p)) }
  return spent
}

/** Runs the rented-machine loop until aborted (default timings are used by `elastic()`). */
export async function runElastic(opts: { tickMs?: number; patienceMs?: number; retryMs?: number; lookMs?: number; settleMs?: number; signal?: AbortSignal } = {}): Promise<void> {
  const tickMs = opts.tickMs ?? TICK_MS
  halted = settings().rent_state?.halted
  while (!opts.signal?.aborted) {
    try {
      const hasKey = !!a37.key()
      const spent = hasKey ? tick(opts) : undefined
      const prevRent = settings().rent_state
      const pastDue = wallet ? wallet.past_due : Boolean(prevRent?.owner && prevRent.why?.toLowerCase().includes("past due"))
      const st = rentStatus({
        hasKey,
        rentOn: rent().on,
        halted,
        spent,
        barred: refused?.spent ?? (hasKey && rent().on ? unreachable(waitingProjects()) : undefined),
        pastDue,
        missing: rent().on ? missing() : undefined,
        problem,
      })
      tell(st.why, st.owner)
    } catch (e) { console.error("Agent 37:", why(e)) }
    if (opts.signal?.aborted) break
    await Bun.sleep(tickMs)
  }
}

export async function elastic(): Promise<never> {
  await runElastic()
  throw new Error("The rented-machine loop ended.")
}

/** The emergency switch: ends the turns on rented machines, saves their work and puts all of them to sleep. */
export async function stopAll() {
  halted = true
  count()
  tell("Everything is stopped until you say go.")
  relay.revokeAll()
  if (!a37.key()) return
  // A step that runs sees the switch and ends early. Then this is the step, so that the loop does not put a
  // machine to sleep while its turns are still being stopped.
  await Promise.race([busy, Bun.sleep(30_000)])
  const sleeping: Promise<void> = Promise.all(machines().filter(s => s.rented.state !== "leaving" && s.rented.instance).map(async s => {
    try {
      if (s.rented.state === "awake") await Promise.race([Promise.all(running(s.id).map(r => stop(r).catch(e => console.error("A run could not be stopped:", why(e))))), Bun.sleep(20_000)])
      if (s.rented.state !== "asleep") await rest(s.id, "force", 30_000)
    } catch (e) { fail(e) }
  })).then(() => {}).finally(() => { if (busy === sleeping) busy = undefined; looked = 0 })
  busy = sleeping
  await sleeping
}

export function go() {
  halted = false
  failed = 0
  problem = undefined
  refused = undefined
  count()
  tell(undefined)
}
