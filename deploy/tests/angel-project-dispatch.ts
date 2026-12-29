/** Run the real picker, placement, repository preparation, thread recovery and start against an isolated fleet. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-angel-dispatch-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { agent } = await import("../../src/engine/threads.ts")
  const { byAgent, crowd } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const { limited, spent } = await import("../../src/models.ts")
  const astra = "codex/gpt-6.3-astra:medium"
  const proxy = "antigravity/gemini-4-hydrogen:medium"
  const third = "codex/other:medium"
  const p: Project = {
    id: "isolated", name: "Ichor", url: "https://example.invalid/repo", branch: "main", push: "ask",
    rule: "any", servers: [], fallback: "auto", allowed: { judge: [proxy, third] },
    models: { god: astra, leader: astra, party: astra, judge: astra, helper: astra },
  }
  save("project", p)
  const at = Date.now()
  const first = "a37-bde7bd", second = "a37-d0cd3b", own = "beta-gods"
  const fleet = [first, second, own]
  for (const id of fleet) {
    save("server", {
      id, on: true, ssh: id === own ? own : "fake.invalid",
      ...(id === own && { only: "gods" as const, proxied: true as const }),
      load: { at, online: true, cores: 8, load1: id === first ? 2 : 0, freeGb: 16, totalGb: 16, diskGb: 50 },
      ...(id !== own && { rented: { instance: id, project: p.id, made: at, state: "awake", shop: true,
        answers: { "codex/gpt-6.3-astra": at, "antigravity/gemini-4-hydrogen": at, "codex/other": at, "antigravity/gemini-4-neon": at } } }),
    })
  }
  const quest = "review"
  save("quest", { id: quest, n: 14, project: p.id, title: "Questions", goal: "Review", state: "judging", round: 1, at })
  const start = { title: "[Q14][ANGEL R1] Questions", base: "origin/main", branch: "review-1", message: () => "Review" }
  const calls: string[] = [], starts: string[] = [], successes: string[] = []
  const disabled = new Set<string>()
  let missing = "", late = "", unresolved = "", recovered = false
  const ok = (out = "") => ({ ok: true, out, err: "" })
  const grouped: string[] = []
  byAgent.run = async (s, script, env, input) => {
    if (script.includes("t3_thread_group")) {
      const req = JSON.parse(String(input))
      grouped.push([s.id, env.ID, req.threadId, req.group.name].join("/"))
      return ok('@ichor-mcp-ok {"ok":true}')
    }
    if (env.INSTANCE) {
      calls.push(`check ${s.id} ${env.ID} ${env.INSTANCE}`)
      if (s.id === missing || s.id === unresolved) return ok("unknown")
      return ok(disabled.has(s.id) || env.INSTANCE === "opencode" ? "disabled" : "enabled")
    }
    if (script.includes("git clone")) {
      calls.push("ready " + s.id)
      if (s.id === missing && !env.KNOWN) missing = ""
      return ok()
    }
    if (script.includes("thread list")) return ok(JSON.stringify(recovered ? [{ threadId: "existing", title: start.title }] : []))
    if (script.includes("thread show")) return ok(JSON.stringify({ thread: { link: "fake-link", branch: start.branch } }))
    if (script.includes("thread configure")) return ok(JSON.stringify({ instanceId: "codex", model: "gpt-6.3-astra" }))
    if (script.includes("thread start")) {
      starts.push(`${s.id} ${env.PROVIDER}/${env.MODEL}:${env.OPT_VAL}`)
      if (late === s.id) return { ok: false, out: "", err: `Provider instance "${env.PROVIDER}" is disabled for project ed11a714-c74e-4323-b89a-6db228fdb295.` }
      successes.push(s.id)
      return ok(JSON.stringify({ threadId: "eligible-" + s.id }))
    }
    throw Error("Unexpected transport command " + script)
  }
  const run = async (configured = p, model?: string) => {
    starts.length = successes.length = calls.length = 0
    // Dispatch must re-read the saved choices even if the caller still has the original project.
    save("project", structuredClone(configured))
    const result = await agent(p, "judge", quest, { ...start, model, effort: "medium" })
    for (const id of fleet) {
      assert.equal(crowd(id).agents, 0, "Reservation leaked on " + id)
      assert.ok(!get("server", id)?.ill?.[p.id])
    }
    assert.deepEqual(get("project", p.id), configured)
    return result
  }
  const only = (...servers: string[]): Project => ({ ...p, rule: "only", servers })
  const waiting = async (why: RegExp, project = p) => {
    const result = await run(project)
    assert.ok("wait" in result && result.cause === "room" && !result.owner)
    assert.match(result.wait, /Angel/)
    assert.match(result.wait, why)
    assert.doesNotMatch(result.wait, /limit/i)
    assert.deepEqual(starts, [])
    assert.equal(limited.size, 0)
    console.log(result.wait)
  }

  // Neither a workspace restriction nor a positive worker probe can move a review off beta.
  for (const judge of [proxy, "antigravity/gemini-4-neon:medium"]) {
    await waiting(/Enable the selected provider/, { ...only(first, second), models: { ...p.models, judge } })
    assert.deepEqual(calls, [`check ${own} isolated opencode`])
  }
  const success = await run()
  assert.ok("thread" in success && success.server === own && success.thread === "eligible-beta-gods" && success.model === astra)
  assert.deepEqual(starts, [`${own} ${astra}`])
  assert.deepEqual(successes, [own])
  console.log(success.server, success.model, success.thread)

  const server = get("server", own)!
  save("server", { ...server, load: { ...server.load!, freeGb: 0 } })
  await waiting(/full/i)
  save("server", server)
  unresolved = first
  const confirmed = await run()
  assert.ok("thread" in confirmed && confirmed.server === own)
  assert.ok(!calls.includes("ready " + first))
  unresolved = own
  await waiting(/confirm provider access/)
  assert.deepEqual(calls.filter(c => c.startsWith("check beta-gods")), Array(2).fill(`check beta-gods isolated codex`))
  unresolved = ""
  missing = own
  const prepared = await run(only(own))
  assert.ok("thread" in prepared)
  assert.deepEqual(calls.slice(0, 3), [`check beta-gods isolated codex`, "ready beta-gods", `check beta-gods isolated codex`])

  recovered = true
  const existing = await run()
  assert.ok("thread" in existing && existing.thread === "existing")
  assert.deepEqual(starts, [])
  assert.deepEqual(grouped.slice(0, 1), ["beta-gods/isolated/eligible-beta-gods/#14 Questions"])
  assert.equal(grouped.at(-1), "beta-gods/isolated/existing/#14 Questions")
  console.log("New and recovered reviews", grouped)
  recovered = false

  save("quest", { id: quest, n: 14, project: p.id, title: "Questions", goal: "Review", state: "judging",
    round: 1, at, small: true, own: { judge: "codex/gpt-6.3-astra:high" } })
  disabled.add(own)
  await waiting(/Enable the selected provider/)
  disabled.delete(own)
  const small = await run(p, proxy)
  assert.ok("thread" in small && small.server === own && small.model === astra && small.picked === "codex/gpt-6.3-astra:high")
  assert.deepEqual(starts, [`${own} ${astra}`])
  assert.equal(limited.size, 0)

  spent(astra, "usage limit")
  const ask = await run({ ...p, fallback: "ask" })
  assert.ok("wait" in ask && ask.owner)
  assert.deepEqual(starts, [])
  const fallback = await run()
  assert.ok("thread" in fallback && fallback.model === third)
  assert.ok(calls.includes(`check ${own} isolated opencode`))
  assert.deepEqual(starts, [`${own} ${third}`])
  assert.deepEqual([...limited.keys()], ["codex/gpt-6.3-astra"])
  // A late refusal is remembered without trying workers or recording a model limit.
  late = own
  const refused = await run()
  assert.ok("wait" in refused && refused.cause === "room")
  assert.deepEqual(starts, [`${own} ${third}`])
  late = ""
  const retry = await run()
  assert.ok("wait" in retry)
  assert.deepEqual(starts, [])
  assert.deepEqual([...limited.keys()], ["codex/gpt-6.3-astra"])
  console.log("Only a real limit permits fallback. Disabled alternatives are skipped.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
