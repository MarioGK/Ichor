/**
 * Rented machines at Agent 37. Adaptive scheduling can warm a sleeping machine for upcoming tests. Only queued work
 * makes a new one, within the limits of money. An idle machine saves its work and sleeps, and it is deleted much later, only when the
 * work is saved. Every step is written down in the Server document, so a restart goes on.
 *
 * Each workspace has a lane of its own: its steps, its count of money, its limits and its trouble hold up nobody else.
 * What belongs to an account at Agent 37, the wallet and the list of machines, is looked at for each key. A machine is
 * only ever touched with the key it was made with.
 */
import { readFileSync } from "node:fs"
import { refreshRental } from "./catalog.ts"
import { consoleBusy } from "./rent-console.ts"
import { upcoming, releaseCandidate } from "./rent-demand.ts"
import * as a37 from "./agent37.ts"
import * as agents from "./agents.ts"
import { origin } from "./auth.ts"
import { inspectT3, parkedWork } from "./parked-rental.ts"
import { ready } from "./github.ts"
import * as home from "./home.ts"
import * as relay from "./relay.ts"
import { keep, keyIds, keyNow, keyOf, older, shared, sweep as sweepKeys, tellKey } from "./rent-keys.ts"
import { limitOf, rentOf, settings, together, tooEarly, type Spent } from "./rent-money.ts"
import * as answers from "./rent-answers.ts"
import * as net from "./rent-net.ts"
import { imageOf, imageTick, npmTools, PLAIN, readTools, template, testScript } from "./rent-image.ts"
import { reach } from "./rent-reach.ts"
import { hourly, MORE, type Size } from "./rent-sizes.ts"
import type { RentLimit } from "./rent-words.ts"
import { outstandingWorkerDemand, running, takes, wanting } from "./servers.ts"
import * as use from "./rent-use.ts"
import { shopServers, shopBusy, shopJobs, shopOpen, shopWaiting } from "./shop.ts"
import * as skills from "./skills.ts"
import { all, confirmRepairWrites, get, remove, save, secret } from "./store.ts"
import { park, stop } from "./t3.ts"
import { beforeRepairSleep, blockRepairBackup, recordRepairRemoval, recordRepairSleep, rentalIdentity, repairCandidates } from "./failed-repair-backup.ts"
import { backupBeforeSleep, protectedDisk, recordCopies, type Backup } from "./worker-backup.ts"
import type { Project, Server, Settings } from "./types.ts"

export { defaults } from "./rent-money.ts"

/** Marks the machines of this Ichor at Agent 37. Two installations on one account need two names. Others are never touched. */
const NAME = process.env.ICHOR_RENT_NAME || "ichor-rent"
const TICK_MS = 2_000
/** A new or woken machine needs this long until its load is known. */
const SETTLE_MS = 90_000
/** When three or more tests still wait, the next one comes sooner: a release of Ichor lets all of them begin again at once. */
const QUICK_MS = 20_000
const RETRY_MS = 5 * 60_000
/** Waking a machine is quick, so nobody waits longer than this for an own server when one sleeps. */
const WAKE_MS = 20_000
const PING_MS = 8 * 60_000
/** Below this part of its cores a machine is not worth its money. */
const LITTLE = 0.1
/** So full the others may become when one machine is given up. Above it the next test would order one again. */
const FITS = 0.75
const AGENT_WAIT_MS = 30_000
/** How long a machine can stay awake while Ichor is away: it sleeps by itself after this. */
const ALONE_MS = 15 * 60_000
/** An order whose answer was lost can still make a machine for a while. Until then it counts as one. */
const LATE_MS = 10 * 60_000

type Machine = Server & { rented: NonNullable<Server["rented"]> }
const machines = () => all("server").filter((s): s is Machine => !!s.rented)
const awake = (s: Machine) => s.rented.state === "awake" || s.rented.state === "making"
/** Agents at work there. A quest that waits for the owner keeps no machine awake, its thread wakes it later. */
const busyRuns = (id: string) => running(id).filter(r => !all("quest").some(q => (q.state === "asking" || q.state === "push?" || q.state === "going") && q.leader?.thread === r.thread))
/** Open agent questions or unsent answers on this server keep an asleep rented machine from being deleted. */
const hasOpenQuestions = (id: string) => all("quest").some(q =>
  q.state !== "delivered" && q.state !== "stopped"
  && (q.questions ?? []).some(x => (x.state === "open" || (x.state === "answered" && !x.sent)) && x.server === id),
)
const why = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300)
/** Whether somebody needs it awake: an agent, a test, or the preparing of its tools. */
const inUse = (id: string) => consoleBusy(id) || busyRuns(id).length > 0 || shopBusy(id) || fitting.has(id)
/** It was made with a key that its workspace no longer uses: it finishes what it has, and is then ended. */
const outdated = (s: Machine) => s.rented.key !== keyNow(s.rented.project).id

function change(id: string, c: Partial<Server>, r: Partial<Machine["rented"]> = {}) {
  const s = get("server", id)
  if (s?.rented) save("server", { ...s, ...c, rented: { ...s.rented, ...r } })
}

// --- Lanes ---

type Lane = {
  /** The id of the workspace, or "" for machines from before each had one. */
  id: string
  busy?: Promise<void>
  /** Counts the steps, to see whether one happened while a list was on its way. */
  steps: number
  failed: number; problem?: string
  refused?: { spent: Spent; instance: string }
  forecastAt?: number; warmed?: number
  shopSince?: number; waitsSince: number; grown: number; asked: string
  spent?: Spent; limit?: RentLimit
}
const lanes = new Map<string, Lane>()
function lane(id = ""): Lane {
  let l = lanes.get(id)
  if (!l) lanes.set(id, l = { id, steps: 0, failed: 0, waitsSince: 0, grown: 0, asked: "" })
  return l
}
const inLane = (id: string) => machines().filter(s => (s.rented.project ?? "") === id)
const laneIds = () => [...new Set([...machines().map(s => s.rented.project ?? ""), ...all("project").filter(p => !p.archived).map(p => p.id)])]

// --- Money ---

/** What a machine has. It is in its document, so that the count is right from the first moment after a restart. */
const size = (s: Machine): Size => s.rented.size ?? rentOf(s.rented.project)
const wish = (project: string | undefined): Size => { const { type = "default", cpu, memory_gb, disk_gb } = rentOf(project); return { type, cpu, memory_gb, disk_gb } }
/** What the next machine of a workspace has. Beside one that is awake it is a small one, unless a smaller one was chosen anyway. */
const nextSize = (project: string | undefined, k: a37.KeyId): Size => { const w = wish(project); return w.memory_gb > MORE.memory_gb && machines().some(s => awake(s) && s.rented.key === k) ? MORE : w }
/** What Agent 37 says it has. A type that Ichor does not know is kept as it is: it counts as the dearest. */
const real = (i: a37.Instance): Size | undefined => i.resources && { type: (i.type ?? "default") as Size["type"], cpu: i.resources.cpu, memory_gb: i.resources.memory, disk_gb: i.resources.disk }

/** It was made before the newest image, so it lacks tools or has older ones. */
const oldImage = (s: Machine) => template(s.rented.key) !== PLAIN && s.rented.from !== template(s.rented.key)
/** The owner chose another size since it was made, or there is a newer image with all tools. It is used up to its next sleep, and then a new one takes its place. */
const differentSize = (s: Machine, disk = false) => {
  const a = size(s), b = s.rented.more ? MORE : wish(s.rented.project)
  return (a.type ?? "default") !== b.type || a.cpu !== b.cpu || a.memory_gb !== b.memory_gb || (disk && a.disk_gb !== b.disk_gb)
}
const otherSize = (s: Machine) => oldImage(s) || differentSize(s)

type Count = { day: number; month: number }
const ledger = { at: 0, of: new Map<string, Count>() }
const counted = (id: string) => { let c = ledger.of.get(id); if (!c) ledger.of.set(id, c = { day: 0, month: 0 }); return c }
const sum = () => [...ledger.of.values()].reduce((a, c) => ({ day: a.day + c.day, month: a.month + c.month }), { day: 0, month: 0 })
/** Ids that were Ichor's and the lane that paid for them, to find their part in the bill of Agent 37. */
const mine = new Map<string, string>()
const date = (at: number) => new Date(at).toISOString().slice(0, 10)

function remember() {
  const { rent_state: old, rents = {} } = settings()
  ledger.at = old?.at ?? Date.now()
  for (const [id, r] of Object.entries(rents)) if (r.state) ledger.of.set(id, { day: r.state.day_usd, month: r.state.month_usd })
  // What was counted before each workspace had its own count belongs to none.
  const before = old?.before ?? (Object.values(rents).some(r => r.state) ? undefined : old)
  if (before) ledger.of.set("", { day: before.day_usd, month: before.month_usd })
}
/** Counts the minutes since the last look. After a time away a machine was awake only until it fell asleep by itself. */
function count(now = Date.now()) {
  if (!ledger.at) remember()
  if (date(now) !== date(ledger.at)) for (const c of ledger.of.values()) c.day = 0
  if (date(now).slice(0, 7) !== date(ledger.at).slice(0, 7)) for (const c of ledger.of.values()) c.month = 0
  // Only the part of the gap that falls into today counts for today.
  const gap = Math.max(0, now - ledger.at), today = Math.min(gap, now % 86_400_000)
  for (const s of machines()) {
    const c = counted(s.rented.project ?? "")
    // One that is being made counts too: the answer can come late, and it costs from its own first minute.
    if (s.rented.instance) mine.set(s.rented.instance, s.rented.project ?? "")
    const up = awake(s) ? Math.min(gap, ALONE_MS) : 0
    const cost = (up * hourly(size(s)) + (gap - up) * hourly(size(s), true)) / 3_600_000
    c.month += cost
    c.day += gap ? cost * today / gap : 0
  }
  ledger.at = now
}

/** Decides `rent_state.why` and `rent_state.owner`: what concerns every workspace. */
export function rentStatus(x: {
  /** Whether there is a key for everybody who needs the shared one. */
  hasKey: boolean
  rentOn: boolean
  halted?: boolean
  spent?: Pick<Spent, "why" | "owner">
  barred?: Pick<Spent, "why" | "owner">
  pastDue?: boolean
  missing?: string
  problem?: string
}): { why?: string; owner: boolean } {
  if (!x.hasKey) return { why: "The key of Agent 37 is missing (AGENT37_KEY), so no machine is rented.", owner: true }
  if (x.halted) return { why: "Everything is stopped until you say go.", owner: false }
  if (x.spent) return { why: x.spent.why, owner: x.spent.owner }
  if (x.pastDue) return { why: "The account at Agent 37 is past due.", owner: true }
  if (x.rentOn && x.missing) return { why: x.missing, owner: true }
  if (x.rentOn && x.barred) return { why: x.barred.why, owner: x.barred.owner }
  return { why: x.problem, owner: false }
}

const costs = (sizes: Size[], minutes: number) => sizes.reduce((n, s) => n + hourly(s) * minutes / 60, 0)
/** Why the limits of a workspace, or of all together, do not allow this for some minutes more. */
function over(id: string, more: Size[], minutes: number): Spent | undefined {
  const { day_usd, month_usd } = rentOf(id)
  return limitOf({ ...counted(id), more: costs([...inLane(id).filter(awake).map(size), ...more], minutes), day_usd, month_usd })
    ?? limitOf({ ...sum(), more: costs([...machines().filter(awake).map(size), ...more], minutes), ...together() }, true)
}

/** Each account at Agent 37 as its key shows it. */
type Account = { wallet?: a37.Billing; looked: number; compared: number; looking: boolean; /** Agent 37 does not know the key. */ bad?: boolean; problem?: string }
const accounts = new Map<a37.KeyId, Account>()
const account = (k: a37.KeyId) => { let a = accounts.get(k); if (!a) accounts.set(k, a = { looked: 0, compared: 0, looking: false }); return a }
const refuses = (e: unknown) => e instanceof a37.Refused && (e.status === 401 || e.status === 403)
const REFUSED = "Agent 37 does not know the key of this workspace any more. Enter a new one, or go back to the shared key."
const PAST_DUE = "The account at Agent 37 is past due."

/** Why no machine may be woken or made: the limits, or the account. `s` is the one to wake, nothing for a new one. */
function checkBarred(id: string, k: a37.KeyId, s: Machine | undefined, b: a37.Billing): Spent | undefined {
  const next = s ? size(s) : nextSize(id, k), all_ = k === undefined ? { shared: true } : {}
  const limit = over(id, [next], rentOf(id).idle_min + 5)
  if (limit) return limit
  if (b.past_due) return { why: PAST_DUE, owner: true, ...all_ }
  if (b.balance_usd < hourly(next) * 24) return { why: `The balance at Agent 37 (${b.balance_usd.toFixed(2)} USD) does not cover one day of a machine.`, owner: true, ...all_ }
  // The first machine is held back only by the limits, each further one also by the time of the day.
  const others = machines().filter(o => awake(o) && o.id !== s?.id)
  if (others.length) {
    const early = tooEarly({ ...sum(), more: hourly(next) + costs(others.map(size), 60), ...together() })
    if (early) return { ...early, ...all_ }
  }
  const up = machines().filter(o => awake(o) && o.rented.key === k && o.id !== s?.id).reduce((n, o) => n + size(o).memory_gb, 0)
  if (b.memory_limit_gb && up + next.memory_gb > b.memory_limit_gb) {
    return { why: `Agent 37 lets this account have ${b.memory_limit_gb} GB of memory awake at once. ${up ? `${up} GB are awake already, and one more machine needs ${next.memory_gb} GB.` : `One machine of this size needs ${next.memory_gb} GB.`}`, owner: !up, limit: "memory", ...all_ }
  }
}

/** What Agent 37 counted itself wins when it is more. Their numbers can be two hours late. */
async function compare(k: a37.KeyId) {
  const today = date(Date.now())
  for (const [from, part] of [[today, "day"], [`${today.slice(0, 7)}-01`, "month"]] as const) {
    const theirs = new Map<string, number>()
    for (const i of (await a37.usage(k, from, today)).instances ?? []) {
      const id = mine.get(i.id)
      if (id !== undefined) theirs.set(id, (theirs.get(id) ?? 0) + i.total_micros / 1e6)
    }
    for (const [id, usd] of theirs) { const c = counted(id); c[part] = Math.max(c[part], usd) }
  }
}

const stripNums = (s?: string) => (s ?? "").replace(/\d+(?:[.,]\d+)?/g, "").replace(/\s+/g, " ").trim().toLowerCase()
const utcMonth = (at: number) => new Date(Number.isFinite(at) ? at : 0).toISOString().slice(0, 7)

/** When the current owner-blocking rent condition began; resets once cleared, reason changes, or a new month begins for a month limit. */
export function rentSince(
  prev: { at: number; why?: string; owner?: boolean; since?: number } | undefined,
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
const usd6 = (n: number) => +n.toFixed(6)
/** Writes down what was spent and why nothing goes on, for all and for each workspace. */
function tell(reason: string | undefined, owner = false) {
  const cur = settings(), at = ledger.at || Date.now(), total = sum()
  const since = rentSince(cur.rent_state, { at, why: reason, owner })
  const before = ledger.of.get("")
  const x: Settings["rent_state"] = {
    at,
    balance_usd: account(undefined).wallet?.balance_usd,
    day_usd: usd6(total.day),
    month_usd: usd6(total.month),
    why: reason,
    halted,
    ...(owner && { owner: true }),
    ...(since !== undefined && { since }),
    ...(account(undefined).wallet?.memory_limit_gb && { memory_gb: account(undefined).wallet!.memory_limit_gb }),
    ...(before && (before.day || before.month) ? { before: { day_usd: usd6(before.day), month_usd: usd6(before.month) } } : {}),
  }
  const rents = { ...cur.rents }
  for (const id of new Set([...ledger.of.keys(), ...lanes.keys()])) {
    if (!id) continue
    const c = counted(id), l = lanes.get(id), s = laneStatus(id), old = rents[id]?.state, k = keyNow(id)
    if (!old && !c.month && !s.why) continue
    const from = rentSince(old, { at, why: s.why, owner: s.owner })
    const { state: _, ...rest } = rents[id] ?? {}
    rents[id] = { ...rest, state: {
      at, day_usd: usd6(c.day), month_usd: usd6(c.month),
      ...(k.id && account(k.id).wallet && { balance_usd: account(k.id).wallet!.balance_usd }),
      ...(s.why && { why: s.why }), ...(s.owner && { owner: true }), ...(from !== undefined && { since: from }), ...(l?.limit && { limit: l.limit }),
    } }
  }
  const print = JSON.stringify([x.balance_usd?.toFixed(2), x.day_usd.toFixed(3), x.month_usd.toFixed(3), x.why, x.halted, x.owner, x.since, ...Object.entries(rents).map(([id, r]) => [id, r.state && { ...r.state, at: 0, day_usd: r.state.day_usd.toFixed(3), month_usd: r.state.month_usd.toFixed(3), balance_usd: r.state.balance_usd?.toFixed(2) }])])
  // A write every two seconds would be noise, but the count must survive a restart.
  if (print === written && !(machines().length && Date.now() - writtenAt > 60_000)) return
  written = print
  writtenAt = Date.now()
  save("settings", { ...cur, rent_state: x, ...(Object.keys(rents).length && { rents }) })
}
/** What concerns only this workspace. What concerns all is said once, in `rent_state`. */
function laneStatus(id: string): { why?: string; owner: boolean } {
  const l = lanes.get(id), k = keyNow(id), r = rentOf(id)
  if (!l || halted || !r.on) return { owner: false }
  if (k.own && account(k.id).bad) return { why: REFUSED, owner: true }
  const s = l.spent ?? l.refused?.spent
  if (s && !s.shared) return { why: s.why, owner: s.owner }
  // While another machine of this workspace works, one that failed holds up nobody.
  const works = inLane(id).some(s => s.on && s.rented.state === "awake")
  return { why: (works ? undefined : l.problem) ?? (k.own ? account(k.id).problem : undefined), owner: false }
}

// --- A new machine ---

/** What Ichor itself needs, to lend it to the machines through the relay. */
const NEEDS = { MODEL_URL: "the address of your model proxy", MODEL_KEY: "the key of your model proxy" }
const missing = () => {
  const lacking = Object.entries(NEEDS).filter(([name]) => !secret(name)).map(([name, what]) => `${what} (${name})`)
  if (!ready()) lacking.push("its app at GitHub (Settings, GitHub)")
  if (!origin) lacking.unshift("the address under which machines reach it (ICHOR_ORIGIN)")
  if (lacking.length) return `No machine can be made. Ichor still needs ${new Intl.ListFormat("en").format(lacking)}.`
}

const BUN_VERSION = (() => {
  try {
    const m = readFileSync(new URL("../deploy/Containerfile", import.meta.url), "utf8").match(/oven\/bun:([0-9]+\.[0-9]+\.[0-9]+)/)
    if (m) return m[1]!
  } catch {}
  return "1.5.0"
})()

/**
 * Makes a machine ready, and does it again after each wake: a fresh boot has lost the running programs. The base image
 * is Debian 12 with Node 24, git and curl; the user `node` has no root, so everything goes into the home folder.
 * No key of the owner comes here: models and GitHub are reached through the relay of Ichor, with the machine's token.
 */
export const SETUP = `set -e
umask 077
export PATH="$HOME/.ichor/bin:$HOME/.npm-global/bin:$PATH"
mkdir -p ~/.ichor ~/.codex ~/.config/opencode
# One at a time: after a new version of Ichor the setup of the old one may still run here.
exec 9>~/.ichor/setup.lock; flock -w 240 9 || { echo "Another setup still runs on the machine." >&2; exit 6; }
{ echo 'export PATH="$HOME/.ichor/bin:$HOME/.npm-global/bin:$PATH"'
  for k in ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ICHOR_MODEL_KEY; do printf 'export %s=%q\\n' "$k" "\${!k}"; done
  # Some .NET projects look for their tool only in the home folder, and each test has a new one.
  [ ! -d /opt/aspire/bundle ] || echo 'export AspireCliBundlePath=/opt/aspire/bundle'
} > ~/.ichor/env.new
changed=; cmp -s ~/.ichor/env.new ~/.ichor/env || changed=1
mv ~/.ichor/env.new ~/.ichor/env
grep -qs ichor/env ~/.profile || echo '. "$HOME/.ichor/env"' >> ~/.profile
git config --global --unset-all credential.helper || true
# With the whole path: each test has a home of its own and has to find it too.
git config --global "credential.$ICHOR_ORIGIN.helper" "store --file=$HOME/.git-credentials"
git config --global --unset-all "url.$ICHOR_ORIGIN/relay/git/.insteadOf" || true
for u in https://github.com/ git@github.com: ssh://git@github.com/; do git config --global --add "url.$ICHOR_ORIGIN/relay/git/.insteadOf" "$u"; done
git config --global user.name >/dev/null || git config --global user.name Ichor
git config --global user.email >/dev/null || git config --global user.email ichor@localhost
printf '%s://ichor:%s@%s\\n' "\${ICHOR_ORIGIN%%://*}" "$ICHOR_MODEL_KEY" "\${ICHOR_ORIGIN#*://}" > ~/.git-credentials
code=$(curl -s --retry 2 --retry-delay 1 --retry-max-time 40 -m 20 -o ~/.ichor/models.json -w '%{http_code}' -H "Authorization: Bearer $ICHOR_MODEL_KEY" "$ANTHROPIC_BASE_URL/v1/models") || true
[ "$code" = 200 ] || { echo "The machine cannot use the models through Ichor at $ICHOR_ORIGIN (HTTP $code)." >&2; exit 3; }
# The image has everything already. Without it the programs are fetched here. One that was cut off half-way, such as by a new version of
# Ichor, leaves half a folder on which every later try fails, so each try begins with an empty one.
have() { [ ! -e ~/.ichor/installing ] && [ "$(command -v t3 claude codex opencode bun | wc -l)" = 5 ]; }
if ! have; then
  g=$(npm prefix -g)
  for n in 1 2 3; do
    : > ~/.ichor/installing
    case "$g" in "$HOME"/?*) rm -rf "$g/lib/node_modules"; mkdir -p "$g/lib";; esac
    [ $n = 1 ] || rm -rf ~/.npm/_cacache
    if npm install -g --no-fund --no-audit --allow-scripts=@anthropic-ai/claude-code,@opencode/cli,bun ${npmTools(BUN_VERSION)} >~/.ichor/npm.log 2>&1; then rm ~/.ichor/installing; have && break; fi
    echo "@try $n"; grep -E '^npm (error|ERR!)' ~/.ichor/npm.log | grep -v 'complete log' | head -12
    sleep $((n * 2))
  done
  have || { echo "@tools" >&2; exit 4; }
fi
[ ! -d /opt/t3-runtime ] || [ -e ~/.t3/runtime ] || { mkdir -p ~/.t3; ln -s /opt/t3-runtime ~/.t3/runtime; }
[ ! -d /opt/mergiraf ] || { mkdir -p ~/ichor/bin; ln -sfn /opt/mergiraf ~/ichor/bin/mergiraf; }
# The one of npm is called bun.exe inside, and a program that looks for itself then finds no bun.
b=$(readlink -f "$(command -v bun)"); [ "\${b##*/}" = bun ] || { mkdir -p ~/.ichor/bin; cp -f "$b" ~/.ichor/bin/bun.new; mv ~/.ichor/bin/bun.new ~/.ichor/bin/bun; ln -sf bun ~/.ichor/bin/bunx; }
printf 'model_provider = "ichor"\\n[model_providers.ichor]\\nname = "Ichor"\\nbase_url = "%s/v1"\\nenv_key = "ICHOR_MODEL_KEY"\\nwire_api = "responses"\\n' "$ANTHROPIC_BASE_URL" > ~/.codex/config.toml
node -e '
const fs = require("fs"), home = process.env.HOME
let ids
try {
  ids = JSON.parse(fs.readFileSync(home + "/.ichor/models.json")).data.map(m => m.id)
  if (!ids.length || ids.some(id => typeof id !== "string" || !id.trim())) throw Error()
} catch {
  console.error("CLIProxy returned an empty or invalid model list. OpenCode configuration was left unchanged.")
  process.exit(3)
}
// Gemini is an internal transport for Antigravity on machines without a login.
ids = ids.filter(id => id === "opencode-go/deepseek-v4.1-flash" || id.startsWith("gemini-"))
const config = home + "/.config/opencode/opencode.json"
fs.writeFileSync(config + ".new", JSON.stringify({ provider: { cliproxy: { npm: "@ai-sdk/openai", name: "CLI proxy",
  options: { baseURL: process.env.ANTHROPIC_BASE_URL + "/v1", apiKey: "{env:ICHOR_MODEL_KEY}" }, models: Object.fromEntries(ids.map(id => [id,
    // OpenCode Go models can finish without sending its tool calls over Responses.
    id.startsWith("opencode-go/") ? { provider: { npm: "@ai-sdk/openai-compatible" } } : {}])) } } }))
fs.renameSync(config + ".new", config)
// An installed CLI alone does not register the optional provider in T3.
const data = (process.env.T3CODE_HOME || home + "/.t3") + "/userdata"
fs.mkdirSync(data, { recursive: true })
const file = data + "/settings.json"
let settings = {}
try {
  if (fs.existsSync(file)) settings = JSON.parse(fs.readFileSync(file, "utf8"))
  for (const entry of [settings, settings.providerInstances ?? {}]) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw Error()
  }
} catch {
  console.error("T3 settings are invalid. Existing settings were left unchanged.")
  process.exit(3)
}
const providers = settings.providerInstances ??= {}
if (!Object.hasOwn(providers, "opencode")) {
  providers.opencode = { driver: "opencode", enabled: true }
  const tmp = file + "." + process.pid
  fs.writeFileSync(tmp, JSON.stringify(settings), { mode: 0o600, flag: "wx" })
  fs.renameSync(tmp, file)
}'
up() { [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' http://127.0.0.1:3773/)" = 200 ]; }
[ -z "$changed" ] || pkill -f 't3 serve' && sleep 2 || true
up || { . ~/.ichor/env; cd ~; nohup setsid t3 serve --host 127.0.0.1 --port 3773 --no-browser >~/.ichor/t3.log 2>&1 </dev/null 9>&- & }
for i in $(seq 90); do up && break; sleep 1; done
up || { echo "T3 Code did not start." >&2; exit 5; }
t3 thread list --project "$HOME" --json >/dev/null 2>&1 || t3 project add "$HOME" --title Home >/dev/null`

const INSTALL_AGENT = `set -eo pipefail
export PATH="$HOME/.ichor/bin:$HOME/.npm-global/bin:$PATH"
curl -fsS --max-redirs 0 "$ICHOR_ORIGIN/agent/install" | bash
echo "@agent-ok"`

function noteAgent(serverId: string, why: string) {
  const s = get("server", serverId)
  if (!s) return
  save("server", { ...s, agent: { joined: s.agent?.joined ?? 0, ...s.agent, connected: agents.connected(serverId), why } })
}

/** Installs or restarts the Ichor agent on a rented machine; falls back to Agent 37 exec with a plain note if it cannot connect. */
async function attachAgent(serverId: string, instance: string, opts: Timing) {
  if (agents.connected(serverId)) return
  const waitMs = opts.agentWaitMs ?? AGENT_WAIT_MS
  try {
    const { code } = agents.code(serverId, "rented")
    const r = await a37.exec(instance, INSTALL_AGENT, { ICHOR_ORIGIN: origin, ICHOR_CODE: code }, "", 120_000)
    if (halted) return
    if (!r.ok || !/^@agent-ok$/m.test(r.out)) {
      const detail = r.err ? ` (${r.err.slice(0, 140)})` : ""
      noteAgent(serverId, `The Ichor agent could not be installed; using Agent 37 exec instead.${detail}`)
      return
    }
    for (const end = Date.now() + waitMs; Date.now() < end && !halted; await Bun.sleep(100)) {
      if (agents.connected(serverId)) return
    }
    if (halted || agents.connected(serverId)) return
    noteAgent(serverId, "The Ichor agent did not connect in time; using Agent 37 exec instead.")
  } catch (e) {
    noteAgent(serverId, `The Ichor agent could not be installed; using Agent 37 exec instead. (${why(e).slice(0, 140)})`)
  }
}

/** A cold library is not an empty selection. Retry once on failure or a decision during delivery. */
async function bringSkills(serverId: string) {
  for (let attempt = 0; !halted; attempt++) {
    try {
      const status = home.status()
      if (status.state === "off") return
      if (status.syncedAt === undefined) await home.refresh()
      if (halted) return
      const before = home.status()
      if (before.state === "off") return
      if (before.syncedAt === undefined) throw new Error("Still waiting for the first skill library snapshot.")
      const server = get("server", serverId)
      if (server?.rented?.state !== "making") throw new Error("The machine is no longer starting.")
      await skills.bring(server)
      const after = home.status()
      if (after.state === "off") return
      if (after.url === before.url && after.syncedAt !== undefined) return
      throw new Error("The skill library changed during setup.")
    } catch (e) {
      if (halted) return
      if (attempt) throw e
    }
  }
}

async function setup(instance: string) {
  const lacking = missing()
  if (lacking) throw new Error(lacking)
  const token = relay.issue(instance)
  const r = await a37.exec(instance, SETUP, { ICHOR_ORIGIN: origin, ANTHROPIC_BASE_URL: `${origin}/relay/model`, ANTHROPIC_AUTH_TOKEN: token, ICHOR_MODEL_KEY: token }, "", 600_000)
  // What npm said, with the file that was missing, is for the log. The owner reads one sentence.
  if (/^@try /m.test(r.out)) console.error("Agent 37:", instance, "npm failed.", r.out.slice(-3_000))
  if (!r.ok) throw new Error(/^@tools$/m.test(r.err) ? "A new rented machine could not install its programs, three times. It was given back, and Ichor orders another one by itself." : `The machine could not be set up: ${r.err}`)
}

/** The same browser as on our servers, and the same fonts: pages are measured to the pixel. This version of Playwright brings build 1243. */
const PLAYWRIGHT = "playwright@1.63.0", BUILD = "1243"
const FONTS = `[ ! -d /opt/fonts ] || exit 0
mkdir -p ~/.config/fontconfig ~/.local/share/fonts && cp -f /usr/share/fonts/truetype/dejavu/DejaVuSans.ttf ~/.local/share/fonts/ || exit 1
echo '<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "fonts.dtd"><fontconfig><selectfont><rejectfont><glob>/usr/share/fonts/*</glob></rejectfont></selectfont></fontconfig>' > ~/.config/fontconfig/fonts.conf
fc-cache -f >/dev/null 2>&1; [ "$(fc-match -f '%{file}' monospace)" = "$HOME/.local/share/fonts/DejaVuSans.ttf" ]`
/** Match the Chromium and headless WebKit supplied by deploy/rent/Dockerfile, including on older images. */
async function tools(s: Machine) {
  // The image cache can be read-only. Repair into the user's cache and check both.
  const works = () => a37.exec(s.rented.instance, `for cache in "\${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}" "$HOME/.cache/ms-playwright"; do
  b=$(ls -d "$cache"/chromium_headless_shell-${BUILD}/chrome*/*headless?shell 2>/dev/null | tail -1)
  [ -n "$b" ] && "$b" --version || continue
  for w in "$cache"/webkit-*; do
    [ -x "$w/pw_run.sh" ] && [ -x "$w/minibrowser-wpe/MiniBrowser" ] && exit 0
  done
done
echo "Chromium or headless WebKit not found" >&2; exit 1`, {}, "", 60_000)
  if (!(await works()).ok) {
    const got = await a37.exec(s.rented.instance, `cd ~ && PLAYWRIGHT_BROWSERS_PATH="$HOME/.cache/ms-playwright" npx -y ${PLAYWRIGHT} install --force --only-shell chromium webkit 2>&1 | tail -3`, {}, "", 300_000)
    const libs = await a37.asRoot(s.rented.key, s.rented.instance, `export DEBIAN_FRONTEND=noninteractive; cd /tmp && npx -y ${PLAYWRIGHT} install-deps chromium webkit 2>&1 | tail -3`)
    const r = await works()
    if (!r.ok) throw new Error(`The browser for tests could not be installed: ${[got.err || got.out, libs.stdout, r.err].map(x => x.trim()).filter(Boolean).join(" / ").slice(-300)}`)
  }
  const fonts = await a37.exec(s.rented.instance, FONTS, {}, "", 60_000)
  if (!fonts.ok) console.warn("Agent 37: the fonts of", s.id, "are not those of our servers.", fonts.err)
  if (get("server", s.id)?.rented?.state === "awake") change(s.id, {}, { shop: true })
}
const fitting = new Set<string>()
/** When each was last begun, so that one that fails is not tried without end. */
const fitted = new Map<string, number>()
/** Makes it a workshop while agents may already write there. */
function fitOut(id: string) {
  const s = get("server", id) as Machine | undefined
  if (!s || s.rented.shop || fitting.has(id) || rentOf(s.rented.project).use === "write") return
  fitting.add(id)
  fitted.set(id, Date.now())
  void tools(s).catch(e => console.error("Agent 37:", why(e))).finally(() => fitting.delete(id))
}

/** Says in the log how long each part of a start took, because the owner pays for every second of it. */
function clock(what: string) {
  const at = Date.now(), parts: string[] = []
  let last = at
  return { part: (name: string) => { parts.push(`${name} ${((Date.now() - last) / 1000).toFixed(1)}`); last = Date.now() }, end: () => console.log(`Agent 37: ${what} after ${((Date.now() - at) / 1000).toFixed(1)} s (${parts.join(", ")})`) }
}

async function started(key: a37.KeyId, instance: string) {
  // Mostly it is there after a second. A computer that has not had the image yet fetches it first, for up to three minutes.
  for (const at = Date.now(); Date.now() - at < 300_000; await Bun.sleep(Date.now() - at < 10_000 ? 400 : 2_000)) {
    const found = (await a37.list(key)).find(i => i.id === instance)
    if (found?.status === "running") return
    if (!found || found.status === "failed") break
  }
  throw new Error("The machine did not start.")
}

// --- Steps ---

async function make(l: Lane, p: Project, opts: Timing) {
  const lacking = missing()
  if (lacking) throw new Error(lacking)
  const k = keyNow(p.id).id
  const wallet = account(k).wallet = await a37.billing(k)
  // Another key was entered meanwhile, or it was switched off: the next look decides anew.
  if (keyNow(p.id).id !== k || !stillNeeded(l, opts, "create")) return
  const no = checkBarred(p.id, k, undefined, wallet)
  if (no) { l.refused = { spent: no, instance: "" }; l.problem = undefined; l.failed = Date.now(); return }
  l.refused = undefined
  const want = nextSize(p.id, k), more = want === MORE
  const id = `a37-${crypto.randomUUID().slice(0, 6)}`
  // Before it is ordered, so that whatever happens somebody knows whose it is and with which key.
  save("server", { id, ssh: null, on: false, rented: { instance: "", state: "making", made: Date.now(), project: p.id, size: want, from: template(k), ...(more && { more }), ...(k && { key: k }) } })
  let instance = ""
  try {
    const time = clock(`${id} was made from ${template(k)}`)
    const made = await a37.create(k, { template: template(k), name: `${NAME}-${id}`, metadata: { ichor: NAME, server: id, project: p.id, ...(k && { key: k }) }, type: want.type, resources: { cpu: want.cpu, memory: want.memory_gb, disk: want.disk_gb }, auto_sleep: true, idle_timeout_seconds: ALONE_MS / 1000 }, `${NAME}-${id}`)
    instance = made.id
    mine.set(instance, p.id)
    change(id, {}, { instance, size: real(made) ?? want })
    await started(k, instance)
    time.part("order")
    void net.join(id)
    if (!halted) await setup(instance)
    void answers.ask(id).catch(() => {})
    time.part("setup")
    if (!halted) await attachAgent(id, instance, opts)
    time.part("agent")
    if (!halted) await bringSkills(id)
    time.part("skills")
    time.end()
    if (halted) return
    change(id, { on: true }, { state: "awake", made: Date.now() })
    void refreshRental(id).catch(() => console.warn("Agent 37: no T3 catalog from", id))
    fitOut(id)
    l.grown = Date.now()
    l.problem = undefined
  } catch (e) {
    // Nothing ran on it yet, so nothing is lost. A lost answer to the create is found again by comparing with the list.
    agents.revoke(id)
    if (instance) { relay.revoke(instance); await a37.remove(k, instance); remove("server", id) }
    else if (e instanceof a37.Refused) remove("server", id)
    if (e instanceof a37.Refused && e.status === 409 && e.code === "instance_limit_reached") {
      l.refused = { spent: { why: why(e), owner: false, limit: "memory", ...(k === undefined ? { shared: true } : {}) }, instance: "" }
      l.problem = undefined
      l.failed = Date.now()
      console.warn("Agent 37:", why(e))
      if (!account(k).looking) void look(k, Date.now())
      return
    }
    throw e
  }
}

/** Its machines belong to no workspace, and no work goes there. */
const TRIAL = "image", TRIAL_MS = 20 * 60_000
/** Whether this machine is from the image that waits for its test. */
const testing = (s: Machine) => !!imageOf(s.rented.key).building
/** A machine from this image does everything once, and is given back. */
async function tryImage(k: a37.KeyId, from: string) {
  const l = lane(TRIAL)
  if (l.busy || halted) throw new Error("another one is being tested.")
  const lacking = missing(), wallet = account(k).wallet = await a37.billing(k), no = checkBarred(TRIAL, k, undefined, wallet)
  if (lacking || no) throw new Error(lacking ?? no!.why)
  const left = inLane(TRIAL).find(s => s.rented.from === from && s.rented.key === k && Date.now() - s.rented.made < TRIAL_MS)
  const id = left?.id ?? `a37-${crypto.randomUUID().slice(0, 6)}`, want: Size = MORE
  let instance = left?.rented.instance ?? "", out = ""
  l.steps++
  const work = (async () => {
    if (!left) save("server", { id, ssh: null, on: false, rented: { instance: "", state: "making", made: Date.now(), project: TRIAL, size: want, from, ...(k && { key: k }) } })
    try {
      // The same name gives the same machine, so an order whose answer was lost makes no second one.
      instance ||= (await a37.create(k, { template: from, name: `${NAME}-${id}`, metadata: { ichor: NAME, server: id, project: TRIAL, ...(k && { key: k }) }, type: want.type, resources: { cpu: want.cpu, memory: want.memory_gb, disk: want.disk_gb }, auto_sleep: true, idle_timeout_seconds: ALONE_MS / 1000 }, `${NAME}-${id}`)).id
      mine.set(instance, TRIAL)
      change(id, {}, { instance })
      await started(k, instance)
      await setup(instance)
      const r = await a37.exec(instance, testScript(), {}, "", 240_000)
      out = r.out
    } finally {
      if (instance) { relay.revoke(instance); await a37.remove(k, instance) }
      remove("server", id)
    }
  })()
  l.busy = work.catch(() => {}).finally(() => { l.busy = undefined; l.steps++ })
  await work
  return readTools(out)
}

/** Only the owner can request a single transition. Use the same queue and spending checks as automatic work. */
export async function controlRental(id: string, action: "wake" | "sleep") {
  const s = machines().find(m => m.id === id)
  const project = s?.rented.project
  if (!s || !project || project === TRIAL || !s.rented.instance) throw new Error("Choose a workspace machine.")
  if (action === "sleep") {
    if (s.rented.state !== "awake" || !s.on) throw new Error("This machine is no longer taking work.")
    // Unlike automatic draining, new demand must not cancel the owner's request.
    change(id, { on: false }, { drain: undefined })
    return
  }
  const l = lane(project)
  // An older disk with unsaved work can still be backed up at its own price.
  const recovery = !otherSize(s) ? undefined : s.rented.why ? "backup" : "parked"
  const eligible = () => {
    if (l.busy) throw new Error("Another machine is changing. Try again in a moment.")
    if (!s.rented.size) throw new Error("The hourly price is unknown.")
    const p = get("project", project)
    if (!p || p.archived || !takes(p, s) || (!recovery && otherSize(s)) ||
        (recovery === "parked" && (!oldImage(s) || differentSize(s, true) || !parkedWork(s, p)))) {
      throw new Error("This machine no longer matches the workspace settings.")
    }
    if (halted || settings().rent_state?.halted || !rentOf(project).on) throw new Error("Renting is off for this workspace.")
    const current = get("server", id)?.rented
    if (current?.state !== "asleep" || current.sleepCycle !== s.rented.sleepCycle || current.instance !== s.rented.instance || current.why !== s.rented.why ||
        current.made !== s.rented.made || current.from !== s.rented.from || current.idle_since !== s.rented.idle_since ||
        current.more !== s.rented.more || current.key !== s.rented.key || current.project !== project ||
        JSON.stringify(current.size) !== JSON.stringify(s.rented.size)) {
      throw new Error("This machine changed. Check its status and price again.")
    }
  }
  eligible()
  const lacking = missing()
  if (lacking) throw new Error(lacking)
  const wallet = await a37.billing(s.rented.key, true)
  // The owner may have stopped renting while the wallet was being checked.
  eligible()
  account(s.rented.key).wallet = wallet
  const no = checkBarred(project, s.rented.key, s, wallet)
  if (no) throw new Error(no.why)
  step(l, () => startSleeping(l, s, {}, recovery))
}

async function wake(l: Lane, s: Machine, opts: Timing, reason: "recovery" | "wake" | "forecast") {
  const id = s.rented.instance, k = s.rented.key
  const lacking = missing()
  if (lacking) throw new Error(lacking)
  const wallet = account(k).wallet = await a37.billing(k)
  if (!sameRental(s) || halted || !rentOf(l.id).on) return
  if (reason !== "recovery" && !stillNeeded(l, opts, reason, s)) return
  const no = checkBarred(l.id, k, s, wallet)
  if (no) { l.refused = { spent: no, instance: id }; l.problem = undefined; l.failed = Date.now(); return }
  if (reason === "forecast") l.warmed = Date.now()
  return startSleeping(l, s, opts)
}

async function startSleeping(l: Lane, s: Machine, opts: Timing, recovery?: "backup" | "parked") {
  const id = s.rented.instance, k = s.rented.key
  l.refused = undefined
  a37.wanted.delete(id)
  // What it had before the sleep is over. The setup gives it a new token.
  relay.revoke(id)
  const wakeAt = Date.now()
  const modelRetryAt = Object.fromEntries(Object.entries(s.rented.modelRetryAt ?? {}).filter(([, until]) => until > wakeAt))
  change(s.id, { on: false }, { state: "making", sleepCycle: undefined, sleepProof: undefined, idle_since: undefined, shop: undefined, net: undefined, answers: undefined,
    modelRetryAt: Object.keys(modelRetryAt).length ? modelRetryAt : undefined,
    recoveryUntil: recovery === "parked" ? wakeAt + 10 * 60_000 : undefined })
  try {
    const time = clock(`${s.id} woke`)
    await a37.start(k, id)
    await started(k, id)
    time.part("start")
    if (recovery === "parked") {
      const t3 = await a37.exec(id, inspectT3, {}, "", 90_000)
      if (!t3.ok || !/^@recovery-t3$/m.test(t3.out)) throw new Error("T3 did not answer on the original machine.")
      if (!halted) await attachAgent(s.id, id, opts)
      change(s.id, { on: false }, { state: "awake", recovered: true, drain: true })
      l.problem = undefined
      return
    }
    if (recovery === "backup") {
      // Only the short-lived backup pass. No setup, model access or new work on the old image.
      change(s.id, { on: false }, { state: "awake", recovered: true })
      return rest(s.id, "force")
    }
    void net.join(s.id)
    if (!halted) await setup(id)
    void answers.ask(s.id).catch(() => {})
    time.part("setup")
    if (!halted) await attachAgent(s.id, id, opts)
    time.part("agent")
    if (!halted) await bringSkills(s.id)
    time.part("skills")
    time.end()
    if (halted) return
    change(s.id, { on: true }, { state: "awake", why: undefined })
    void refreshRental(s.id).catch(() => console.warn("Agent 37: no T3 catalog from", s.id))
    fitOut(s.id)
    l.grown = Date.now()
    l.problem = undefined
  } catch (e) {
    await rest(s.id, "force").catch(x => console.error("Agent 37:", why(x)))
    throw e
  }
}

// The local server id can be reused. A callback must still own this
// instance and this transition, including after the provider has replied.
function sameRental(s: Machine) {
  const state = s.rented.state
  const now = get("server", s.id)
  return now?.rented?.state === state && rentalIdentity(now) === rentalIdentity(s) &&
    now.rented.sleepCycle === s.rented.sleepCycle && JSON.stringify(now.rented.sleepProof) === JSON.stringify(s.rented.sleepProof) &&
    now.rented.key === s.rented.key && now.rented.why === s.rented.why &&
    (state === "awake" || now.rented.idle_since === s.rented.idle_since)
}

/** Saves the work and puts the machine to sleep. Unforced, it stays awake when work arrived meanwhile. */
async function rest(id: string, how: "idle" | "force", patience = 120_000) {
  const original = get("server", id)
  if (!original?.rented?.instance || original.rented.state === "leaving" || original.rented.state === "asleep") return
  change(id, { on: false }, { sleepCycle: crypto.randomUUID(), sleepProof: undefined })
  const s = get("server", id) as Machine
  const candidates = repairCandidates(s)
  let copies: Backup[] = []
  let unsaved = s.rented.why
  let sleepProof: string[] | undefined
  const deadline = Date.now() + patience
  if (s.rented.state === "awake") {
    const pass = { origin, token: relay.issue(s.rented.instance, "park", patience + 60_000) }
    const quiet = () => sameRental(s) && !inUse(id)
    const backup = backupBeforeSleep(s, () => park(s, pass), () =>
      how === "idle" && !halted && Date.now() < deadline && quiet())
    const r = await Promise.race([backup.catch(e => ({ ok: false, why: why(e) })), Bun.sleep(patience).then(() => ({ ok: false, why: "Saving the work took too long." }))])
    if (!sameRental(s)) return
    relay.revoke(s.rented.instance, "park")
    if (r.ok && "copies" in r && r.copies) copies = r.copies
    unsaved = r.ok ? undefined : `It is kept: ${r.why ?? "its work could not be saved."}`
    if (candidates.length) {
      // No extra rental time for proof. A late read cannot promote a task
      // after the server leaves awake or a new cycle starts.
      const evidence = r.ok ? beforeRepairSleep(s, deadline, quiet, candidates, original.rented.sleepCycle)
        : blockRepairBackup(candidates).then(() => [])
      const checked = await Promise.race([evidence, Bun.sleep(Math.max(0, deadline - Date.now())).then(() => [])])
        .catch(() => [])
      if (checked.length && Date.now() < deadline) sleepProof = checked
      else if (sameRental(s)) void blockRepairBackup(candidates, "The final checkout evidence was unavailable before sleep.")
      if (!sameRental(s)) return
    }
    if (how === "idle" && inUse(id)) return change(id, { on: s.rented.recoveryUntil === undefined }, { idle_since: undefined, sleepCycle: undefined })
  }
  await net.leave(s.rented.instance, get("server", id)?.rented?.net?.ip)
  if (!sameRental(s)) return
  if (how === "idle" && inUse(id)) return change(id, { on: s.rented.recoveryUntil === undefined }, { idle_since: undefined, net: undefined, sleepCycle: undefined })
  use.forget(id)
  if (inUse(id) || get("server", id)?.agent?.joined !== s.agent?.joined) sleepProof = undefined
  change(id, { load: undefined }, { state: "asleep", sleepProof, sleepCycle: sleepProof ? s.rented.sleepCycle : undefined,
    drain: undefined, recoveryUntil: undefined, job: undefined, net: undefined, idle_since: Date.now(), why: unsaved })
  let sleeping = get("server", id) as Machine
  agents.drop(id)
  a37.wanted.delete(s.rented.instance)
  if (sleepProof) {
    // Persist the requested cycle before crossing the provider boundary.
    // Failure cannot extend the existing shutdown deadline or certify sleep.
    const persisted = await confirmRepairWrites(deadline - Date.now())
    if (!sameRental(sleeping)) return
    if (!persisted || inUse(id)) {
      change(id, {}, { sleepCycle: undefined, sleepProof: undefined })
      sleeping = get("server", id) as Machine
    }
  }
  let confirmed = false
  try { confirmed = await a37.sleep(s.rented.key, s.rented.instance) } catch (e) {
    if (sameRental(sleeping)) change(id, {}, { state: "awake", why: why(e), sleepCycle: undefined, sleepProof: undefined })
    throw e
  }
  if (!sameRental(sleeping)) return
  relay.revoke(s.rented.instance)
  if (copies.length) recordCopies(s, copies)
  if (confirmed && sleeping.rented.sleepCycle && !inUse(id)) await recordRepairSleep(sleeping)
}

async function leave(s: Machine) {
  const safe = () => !inUse(s.id) && !hasOpenQuestions(s.id) && !protectedDisk(s.id)
  if (!sameRental(s) || !safe() || s.rented.why) return
  if (s.rented.state === "awake") await net.leave(s.rented.instance, s.rented.net?.ip)
  if (!sameRental(s) || !safe()) return
  change(s.id, { on: false }, { state: "leaving" })
  const leaving = get("server", s.id) as Machine
  agents.revoke(s.id)
  relay.revoke(s.rented.instance)
  const persisted = !s.rented.sleepCycle || await confirmRepairWrites(15_000)
  if (!sameRental(leaving) || !safe()) return
  const confirmed = await a37.remove(s.rented.key, s.rented.instance)
  if (!sameRental(leaving) || !safe()) return
  if (confirmed && persisted && leaving.rented.sleepCycle) await recordRepairRemoval(leaving)
  if (sameRental(leaving) && safe()) remove("server", s.id)
}

/**
 * Puts the documents of one key and its list at Agent 37 side by side. `before` are the steps of each lane when the list
 * was asked for: where one runs or ran meanwhile the list is old, and nothing is concluded from it.
 */
function reconcile(k: a37.KeyId, list: a37.Instance[], before: Map<string, number>, requested: Map<string, Machine>) {
  const quiet = (id: string | undefined) => { const l = lane(id); return !l.busy && l.steps === (before.get(l.id) ?? 0) }
  for (const s of machines()) {
    const previous = requested.get(s.id)
    if (!previous || !sameRental(previous) || !quiet(s.rented.project)) continue
    // The old key is refused, but the present one of the same workspace shows this very machine: it is the same account.
    if (s.rented.key !== k && s.rented.instance && k === keyNow(s.rented.project).id && account(s.rented.key).bad && list.some(i => i.id === s.rented.instance)) change(s.id, {}, { key: k })
    else if (s.rented.key !== k) continue
    const found = list.find(i => s.rented.instance ? i.id === s.rented.instance : i.metadata?.ichor === NAME && i.metadata.server === s.id)
    if (!found) {
      if (s.rented.instance || Date.now() - s.rented.made > LATE_MS) {
        agents.revoke(s.id)
        remove("server", s.id)
      }
      continue
    }
    mine.set(found.id, s.rented.project ?? "")
    const now = real(found)
    if (!s.rented.instance || (now && JSON.stringify(now) !== JSON.stringify(s.rented.size))) change(s.id, {}, { instance: found.id, size: now ?? s.rented.size })
    // A step was cut off. It goes to sleep like an idle one.
    if (s.rented.state === "making") change(s.id, { on: false }, { state: "awake", idle_since: 0 })
    else if (s.rented.state === "awake" && (found.status === "sleeping" || found.status === "stopped")) {
      agents.drop(s.id)
      change(s.id, { on: false }, { state: "asleep", idle_since: Date.now(), why: "It is kept: it fell asleep before its work was saved." })
    }
    else if (s.rented.state === "asleep" && s.rented.sleepCycle && !inUse(s.id) &&
        (found.status === "sleeping" || found.status === "stopped")) {
      void recordRepairSleep(s)?.catch(() => fail(lane(s.rented.project), new Error("Sleep evidence could not be saved.")))
    }
    else if (s.rented.state === "asleep" && found.status === "running") {
      agents.drop(s.id)
      change(s.id, {}, { sleepCycle: undefined, sleepProof: undefined })
      step(lane(s.rented.project), async () => { await a37.sleep(s.rented.key, found.id) })
    }
  }
  for (const i of list) {
    const m = i.metadata
    if (m?.ichor !== NAME || machines().some(s => s.rented.instance === i.id || (!s.rented.instance && s.id === m.server))) continue
    // Two keys can belong to one account. The one that it was made with takes it, as long as that one is known.
    if (m.key !== k && m.key !== undefined && keyOf(m.key)) continue
    if (m.key === undefined && k !== undefined && shared()) continue
    if (!quiet(m.project)) continue
    const id = m.server && !get("server", m.server) ? m.server : `a37-${i.id.slice(0, 6)}`
    const asleep = i.status !== "running"
    mine.set(i.id, m.project ?? "")
    save("server", { id, ssh: null, on: false, rented: { instance: i.id, state: asleep ? "asleep" : "awake", made: Date.now(), idle_since: asleep ? Date.now() : 0, project: m.project, size: real(i), ...(k && { key: k }), why: asleep ? "It is kept: found again, and its work may not be saved." : undefined } })
  }
}

/** Looks at one account: the list of machines, the wallet, and now and then the bill. */
async function look(k: a37.KeyId, now: number) {
  const a = account(k)
  a.looking = true
  a.looked = now
  try {
    const before = new Map([...lanes].map(([id, l]) => [id, l.busy ? -1 : l.steps]))
    const requested = new Map(machines().map(s => [s.id, s]))
    const list = await a37.list(k)
    a.bad = false
    a.problem = undefined
    reconcile(k, list, before, requested)
    a.wallet = await a37.billing(k)
    if (now - a.compared > 5 * 60_000) { a.compared = now; await compare(k) }
    for (const l of lanes.values()) if (l.refused) {
      const s = machines().find(s => s.rented.instance === l.refused!.instance), of = s ? s.rented.key : keyNow(l.id).id
      if (of !== k) continue
      const still = checkBarred(l.id, k, s, a.wallet)
      if (still) l.refused = { spent: still, instance: l.refused.instance }
      else { l.refused = undefined; l.failed = 0 }
    }
  } catch (e) {
    a.problem = why(e)
    if (refuses(e)) a.bad = true
    // One key that fails neither removes a machine nor stops the others.
    a.wallet = refuses(e) ? undefined : a.wallet
    console.error("Agent 37:", why(e))
  } finally { a.looking = false }
}

// --- The loop ---

function fail(l: Lane, e: unknown) {
  l.problem = why(e)
  l.failed = Date.now()
  console.error("Agent 37:", l.problem)
}
function step(l: Lane, f: () => Promise<void>) {
  if (l.busy) return
  l.steps++
  l.busy = f().catch(e => fail(l, e)).finally(() => { l.busy = undefined; l.steps++ })
}

function waitingProjects(now = Date.now()): Project[] {
  const w = wanting()
  return now - w.at < 15_000 ? w.projects.flatMap(id => get("project", id) ?? []) : []
}

export type Timing = { tickMs?: number; patienceMs?: number; retryMs?: number; lookMs?: number; settleMs?: number; pingMs?: number; agentWaitMs?: number; shopMs?: number }

type RentalRequest = { project: Project; reason: "create" } | { sleeper: Machine; reason: "wake" | "forecast" }
type Shortage = { p?: Project; upcomingWork: boolean; request?: RentalRequest }
const measuringSince = new Map<string, number>()

/** A waiting entry records a past miss. Count it only while it still needs another machine. */
function shortage(l: Lane, now: number, opts: Timing, asks: ReturnType<typeof shopWaiting>[number] | undefined, ahead: number): Shortage {
  const project = get("project", l.id), r = rentOf(l.id)
  if (!project || project.archived || !r.on || halted) {
    l.waitsSince = 0
    l.shopSince = l.forecastAt = undefined
    return { upcomingWork: false }
  }
  const machines = inLane(l.id), list = machines.filter(s => takes(project, s))
  const agents = r.use !== "tests" && outstandingWorkerDemand(project, now) > 0
  const upcomingWork = !!(r.adaptive && r.use !== "write" && ahead)
  const blocked = r.use !== "write" && (asks || upcomingWork) && !shopServers(project).some(shopOpen)
  const tests = blocked ? asks : undefined
  l.waitsSince = agents ? l.waitsSince || now : 0
  l.shopSince = tests ? Math.max(l.shopSince ?? now, tests.since) : undefined
  const p = agents || tests ? project : undefined
  const result: Shortage = { p, upcomingWork }
  const sleeper = list.find(s => s.rented.state === "asleep" && !s.rented.why && !otherSize(s))
  const forecast = !p && blocked && upcomingWork && ahead >= 2 && sleeper && !machines.some(awake)
  l.forecastAt = forecast ? l.forecastAt ?? now : undefined
  if (!p && !forecast) return result
  const key = keyNow(l.id)
  if (!key.key || account(key.id).bad || !reach(project)?.ok) return result
  if (!p) {
    if (sleeper && l.forecastAt && now - l.forecastAt >= Math.max(5, r.wait_s ?? 60) * 1000 &&
        now - (l.warmed ?? 0) >= 30 * 60_000) result.request = { reason: "forecast", sleeper }
    return result
  }

  // One launch serves both queues. After restart the document survives even when the lane lock does not.
  // Give an unmeasured worker a bounded first reading, then let real saturation trigger more growth.
  const settle = opts.settleMs ?? ((tests?.many ?? 0) > 2 ? QUICK_MS : SETTLE_MS)
  if (now - l.grown < settle || list.some(s => {
    if (oldImage(s)) return false
    if (s.rented.state === "making") return true
    if (s.rented.state !== "awake") return false
    if (s.rented.drain) return true
    if (!s.on) return false
    if (fitting.has(s.id)) return true
    return !s.load && now - (measuringSince.get(s.id) ?? now) < SETTLE_MS
  })) return result

  const own = all("server").some(s => s.on && !s.rented && takes(p, s))
  const patience = (r.wait_s ?? 60) * 1_000, several = (tests?.many ?? 0) > 1
  const wait = !own ? 0 : agents || several ? patience / 3 : patience
  const delay = sleeper && several ? Math.min(WAKE_MS, wait) : wait
  if (!(agents && now - l.waitsSince >= (opts.patienceMs ?? delay)) &&
      !(l.shopSince !== undefined && now - l.shopSince >= (opts.shopMs ?? delay))) return result
  if (sleeper) result.request = { reason: "wake", sleeper }
  else if (takes(p, { id: "a37-new", ssh: null, on: true, rented: { instance: "", state: "making", made: now, project: p.id, key: key.id } })) {
    result.request = { reason: "create", project: p }
  }
  return result
}

/** Billing can take longer than the entire queue. Re-read both queues before committing money. */
function stillNeeded(l: Lane, opts: Timing, reason: RentalRequest["reason"], s?: Machine) {
  const ahead = reason === "forecast" ? upcoming(all("quest"), all("task")).get(l.id) : 0
  const { request } = shortage(l, Date.now(), opts, shopWaiting().find(x => x.project === l.id), ahead ?? 0)
  if (!request || request.reason !== reason) return false
  if (request.reason === "create") return true
  const current = request.sleeper
  return !!s && current.id === s.id && current.rented.instance === s.rented.instance && current.rented.key === s.rented.key
}

/** One look at one workspace: at most one step begins. */
function laneTick(l: Lane, { p, upcomingWork, request }: Shortage, now: number, opts: Timing) {
  // A machine that tests the image is given back when it is done. When a new version of Ichor cut the test off, the same one goes on: the first
  // start of a new image takes about four minutes, and with a release every two minutes it would never come to its end.
  if (l.id === TRIAL) { const old = inLane(TRIAL)[0]; if (old && !l.busy && (Date.now() - old.rented.made > TRIAL_MS || !testing(old))) step(l, () => leave(old)); return }
  const retryMs = opts.retryMs ?? RETRY_MS
  const r = rentOf(l.id), key = keyNow(l.id), list = inLane(l.id)
  // The owner changed a setting: what was refused a moment ago may be allowed now.
  const asked = JSON.stringify([r, together(), key.id])
  if (asked !== l.asked) { l.asked = asked; l.failed = 0; l.problem = undefined; l.refused = undefined }

  // Money comes first: at the limit everything of this workspace sleeps. Running programs sleep with it and go on after the wake.
  const due = list.filter(awake).find(s => account(s.rented.key).wallet?.past_due)
  const spent = l.spent = over(l.id, [], 2) ?? (due && { why: PAST_DUE, owner: true, ...(due.rented.key === undefined && { shared: true }) })
  l.limit = !p || !r.on ? undefined
    : key.own && account(key.id).bad ? "key"
    : spent?.limit ?? l.refused?.spent.limit 

  if (l.problem && now - l.failed > retryMs) l.problem = undefined
  if (l.busy) return
  // What failed is tried again later, but the limits and the switch do not wait that long.
  const ready = now - l.failed > (spent || halted ? 30_000 : retryMs)

  // When all of the work fits into one machine less, the emptiest one is one too many.
  const up = p ? [] : list.filter(s => s.rented.state === "awake" && s.on && s.rented.shop && !s.rented.drain).map(s => ({ s, cores: s.load?.cores ?? size(s).cpu, part: use.full(s.id, now) }))
  const least = up.length > 1 && up.every(u => u.part !== undefined) ? up.reduce((a, b) => b.part! * b.cores < a.part! * a.cores ? b : a) : undefined
  const spare = least && up.reduce((n, u) => n + u.part! * u.cores, 0) < FITS * up.reduce((n, u) => n + (u === least ? 0 : u.cores), 0) ? least.s.id : undefined

  for (const s of list.filter(s => s.rented.state === "awake")) {
    // Hardly used for some minutes: it takes nothing new, its agents go on elsewhere after their turn, and it sleeps. Work that waits opens it again.
    const part = use.full(s.id, now), tested = shopJobs().some(j => j.server === s.id)
    // An owner wake for a parked checkout cannot be converted to capacity, even on an image rollback.
    if (s.rented.recoveryUntil !== undefined) {
      const project = get("project", l.id)
      if (!spent && !halted && r.on && s.rented.recoveryUntil > now && project && !project.archived &&
          takes(project, s) && !differentSize(s, true) && parkedWork(s, project)) continue
      if (!spent && !halted && inUse(s.id)) continue
      if (now - l.failed > Math.min(retryMs, 30_000)) step(l, () => rest(s.id, spent || halted ? "force" : "idle"))
      return
    }
    // It is awake and paid, so nobody else is woken for that work.
    if (s.rented.drain && p && takes(p, s) && !oldImage(s)) return change(s.id, { on: true }, { drain: undefined })
    // One that always has work never sleeps, and so would never be replaced. One after the other finishes what it has, and the next work gets a new one.
    if (oldImage(s) && s.on && !fitting.has(s.id) && !inLane(l.id).some(o => o.rented.drain && o.rented.state === "awake")) change(s.id, { on: false }, { drain: true })
    if (!s.rented.drain && s.on && !p && part !== undefined && ((part < LITTLE && !tested && !r.adaptive) || s.id === spare) && !fitting.has(s.id)) change(s.id, { on: false }, { drain: true })
    const idle = !inUse(s.id)
    if (idle && s.rented.idle_since === undefined) change(s.id, {}, { idle_since: now })
    const since = s.rented.idle_since
    // A quiet workspace need not pay the full warm window. Keep it for a burst of upcoming tests.
    const idleMinutes = r.adaptive && !upcomingWork && !p ? Math.min(r.idle_min, 2) : r.idle_min
    // One that was switched off, or whose key is no longer used, takes nothing new and sleeps as soon as it is done.
    if (spent || halted || (idle && since !== undefined && (!s.on || outdated(s) || now - since > idleMinutes * 60_000))) {
      // What failed before is no reason to let an idle machine cost money for minutes.
      if (now - l.failed > Math.min(retryMs, 30_000)) step(l, () => rest(s.id, spent || halted ? "force" : "idle"))
      return
    }
  }
  // With its work saved an outdated one is ended at once, unless somebody still has a thread or open question there.
  const old = list.find(s => s.rented.state === "leaving" || (s.rented.state === "asleep" && !s.rented.why && !busyRuns(s.id).length && !hasOpenQuestions(s.id) && !protectedDisk(s.id)
    && (now - (s.rented.idle_since ?? now) > r.delete_days * 86_400_000 || ((outdated(s) || (otherSize(s) && !s.rented.recovered)) && !running(s.id).length))))
  if (old && ready) return step(l, () => leave(old))

  if (!r.on || halted || spent || !ready) return
  // A thread on a sleeping machine wants to go on.
  const called = list.find(s => s.rented.state === "asleep" && (a37.wanted.has(s.rented.instance) || busyRuns(s.id).length))
  if (called) return step(l, () => wake(l, called, opts, "recovery"))
  if (!request) return
  if (request.reason === "create") step(l, () => make(l, request.project, opts))
  else step(l, () => wake(l, request.sleeper, opts, request.reason))
}

/** What is wrong with an older key, for the settings of its workspace. */
function olderKeys(id: string) {
  const list = inLane(id).filter(outdated)
  const refused = list.filter(s => s.rented.key !== undefined || shared() ? account(s.rented.key).bad : true)
  const kept = list.find(s => s.rented.state === "asleep" && s.rented.why)
  tellKey(id, refused.length ? `Agent 37 refuses the older key, so Ichor cannot end ${new Intl.ListFormat("en").format(refused.map(s => s.rented.instance || s.id))}. End it at Agent 37, then remove it here.`
    : kept ? `${kept.id} is not ended yet. ${kept.rented.why}` : undefined)
}

let counted_at = Date.now(), shown_at = 0
function shareCapacity(waiting: Map<string, Shortage>, demand: Map<string, number>, now: number) {
  for (const [id, { request }] of waiting) {
    if (!request || request.reason === "forecast") continue
    const l = lane(id), refusal = l.refused
    if (l.busy || refusal?.spent.limit !== "memory" || !rentOf(id).on || !rentOf(id).adaptive) continue
    const key = keyNow(id).id, wallet = account(key).wallet
    if (!wallet?.memory_limit_gb) continue
    const up = machines().filter(s => s.rented.key === key && awake(s))
    if (up.some(s => lane(s.rented.project).busy)) continue
    const target = request.reason === "wake" ? request.sleeper : undefined
    if ((target?.rented.instance ?? "") !== refusal.instance) continue
    const needed = (target ? size(target) : nextSize(id, key)).memory_gb
    if (needed > wallet.memory_limit_gb) continue
    const shortage = up.reduce((n,s) => n + size(s).memory_gb, needed) - wallet.memory_limit_gb
    if (shortage <= 0) { l.failed = 0; l.refused = undefined; continue }
    const idle = up.flatMap(s => {
      const p = s.rented.project
      if (!p || p === TRIAL || waiting.get(p)?.p || demand.has(p) || !rentOf(p).adaptive || !s.on || inUse(s.id) ||
          !s.rented.idle_since || s.rented.state !== "awake" || a37.wanted.has(s.rented.instance)) return []
      return [{ s, idle: now - s.rented.idle_since, gb: size(s).memory_gb }]
    })
    const donor = releaseCandidate(idle, shortage)?.s
    if (donor) {
      step(lane(donor.rented.project), () => rest(donor.id, "idle"))
      return
    }
  }
}

function tick(opts: Timing) {
  const now = Date.now()
  count(now)
  const awakeOnes = machines().filter(awake)
  // The tokens of the machines that are awake go on, and what has lost its right is cut off.
  for (const s of awakeOnes) relay.keep(s.rented.instance)
  relay.sweep()
  const pingMs = opts.pingMs ?? PING_MS
  for (const s of awakeOnes.filter(s => s.rented.state === "awake" && inUse(s.id))) {
    if (s.rented.idle_since !== undefined) change(s.id, {}, { idle_since: undefined })
    if (now - (s.rented.pinged ?? 0) > pingMs) {
      change(s.id, {}, { pinged: now })
      void a37.exec(s.rented.instance, "true")
    }
  }
  for (const s of machines()) { const job = shopJobs().filter(j => j.server === s.id).map(j => j.what).join(", ") || undefined; if (job !== s.rented.job) change(s.id, {}, { job }) }
  // A new version of Ichor in the middle of a wake-up left it awake and no workshop: nobody gave it work.
  for (const s of machines()) if (s.on && s.rented.state === "awake" && !s.rented.shop && now - (fitted.get(s.id) ?? 0) > RETRY_MS) fitOut(s.id)
  // How full they are, for the page and to know when one is hardly used.
  const ms = Math.min(ALONE_MS, now - counted_at)
  counted_at = now
  use.count(machines().filter(s => s.rented.state === "awake" && s.load?.online).map(s => ({ server: s.id, project: s.rented.project ?? "", kind: `${size(s).type} ${size(s).cpu}/${size(s).memory_gb}`, made: s.rented.made, ms, part: s.load!.load1 / Math.max(1, s.load!.cores), usd: hourly(size(s)) * ms / 3_600_000 })), now)
  if (now - shown_at > 60_000) {
    shown_at = now
    for (const s of machines()) {
      const u = use.usedOf(s.id, now), lately = use.full(s.id, now, 0)
      if (u?.awake_ms) change(s.id, {}, { used: { today: +(u.work_ms / u.awake_ms).toFixed(2), tests: u.tests, usd: +u.usd.toFixed(4), ...(lately !== undefined && s.rented.state === "awake" && { now: +lately.toFixed(2) }) } })
    }
  }
  sweepKeys()
  for (const k of keyIds()) {
    const a = account(k)
    if (!a.looking && now - a.looked > (opts.lookMs ?? 60_000)) void look(k, now)
  }
  if (!halted && !missing() && all("project").some(p => !p.archived && rentOf(p.id).on)) imageTick(now, keyIds(), tryImage)
  answers.look(now)
  net.look(now, machines().filter(s => s.rented.state === "awake" && s.rented.recoveryUntil === undefined))
  const demand = rentOf().on && rentOf().adaptive && !halted && machines().length ? upcoming(all("quest"), all("task")) : new Map<string, number>()
  for (const s of awakeOnes) if (s.on && !s.load && !measuringSince.has(s.id)) measuringSince.set(s.id, now)
  for (const id of measuringSince.keys()) {
    const s = get("server", id)
    if (!s?.on || s.load) measuringSince.delete(id)
  }
  const tests = new Map(shopWaiting().map(x => [x.project, x]))
  const waiting = new Map(laneIds().map(id => [id, shortage(lane(id), now, opts, tests.get(id), demand.get(id) ?? 0)]))
  if (!halted && rentOf().on && rentOf().adaptive) shareCapacity(waiting, demand, now)
  for (const [id, need] of waiting) {
    laneTick(lane(id), need, now, opts)
    if (id) olderKeys(id)
  }
}

/** Whether somebody needs the shared key: a workspace without its own, or a machine that was made with it. */
const needsShared = () => all("project").some(p => !p.archived && !keyNow(p.id).own) || !all("project").length || machines().some(s => s.rented.key === undefined)

/** Runs the rented-machine loop until aborted (default timings are used by `elastic()`). */
export async function runElastic(opts: Timing & { signal?: AbortSignal } = {}): Promise<void> {
  halted = settings().rent_state?.halted
  while (!opts.signal?.aborted) {
    try {
      tick(opts)
      const on = rentOf().on, prev = settings().rent_state, wallet = account(undefined).wallet
      const common = [...lanes.values()].map(l => l.spent ?? l.refused?.spent).find(s => s?.shared)
      const st = rentStatus({
        hasKey: !!shared() || !needsShared(),
        rentOn: on,
        halted,
        spent: common?.limit ? common : undefined,
        barred: common ?? (on ? unreachable(waitingProjects()) : undefined),
        pastDue: wallet ? wallet.past_due : Boolean(prev?.owner && prev.why?.toLowerCase().includes("past due")),
        missing: on ? missing() : undefined,
        problem: account(undefined).bad ? "Agent 37 does not know the shared key any more." : account(undefined).problem ?? lanes.get("")?.problem,
      })
      tell(st.why, st.owner)
    } catch (e) { console.error("Agent 37:", why(e)) }
    if (opts.signal?.aborted) break
    await Bun.sleep(opts.tickMs ?? TICK_MS)
  }
}

export async function elastic(): Promise<never> {
  await runElastic()
  throw new Error("The rented-machine loop ended.")
}

/** The emergency switch: ends the turns on rented machines, saves their work and puts all of them to sleep, whatever key they have. */
export async function stopAll() {
  halted = true
  count()
  tell("Everything is stopped until you say go.")
  relay.revokeAll()
  // A step that runs sees the switch and ends early. Then this is the step, so that the loop does not put a
  // machine to sleep while its turns are still being stopped.
  await Promise.race([Promise.all([...lanes.values()].map(l => l.busy)), Bun.sleep(30_000)])
  await Promise.all(laneIds().map(async id => {
    const l = lane(id)
    const sleeping: Promise<void> = Promise.all(inLane(id).filter(s => s.rented.state !== "leaving" && s.rented.instance).map(async s => {
      try {
        if (s.rented.state === "awake") await Promise.race([Promise.all(running(s.id).map(r => stop(r).catch(e => console.error("A run could not be stopped:", why(e))))), Bun.sleep(20_000)])
        if (s.rented.state !== "asleep") await rest(s.id, "force", 30_000)
        else agents.drop(s.id)
      } catch (e) { fail(l, e) }
    })).then(() => {}).finally(() => { if (l.busy === sleeping) l.busy = undefined; l.steps++ })
    l.busy = sleeping
    l.steps++
    await sleeping
  }))
  for (const s of machines()) agents.drop(s.id)
  for (const a of accounts.values()) a.looked = 0
}

/** Ends every machine for good. One whose work could not be saved stays asleep, and its card says why. */
export async function endAll() {
  await stopAll()
  await Promise.all(machines().filter(s => s.rented.state === "asleep" && !s.rented.why).map(s => leave(s).catch(e => fail(lane(s.rented.project), e))))
}

export function go() {
  halted = false
  for (const l of lanes.values()) { l.failed = 0; l.problem = undefined; l.refused = undefined }
  count()
  tell(undefined)
}

/** The owner has ended a machine at Agent 37 whose key is refused there: only then its document may go without a call. */
export function forgetMachine(id: string) {
  const s = get("server", id) as Machine | undefined
  if (!s?.rented) return
  if (keyOf(s.rented.key) && !account(s.rented.key).bad) throw new Error("This server is rented. Stop renting, and Ichor ends it itself.")
  agents.revoke(id)
  relay.revoke(s.rented.instance)
  remove("server", id)
}
