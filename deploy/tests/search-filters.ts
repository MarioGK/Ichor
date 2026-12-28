import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { Proof, Quest } from "../../src/types.ts"

const tmp = mkdtempSync("/tmp/ichor-search-filters-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = process.env.ICHOR_TEST = "1"

try {
  const { save, savePeople } = await import("../../src/store.ts")
  const { orders } = await import("../../src/orders/say.ts")
  const from = +new Date(2026, 11, 14), until = +new Date(2026, 11, 21)
  const now = new Date(2026, 11, 23, 12)
  const phrase = "my delivered quests last week with screenshots"
  const filters = { owner: "mine", state: "delivered", range: { from, until }, screenshots: true }
  const fixed = { text: "", filters }
  const reader = (id: string): Me => ({ id, owner: id === "owner", session: "session-" + id })
  const a = reader("alice"), b = reader("bruno"), owner = reader("owner")
  for (const me of [a, b, owner]) {
    save("user", { id: me.id, name: me.id, email: me.id + "@example.com", role: me.owner ? "owner" : "guest", at: from - 10000 })
  }
  for (const id of ["shared", "restricted", "archived"]) {
    const model = "claudeAgent/claude-opus-5-6:medium"
    save("project", { id, name: id, url: "https://example.com/" + id, branch: "main", rule: "any",
      servers: [], push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model },
      archived: id === "archived" ? until : undefined })
    savePeople(id, id === "restricted" ? [a.id] : [a.id, b.id], [])
  }
  const proof: Proof = { id: "only-proof", state: "ok", what: { picture: "proof-detail" }, shot: "proof-image" }
  let n = 0
  function post(id: string, by?: string, patch: Partial<Quest> = {}) {
    const project = patch.project ?? "shared", at = patch.at ?? from - 100
    const note = "wish-" + id
    if (by) save("message", { id: note, project, by, from: "you", at: at - 1, text: "Original request",
      ...(id === "concealed" && { todoOnly: true, text: "hidden-source" }) })
    return save("quest", { id, n: ++n, project, at, title: "Release " + id, goal: "Café " + id,
      round: 0, state: "delivered", ended: from, notes: by ? [note] : [],
      shots: [{ id: "image-" + id, what: "shot-detail", by: "builder" }], ...patch })
  }
  const first = post("start", a.id)
  post("last", b.id, { ended: until - 1, shots: [], proofs: [proof] })
  post("linked", a.id, { shots: [] })
  post("before", a.id, { ended: from - 1 })
  post("after", b.id, { at: from, ended: until })
  post("undated", a.id, { at: from, ended: undefined })
  post("active", a.id, { state: "working", at: from, ended: until })
  post("stopped", b.id, { state: "stopped", at: from - 1, ended: from })
  post("plain", a.id, { shots: [], proofs: [{ ...proof, shot: undefined }] })
  for (const quest of ["linked", "plain"]) {
    save("task", { id: "task-" + quest, quest, n: 1, title: "Café", brief: "Café", done_means: "Ready",
      after: [], state: "done", tries: 1, proofs: [proof], role: quest === "plain" ? "scout" : undefined })
  }
  post("unknown", undefined, { by: a.id, events: [
    { what: "posted", who: a.id, at: from - 100 }, { what: "added", who: b.id, at: from, direct: true },
  ] })
  post("concealed", b.id)
  post("private-id", a.id, { project: "restricted", title: "private-title", goal: "private-text", shots: [],
    proofs: [{ ...proof, shot: "private-proof" }] })
  post("archived-id", b.id, { project: "archived" })

  let ask = 0
  function check(me: Me, label: string, request: Record<string, unknown>, expected: string[], project?: string) {
    const reply = orders.search({ ask: ++ask, project, ...request }, me)
    const hits = reply.found.hits
    const actual = hits.map(h => h.id).sort()
    console.log(me.id, label, "expected", [...expected].sort(), "actual", actual)
    assert.deepEqual(actual, [...expected].sort())
    assert.equal(reply.found.ask, ask)
    assert.deepEqual(Object.keys(reply), ["found"])
    assert.deepEqual(Object.keys(reply.found).sort(), ["ask", "hits"])
    assert.ok(hits.every(h => h.kind === "quest"))
    const wire = JSON.stringify(reply)
    assert.doesNotMatch(wire, /hidden-source|proof-detail|proof-image|shot-detail|private-proof|"count"|"total"/)
    if (!me.owner) assert.doesNotMatch(wire, /archived/)
    if (!expected.includes("private-id")) assert.doesNotMatch(wire, /restricted|private-/)
    return hits
  }

  // The before run copies only this file. Exercise the old order before importing the parser.
  const mine = ["start", "linked"], theirs = ["last"]
  check(a, phrase, fixed, mine, "shared")
  check(b, phrase, fixed, theirs, "shared")
  const { parseQuestSearch } = await import("../../src/search-language.ts")
  const parsed = parseQuestSearch(phrase, now)
  assert.deepEqual(parsed, fixed)
  assert.ok(parsed)
  for (const me of [a, b]) {
    const alice = me === a
    const own = alice ? mine : theirs
    const scoped = (label: string, f: object, ids: string[]) => check(me, label, { text: "", filters: f }, ids, "shared")
    check(me, "parsed", parsed, own, "shared")
    check(me, "all accessible", parsed, alice ? [...own, "private-id"] : own)
    scoped("others", { ...filters, owner: "others" }, alice ? theirs : mine)
    scoped("any requester", { state: filters.state, range: filters.range, screenshots: true },
      [...mine, ...theirs, "unknown", "concealed"])
    scoped("state removed, posted in range", { owner: "mine", range: filters.range, screenshots: true },
      alice ? ["active", "undated"] : ["after"])
    scoped("any date", { owner: "mine", state: "delivered", screenshots: true },
      alice ? [...mine, "before", "undated"] : [...theirs, "after"])
    scoped("without screenshots", { ...filters, screenshots: false }, alice ? ["plain"] : [])
    scoped("any screenshots", { owner: "mine", state: "delivered", range: filters.range }, alice ? [...mine, "plain"] : theirs)
    scoped("posted in range", { state: "working", range: filters.range }, ["active"])
    scoped("stopped outside range", { state: "stopped", range: filters.range }, [])
    check(me, "archived", { text: "", filters: { screenshots: true } }, [], "archived")
    check(me, "restricted", { text: "", filters: { screenshots: true } }, alice ? ["private-id"] : [], "restricted")
    check(me, "forged identity", { ...fixed, by: "owner", user: "owner", id: "owner" }, own, "shared")
    for (const bad of [null, {}, [], { owner: a.id }, { ...filters, by: b.id }, { screenshots: 1 },
      { state: "bogus" }, { range: { from: until, until: from } }, { ...filters, project: "restricted" }]) {
      assert.throws(() => orders.search({ ask, text: "Café", filters: bad }, me), /Invalid quest filters/)
    }
    for (const request of [{ text: "" }, { ...fixed, text: "x".repeat(201) }, { ...fixed, project: "/" }]) {
      assert.throws(() => orders.search({ ask, ...request }, me))
    }
  }
  check(a, "quest number", { ...fixed, text: "q" + first.n }, ["start"], "shared")
  const marked = check(a, "residual", { ...fixed, text: "cafe start" }, ["start"], "shared")
  assert.ok(marked[0]!.marks.length)
  post("global", owner.id)
  check(owner, "owner attribution", fixed, ["global"])
  savePeople("restricted", [], [])
  check(a, "revoked scope", fixed, [], "restricted")
  check(a, "revoked globally", fixed, mine)
  savePeople("shared", [b.id], [])
  check(a, "revoked membership", fixed, [])
  check(b, "former requester hidden", { ...fixed, filters: { ...filters, owner: "others" } }, ["global"])

  // More recent nonmatches must never displace eligible hits, even across a bucket trim.
  for (let i = 0; i < 260; i++) post("skip-" + i, b.id, { at: until + i, ended: until + i })
  const eligible = Array.from({ length: 41 }, (_, i) =>
    post("limit-" + i, b.id, { at: from + i, ended: from + i }).id)
  const capped = check(b, "filter before limit", fixed, eligible.slice(1))
  assert.deepEqual(capped.map(h => h.id), eligible.slice(1).reverse())
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
