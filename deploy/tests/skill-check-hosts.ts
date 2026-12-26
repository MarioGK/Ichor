// Run unchanged on both revisions. The only fake boundary is ssh, which executes
// the actual command and stdin against a different temporary HOME for each host.
import { strict as assert } from "node:assert"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

if (!process.env.ICHOR_HOST_TEST) {
  const dir = mkdtempSync("/tmp/ichor-check-hosts-")
  let code = 1
  try {
    writeFileSync(join(dir, "ssh"), `#!/usr/bin/env bash
set -eu
while [[ "$1" != -- ]]; do shift; done
shift
id=$1
export HOME="$ICHOR_HOST_TEST/$id"
cmd="\${2/bash -lc/bash -c}"
log="$ICHOR_HOST_TEST/events"
event() { printf '%s %s %s\\n' "$EPOCHREALTIME" "$id" "$1" >> "$log"; }
event start
trap 'event end' EXIT
mode=$(cat "$HOME/mode")
case "$mode" in
  slow) sleep 1 ;;
  down) sleep .08; echo "ssh: $id: Connection refused" >&2; exit 255 ;;
  timeout) bash -c "\${cmd%%bash *}sleep 8"; exit 1 ;;
  hold) for ((i=0;i<1000;i++)); do [[ -f "$ICHOR_HOST_TEST/go" ]] && break; sleep .01; done ;;
  *) sleep .08 ;;
esac
case "$mode" in
  cut) bash -c "$cmd" | sed '/^@done$/d' ;;
  missing) bash -c "$cmd" | sed '/^@hash/d' ;;
  *) bash -c "$cmd" ;;
esac
`, { mode: 0o755 })
    const child = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        PATH: `${dir}:${process.env.PATH}`, HOME: dir, ICHOR_HOME: join(dir, "ichor"),
        T3CODE_HOME: join(dir, "t3"), ICHOR_TEST: "1", ICHOR_HOST_TEST: dir, LC_ALL: "C",
      },
      stdout: "inherit", stderr: "inherit",
    })
    code = child.exitCode ?? 1
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  process.exit(code)
}

const root = process.env.ICHOR_HOST_TEST!
const store = await import("../../src/store.ts")
const skills = await import("../../src/skills.ts")
const { byAgent } = await import("../../src/servers.ts")
const { wanted } = await import("../../src/agent37.ts")
const log = join(root, "events")
const healthy = ["one", "two", "three", "four", "five", "six"]
const hosts = ["slow", "down", ...healthy]
const server = (id: string) => skills.view().servers.find(s => s.id === id)!
const skill = (id: string) => skills.view().skills.find(s => s.name === "sample")?.on.find(o => o.server === id)
const mode = (id: string, value: string) => writeFileSync(join(root, id, "mode"), value)
const file = (id: string) => join(root, id, ".agents/skills/sample/SKILL.md")
const load = { online: true, at: Date.now(), cores: 2, load1: 0, freeGb: 4, totalGb: 8 }
function add(id: string, how = "ok") {
  mkdirSync(join(root, id, ".agents/skills/sample"), { recursive: true })
  if (!existsSync(file(id))) writeFileSync(file(id), "---\nname: sample\ndescription: A real skill\n---\nOriginal\n")
  mode(id, how)
  store.show("server", { id, ssh: id, on: true, load })
}
function events() {
  return readFileSync(log, "utf8").split("\n").filter(Boolean).map(line => {
    const [time, id, kind] = line.split(" ") as [string, string, string]
    return { ms: Math.round(Number(time) * 1000), id, kind }
  })
}
async function until(test: () => boolean) {
  const end = Date.now() + 15_000
  while (!test()) {
    if (Date.now() > end) throw new Error("Timed out: " + readFileSync(log, "utf8"))
    await Bun.sleep(10)
  }
}

let rentalCalls = 0
let throwOn = ""
byAgent.run = async s => {
  if (s.rented) {
    rentalCalls++
    return { ok: false, out: "", err: "Unexpected rental contact" }
  }
  if (s.id === throwOn) throw new Error("Transport disconnected on " + s.id)
  return undefined
}
store.show("server", { id: "sleep", ssh: null, on: true, load, rented: { state: "asleep", instance: "sleep", made: 1 } })
skills.skillsTiming.tickMs = 60_000

async function round(n: number) {
  writeFileSync(log, "")
  for (const id of hosts) {
    store.remove("server", id)
    add(id, id === "slow" || id === "down" ? id : "ok")
  }
  const start = Date.now()
  const notified: Record<string, number> = {}
  const off = skills.listenSkills(() => {
    for (const s of skills.view().servers) {
      if (s.id !== "sleep" && (s.at || s.why)) notified[s.id] ??= Date.now() - start
    }
  })
  const controller = new AbortController()
  const loop = skills.skillsLoop(controller.signal)
  await Promise.all([skills.look(), skills.look()])
  const total = Date.now() - start
  controller.abort()
  await loop
  off()

  let peak = 0, overlap = false
  const active = new Set<string>()
  let running = 0
  const calls: Record<string, number> = {}
  const completed: Record<string, number[]> = {}
  for (const { id, kind, ms } of events()) {
    if (kind === "start") {
      if (active.has(id)) overlap = true
      active.add(id)
      peak = Math.max(peak, ++running)
      calls[id] = (calls[id] ?? 0) + 1
    } else {
      running--
      active.delete(id)
      const times = completed[id] ??= []
      times.push(ms - start)
    }
  }
  const reasons = Object.fromEntries(skills.view().servers.map(s => [s.id, s.why ?? "ok"]))
  const result = { round: n, peak, overlap, calls, completed, notified, reasons, rentalCalls, total }
  console.log("mixed hosts (ms)", JSON.stringify(result))
  return result
}

const rounds = []
for (let n = 1; n <= 5; n++) rounds.push(await round(n))
for (const r of rounds) {
  assert.equal(r.peak, 4)
  assert.equal(r.overlap, false)
  assert.match(r.reasons.down!, /Connection refused/)
  for (const id of hosts) {
    assert.equal(r.calls[id], 1, id + " duplicate calls")
    assert.equal(r.completed[id]?.length, 1)
    assert.ok(r.notified[id]! <= r.total)
    if (healthy.includes(id)) {
      assert.equal(r.reasons[id], "ok")
      assert.ok(r.notified[id]! < r.completed.slow![0]!, id + " waited for slow")
    }
  }
}
assert.equal(skill("down")?.state, "unknown")
assert.equal(server("down").at, undefined)
mode("down", "ok")
mode("slow", "ok")
await skills.look()
assert.ok(server("down").online && skill("down")?.hash)
const faults = { one: /too long|timed out/i, two: /incomplete/i, three: /verify/i, four: /disconnected on four/, down: /refused/i }
const last = new Map(skills.view().servers.map(s => [s.id, s.at]))
mode("one", "timeout")
mode("two", "cut")
mode("three", "missing")
mode("down", "down")
throwOn = "four"
Object.assign(skills.skillsTiming, { fullTimeoutMs: 1000 })
await skills.look()
console.log("failure snapshot", JSON.stringify(skills.view().servers))
for (const [id, reason] of Object.entries(faults)) {
  assert.match(server(id).why ?? "", reason)
  assert.equal(server(id).at, last.get(id))
  assert.equal(skill(id)?.state, "unknown")
  mode(id, "ok")
}
throwOn = ""
Object.assign(skills.skillsTiming, { fullTimeoutMs: 90_000 })
await skills.look()
for (const id of hosts) {
  assert.ok(server(id).online && !server(id).why && server(id).at! > last.get(id)!)
  assert.ok(skill(id)?.hash)
}

// Automatic retries are local to the failed host. Keep one transport blocked
// until another has failed, waited for its retry window and recovered.
mode("slow", "hold")
mode("down", "down")
writeFileSync(log, "")
Object.assign(skills.skillsTiming, { tickMs: 25, retryMs: 300 })
const retry = new AbortController()
const retryLoop = skills.skillsLoop(retry.signal)
await until(() => !!server("down").why && events().some(e => e.id === "slow"))
mode("down", "ok")
await until(() => server("down").online)
const attempts = events().filter(e => e.id === "down")
assert.deepEqual(attempts.map(e => e.kind), ["start", "end", "start", "end"])
assert.ok(attempts[2]!.ms - attempts[1]!.ms >= 299)
assert.ok(!events().some(e => e.id === "slow" && e.kind === "end"))
console.log("background retry while slow host pending", JSON.stringify(attempts))
retry.abort()
await retryLoop
writeFileSync(join(root, "go"), "")
await skills.look()
rmSync(join(root, "go"))

// Hold all four slots. Requests made during a scan need one more turn per
// running host. Queued hosts must check eligibility again when a slot opens.
const first = hosts.slice(0, 4)
for (const id of first) mode(id, "hold")
writeFileSync(log, "")
const initial = skills.look()
await until(() => events().length >= 4)
const later = Promise.all([skills.look(), skills.look()])
store.remove("server", "three")
store.show("server", { ...store.get("server", "four")!, on: false })
store.show("server", { ...store.get("server", "five")!, load: { ...load, online: false } })
store.show("server", { ...store.get("server", "six")!, rented: { state: "leaving", instance: "six", made: 1 } })
writeFileSync(join(root, "go"), "")
await Promise.all([initial, later])
const starts = () => events().filter(e => e.kind === "start").map(e => e.id)
assert.deepEqual(starts().sort(), [...first, ...first].sort())

// Queue quick checks behind four busy hosts, edit a queued skill, then ask
// for a full snapshot. One call must suffice to return its new disk hash.
for (const id of hosts) add(id)
const controller = new AbortController()
skills.skillsTiming.tickMs = 50
const loop = skills.skillsLoop(controller.signal)
await skills.look()
const before = skill("three")!.hash
rmSync(join(root, "go"))
writeFileSync(log, "")
for (const id of first) mode(id, "hold")
skills.skillsTiming.quickMs = 0
await until(() => starts().length >= 4)
skills.skillsTiming.quickMs = 30_000
writeFileSync(file("three"), "Changed while queued\n")
const upgraded = skills.look()
writeFileSync(join(root, "go"), "")
await upgraded
controller.abort()
await loop
assert.equal(starts().filter(id => id === "three").length, 1)
assert.ok(skill("three")?.hash && skill("three")?.hash !== before)
assert.ok(starts().indexOf("three") < starts().lastIndexOf("slow"), "ready hosts must go before repeat turns")

// Aborting a background loop leaves its queued checks inert, and removing
// a host during a scan must prevent publication even if its id is reused.
rmSync(join(root, "go"))
writeFileSync(log, "")
const stopping = new AbortController()
const stopped = skills.skillsLoop(stopping.signal)
await until(() => starts().length >= 4)
stopping.abort()
await stopped
store.remove("server", "slow")
store.show("server", { id: "slow", ssh: "slow", on: true, load })
writeFileSync(join(root, "go"), "")
await until(() => events().filter(e => e.kind === "end").length === 4)
await Bun.sleep(150)
assert.deepEqual(starts().sort(), [...first].sort())
assert.equal(server("slow").at, undefined)
assert.equal(rentalCalls, 0)
assert.equal(wanted.has("sleep"), false)
console.log("Recovered all hosts, retained queued edits, skipped removed, disabled, offline and leaving hosts, 0 sleeping rental calls.")
