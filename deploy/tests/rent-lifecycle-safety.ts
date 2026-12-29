/**
 * Isolated lifecycle safety checks for Agent 37. No live provider, account or
 * credentials: each scenario runs in its own throwaway process against a
 * loopback fake provider, then the parent reports every failure at once.
 */
import type { KeptTask } from "../../src/engine/kept.ts"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "../..")
const scenarios = ["api-malformed", "partial-list", "protected-retire", "leaving-conflict", "malformed-billing", "delete-accepted", "protected-persist"]

if (!process.env.RENT_SAFETY_SCENARIO) {
  let failed = 0
  for (const scenario of scenarios) {
    const dir = mkdtempSync(join(tmpdir(), `ichor-rent-safety-${scenario}-`))
    const home = join(dir, "home")
    mkdirSync(join(home, ".config"), { recursive: true })
    mkdirSync(join(dir, "ichor"), { recursive: true })
    mkdirSync(join(dir, "t3"), { recursive: true })
    const child = Bun.spawnSync([process.execPath, import.meta.path], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH!,
        HOME: home,
        TMPDIR: dir,
        ICHOR_HOME: join(dir, "ichor"),
        T3CODE_HOME: join(dir, "t3"),
        ICHOR_TEST: "1",
        RENT_SAFETY_SCENARIO: scenario,
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const out = child.stdout.toString().trim(), err = child.stderr.toString().trim()
    if (child.exitCode === 0) {
      console.log(`PASS ${scenario}: ${out.split("\n").at(-1) ?? "ok"}`)
    } else {
      failed++
      console.error(`FAIL ${scenario} (exit ${child.exitCode})\n${[out, err].filter(Boolean).join("\n").slice(-2_000)}`)
    }
    rmSync(dir, { recursive: true, force: true })
  }
  if (failed) {
    console.error(`\n${failed} of ${scenarios.length} rental lifecycle safety scenarios failed.`)
    process.exit(1)
  }
  console.log(`All ${scenarios.length} rental lifecycle safety scenarios passed.`)
  process.exit(0)
}

const scenario = process.env.RENT_SAFETY_SCENARIO!
const need = (ok: unknown, what: string) => assert.ok(ok, what)
const until = async (what: string, ok: () => unknown, ms = 5_000) => {
  for (const end = Date.now() + ms; !ok(); await Bun.sleep(10)) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
  }
}
let code = 0
let stop: (() => void) | undefined
try {
  if (["api-malformed", "partial-list", "protected-retire", "leaving-conflict", "malformed-billing", "delete-accepted", "protected-persist"].includes(scenario)) {
    let instances: any[] = []
    let listCalls = 0, createCalls = 0, usageCalls = 0
    const deletes: string[] = []
    let deleteMode = "normal"
    let listBody: () => unknown = () => ({ data: instances })
    let billingBody: () => unknown = () => ({ balance_usd: 25, past_due: false, memory_limit_gb: 100 })
    let usageBody: () => unknown = () => ({ instances: [] })
    const away = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(r) {
        const u = new URL(r.url)
        if (u.pathname.endsWith("/info/refs")) return new Response("ok")
        if (u.pathname.endsWith("/exec")) return Response.json({ exit_code: 0, stdout: "", stderr: "" })
        if (u.pathname === "/v1/instances" && r.method === "GET") { listCalls++; return Response.json(listBody()) }
        if (u.pathname === "/v1/billing") return Response.json(billingBody())
        if (u.pathname === "/v1/usage") { usageCalls++; return Response.json(usageBody()) }
        if (u.pathname === "/v1/instances" && r.method === "POST") {
          createCalls++
          const b = await r.json() as any
          const made = { ...b, id: `new-${createCalls}`, status: "running" }
          instances.push(made)
          return Response.json(made)
        }
        const m = /^\/v1\/instances\/([^/]+)(?:\/(start|sleep))?$/.exec(u.pathname)
        if (m) {
          const id = decodeURIComponent(m[1]!)
          const i = instances.find(x => x.id === id)
          if (r.method === "DELETE") {
            deletes.push(id)
            if (deleteMode === "accepted") return Response.json({ id, status: "deleting" }, { status: 202 })
            if (deleteMode === "gone" || !i) {
              instances = instances.filter(x => x.id !== id)
              return Response.json({ error: "not_found" }, { status: 404 })
            }
            instances = instances.filter(x => x.id !== id)
            return new Response(null, { status: 204 })
          }
          if (!i) return Response.json({ error: "not_found" }, { status: 404 })
          if (m[2] === "start") { i.status = "running"; return Response.json(i) }
          if (m[2] === "sleep") { i.status = "sleeping"; return Response.json(i) }
          return Response.json(i)
        }
        return Response.json({ error: "not_found" }, { status: 404 })
      },
    })
    stop = () => away.stop(true)
    const at = `http://127.0.0.1:${away.port}`
    Object.assign(process.env, {
      ICHOR_ORIGIN: "https://ichor.example.test", AGENT37_URL: `${at}/v1`, AGENT37_EXEC_URL: `${at}/x`,
      AGENT37_KEY: "isolated-test-key", MODEL_URL: at, MODEL_KEY: "m", GITHUB_TOKEN: "g", ICHOR_GITHUB_URL: at,
    })
    const store = await import("../../src/store.ts")
    if (scenario === "protected-persist") {
      const { mock } = await import("bun:test")
      mock.module("../../src/store.ts", () => ({ ...store, confirmRepairWrites: async () => false }))
    }
    const servers = await import("../../src/servers.ts")
    const elastic = await import("../../src/elastic.ts")
    await store.openStore()
    const models = { god: "", leader: "", party: "", judge: "", helper: "" }
    const p = store.save("project", { id: "p", name: "P", url: "https://github.com/o/p", branch: "main", rule: "any", servers: [], push: "ask", models })
    const rent = (x: Record<string, unknown> = {}) => store.save("settings", { id: "main", rent: { ...elastic.defaults, on: true, day_usd: 90, month_usd: 900, idle_min: 10, delete_days: 3, ...x } })
    const ac = new AbortController()
    let running: Promise<void> | undefined
    const loop = (opts: Record<string, number> = {}) => running = elastic.runElastic({ tickMs: 10, patienceMs: 20, retryMs: 50, lookMs: 0, settleMs: 0, ...opts, signal: ac.signal })
    const size = { type: "performance" as const, cpu: 8, memory_gb: 32, disk_gb: 40 }
    const machine = (id: string, instance: string, state: "awake" | "asleep" | "leaving", extra: Record<string, unknown> = {}) =>
      store.save("server", { id, ssh: null, on: state === "awake", rented: { instance, state, made: Date.now() - 60_000, idle_since: Date.now() - 60_000, project: p.id, size, from: "agent37-base", shop: true, ...extra } })
    try {
      if (scenario === "api-malformed") {
        const orders = await import("../../src/rent-orders.ts")
        const keys = await import("../../src/rent-keys.ts")
        for (const bad of [{}, { balance_usd: "NaN", past_due: false }, { balance_usd: 25, past_due: false, memory_limit_gb: "many" }]) {
          billingBody = () => bad
          const answer = await orders.setRentKey({ project: p.id, key: "isolated-test-key" })
          need(!answer.rentKey.ok && answer.rentKey.why === "Agent 37 does not answer right now. Nothing was saved.", `A malformed billing reply was accepted as a key: ${JSON.stringify(answer)}`)
          need(!keys.keyNow(p.id).own, "A malformed billing reply saved a workspace key")
        }
        billingBody = () => ({ balance_usd: 25, past_due: false, memory_limit_gb: 100 })
        const awake = machine("rent-mal", "i-mal", "awake")
        instances.push({ id: "i-mal", status: "running", metadata: { ichor: "ichor-rent", server: awake.id }, resources: { cpu: 8, memory: 32, disk: 40 } })
        store.save("quest", { id: "q-mal", n: 5, project: p.id, title: "Malformed API", goal: "", state: "working", round: 1, at: Date.now() - 5000 } as never)
        store.save("task", { id: "t-mal", quest: "q-mal", n: 1, title: "Build", brief: "", state: "running", after: [], tries: 1,
          run: { server: awake.id, thread: "th-mal", link: "", model: "claudeAgent/x", started: Date.now() - 1000 } } as never)
        rent({ day_usd: 1, month_usd: 1 })
        listBody = () => ({ data: [{}] })
        void loop({ lookMs: 0 })
        await until("malformed list request", () => listCalls > 0)
        await Bun.sleep(80)
        need(store.get("server", awake.id)?.rented?.instance === "i-mal", "A malformed list entry removed a live machine")
        listBody = () => ({ data: instances })
        usageBody = () => ({ instances: [{ id: "i-mal", total_micros: "not-a-number" }] })
        const before = usageCalls
        await until("malformed usage request", () => usageCalls > before)
        await Bun.sleep(80)
        const state = store.get("settings", "main")?.rent_state
        need(state && Number.isFinite(state.day_usd) && Number.isFinite(state.month_usd) && state.day_usd >= 0 && state.month_usd >= 0,
          `Malformed usage poisoned the spend count: ${JSON.stringify(state)}`)
        need(store.get("server", awake.id)?.rented?.instance === "i-mal", "Malformed usage changed the tracked machine")
        console.log("Malformed billing, list and usage replies neither saved a key, removed a machine nor poisoned spend counts.")
      } else if (scenario === "partial-list") {
        rent()
        const awake = machine("rent-awake", "i-awake", "awake")
        instances.push({ id: "i-awake", status: "running", metadata: { ichor: "ichor-rent", server: awake.id }, resources: { cpu: 8, memory: 32, disk: 40 } })
        store.save("quest", { id: "q-live", n: 1, project: p.id, title: "Live", goal: "", state: "working", round: 1, at: Date.now() } as never)
        store.save("task", { id: "t-live", quest: "q-live", n: 1, title: "Build", brief: "", state: "running", after: [], tries: 1,
          run: { server: awake.id, thread: "th-live", link: "", model: "claudeAgent/x", started: Date.now() - 1000 } } as never)
        const heldAt = Date.now() - 120_000
        const held = store.save("server", { id: "rent-held", ssh: null, on: false,
          rented: { instance: "i-held", state: "asleep", made: heldAt, idle_since: Date.now() - 120_000, project: p.id, size, from: "agent37-base" } })
        instances.push({ id: "i-held", status: "sleeping", metadata: { ichor: "ichor-rent", server: held.id }, resources: { cpu: 8, memory: 32, disk: 40 } })
        store.save("quest", { id: "q-held", n: 2, project: p.id, title: "Held", goal: "", state: "delivered", round: 1, at: Date.now() - 1000 } as never)
        store.save("task", { id: "t-held", quest: "q-held", n: 1, title: "Done", brief: "", state: "done", after: [], tries: 1,
          run: { server: held.id, thread: "th-held", branch: "ichor/q2-1-abcde", link: "", model: "claudeAgent/x", started: heldAt, ended: heldAt + 10 },
          parked: { thread: "th-held", branch: "ichor/q2-1-abcde" }, retainedRental: { instance: "i-held", made: heldAt },
          commit: "a".repeat(40), proved: "a".repeat(40) } as never)
        // A valid but incomplete list: neither live machine is present. A later malformed
        // entry must not be trusted either.
        listBody = () => ({ data: [] })
        void loop({ lookMs: 0 })
        await until("provider list request", () => listCalls > 0)
        await Bun.sleep(80)
        need(store.get("server", awake.id)?.rented?.instance === "i-awake", "A partial list removed an awake machine with running work")
        need(store.get("server", held.id)?.rented?.instance === "i-held", "A partial list removed a held sleeping disk")
        need(store.get("task", "t-live")?.state === "running" && (store.get("task", "t-held") as KeptTask | undefined)?.retainedRental, "Protected work changed after a partial list")
        listBody = () => ({ data: [{}] })
        const before = listCalls
        await until("malformed list request", () => listCalls > before)
        await Bun.sleep(80)
        need(store.get("server", awake.id) && store.get("server", held.id), "A malformed list removed a tracked machine")
        need(!deletes.length, "A partial or malformed list deleted a provider machine")
        console.log("Partial and malformed lists kept live work and protected disks untouched.")
      } else if (scenario === "protected-retire") {
        rent({ delete_days: 0 })
        const guarded = machine("rent-protected", "i-protected", "asleep", { idle_since: Date.now() - 60_000 })
        const plain = machine("rent-plain", "i-plain", "asleep", { idle_since: Date.now() - 60_000 })
        instances = [
          { id: "i-protected", status: "sleeping", metadata: { ichor: "ichor-rent", server: guarded.id }, resources: { cpu: 8, memory: 32, disk: 40 } },
          { id: "i-plain", status: "sleeping", metadata: { ichor: "ichor-rent", server: plain.id }, resources: { cpu: 8, memory: 32, disk: 40 } },
        ]
        // A quest waiting for the owner keeps its thread on this machine. It is not
        // busy evidence for sleeping, but retiring its disk would strand the thread.
        store.save("quest", { id: "q-wait", n: 3, project: p.id, title: "Waiting", goal: "", state: "asking", round: 1, at: Date.now() - 5000,
          leader: { server: guarded.id, thread: "leader-wait", link: "", model: "claudeAgent/x", started: Date.now() - 4000 }, questions: [] } as never)
        void loop({ lookMs: 0 })
        await until("retired plain machine deleted", () => !store.get("server", plain.id) && deletes.includes("i-plain"))
        await Bun.sleep(80)
        need(store.get("server", guarded.id)?.rented?.instance === "i-protected", "An owner-waiting thread lost its retired rental disk")
        need(!deletes.includes("i-protected"), "The provider was asked to delete a rental still used by a waiting thread")
        console.log("An owner-waiting thread protected its retired disk while an unrelated idle machine was deleted.")
      } else if (scenario === "leaving-conflict") {
        rent({ delete_days: 0 })
        const blocked = machine("rent-leaving", "i-leaving", "leaving", { on: false, idle_since: Date.now() - 60_000 })
        const next = machine("rent-next", "i-next", "asleep", { idle_since: Date.now() - 60_000 })
        instances = [
          { id: "i-leaving", status: "sleeping", metadata: { ichor: "ichor-rent", server: blocked.id }, resources: { cpu: 8, memory: 32, disk: 40 } },
          { id: "i-next", status: "sleeping", metadata: { ichor: "ichor-rent", server: next.id }, resources: { cpu: 8, memory: 32, disk: 40 } },
        ]
        store.save("quest", { id: "q-open", n: 4, project: p.id, title: "Question", goal: "", state: "working", round: 1, at: Date.now() - 5000,
          questions: [{ id: "ask-1", n: 1, who: "leader", thread: "th-open", server: blocked.id, at: Date.now() - 1000, parts: [{ text: "Which?", choices: ["A"] }], about: "other", kind: "asked", state: "open" }] } as never)
        void loop({ lookMs: 0 })
        await until("next retired machine deleted", () => !store.get("server", next.id) && deletes.includes("i-next"))
        await Bun.sleep(80)
        need(store.get("server", blocked.id)?.rented?.state === "leaving", "A protected leaving machine was removed")
        need(!deletes.includes("i-leaving"), "A leaving machine with an open question was deleted")
        console.log("A protected leaving machine stayed while another retired machine was still removed.")
      } else if (scenario === "malformed-billing") {
        rent()
        store.save("server", { id: "own", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 1, load1: 4, freeGb: 1, totalGb: 8, diskGb: 50 } })
        billingBody = () => ({})
        servers.place(p, undefined, "claudeAgent/x")
        void loop({ lookMs: 1_000_000 })
        await Bun.sleep(250)
        need(createCalls === 0, "A malformed billing reply allowed a machine to be ordered")
        need(!store.all("server").some(s => s.rented), "A malformed billing reply created a rental document")
        console.log("A malformed billing reply blocked ordering before any machine was created.")
      } else if (scenario === "delete-accepted") {
        rent({ delete_days: 0 })
        const old = machine("rent-accepted", "i-accepted", "asleep", { idle_since: Date.now() - 60_000 })
        instances = [{ id: "i-accepted", status: "sleeping", metadata: { ichor: "ichor-rent", server: old.id }, resources: { cpu: 8, memory: 32, disk: 40 } }]
        deleteMode = "accepted"
        void loop({ lookMs: 0 })
        await until("provider received accepted delete", () => deletes.includes("i-accepted"))
        await Bun.sleep(80)
        need(store.get("server", old.id)?.rented?.state === "leaving", "An accepted (202) deletion removed the server document before confirmation")
        deleteMode = "gone"
        await until("confirmed absent deletion removed the document", () => !store.get("server", old.id), 3_000)
        console.log("An accepted deletion kept the server document until the provider confirmed removal.")
      } else if (scenario === "protected-persist") {
        rent({ delete_days: 0 })
        const sealed = machine("rent-sealed", "i-sealed", "asleep", { idle_since: Date.now() - 60_000, sleepCycle: "cycle-1", sleepProof: ["x"] })
        instances = [{ id: "i-sealed", status: "sleeping", metadata: { ichor: "ichor-rent", server: sealed.id }, resources: { cpu: 8, memory: 32, disk: 40 } }]
        void loop({ lookMs: 0 })
        await until("storage check reached", () => store.get("server", sealed.id)?.rented?.state === "leaving", 3_000)
        await Bun.sleep(80)
        need(store.get("server", sealed.id)?.rented?.state === "leaving", "A protected repair cycle was deleted without durable evidence")
        need(!deletes.includes("i-sealed"), "The provider deleted a rental before its protected receipt was persisted")
        console.log("An unconfirmed protected repair receipt blocked deletion after the storage check failed.")
      }
    } finally {
      ac.abort()
      if (running) await Promise.race([running, Bun.sleep(100)])
    }
  } else {
    throw new Error(`Unknown scenario: ${scenario}`)
  }
} catch (e) {
  console.error(e instanceof Error ? e.stack : String(e))
  code = 1
} finally {
  stop?.()
  process.exit(code)
}
