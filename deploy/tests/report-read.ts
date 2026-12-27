/** Exercise the page handler against isolated documents and real session cookies, without a listener. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MAX_CITE_CHARS } from "../../src/cite.ts"
import type { Quest, Task } from "../../src/types.ts"
import { project } from "../made-up.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-report-"))
const origin = "http://ichor.test"
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_ORIGIN: origin, ICHOR_OWNER: "owner@example.test", TS_KEY: "" })

try {
  const { get, save, listen } = await import("../../src/store.ts")
  const { sha } = await import("../../src/auth.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { removePerson } = await import("../../src/access.ts")
  const { bodyRef } = await import("../../src/report-preview.ts")
  const { readReport } = await import("../../src/report-read.ts")
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  for (const id of ["owner", "member", "outsider"]) {
    const hash = sha(id)
    sessions.set(hash, { hash, user: id, email: id + "@example.test", via: "ts", until: Date.now() + 600_000 })
  }

  async function ask(input: unknown, who = "owner", status = 200, from = origin) {
    const r = new Request(origin + "/report", {
      method: "POST", headers: { origin: from, "content-type": "application/json", ...(who && { cookie: "ichor=" + who }) },
      body: typeof input === "string" ? input : JSON.stringify(input),
    })
    const res = await readReport(r, r.headers.get("origin") === origin)
    assert.equal(res.status, status)
    assert.equal(res.headers.get("cache-control"), "private, no-store")
    if (status === 200) return res.json()
    assert.equal(await res.text(), "")
  }

  const hidden = "Nightfall at 10.1.2.3"
  const visible = (text: string) => text.replace(hidden, "another God at (a server)")
  function full(label: string) {
    const end = "\nLast **words** of " + label
    return (label + " " + hidden + "\n").padEnd(20_000 - end.length, "detail ") + end
  }
  const body = (text: string) => ({ text, ref: bodyRef(text) })
  const answer = full("answer")
  const parts = ["east", "west"].map(label => ({ title: "Same title", text: full(label) }))
  const note = full("scout")
  const quest = "review"
  const q: Quest = { id: quest, project: project.id, n: 1, title: "Review", goal: "Read it", state: "working", round: 1, at: 1 }
  const scout: Task = { id: "scout", quest, n: 1, title: "Look", brief: "Read", role: "scout", state: "done", tries: 1, after: [], summary: note }
  save("project", { ...project, members: ["member"] })
  save("project", { ...project, id: "private", name: "Nightfall", url: "https://example.test/nightfall.git", members: ["outsider"] })
  save("quest", q)
  save("quest", { ...q, id: "other", n: 2 })
  save("task", scout)
  save("task", { ...scout, id: "foreign", quest: "other" })
  save("task", { ...scout, id: "builder", role: "builder" })

  const a = { quest, source: "answer", ref: bodyRef(answer) }
  const t = { quest, source: "task", task: scout.id, ref: bodyRef(note) }
  const cite = (text: string) => ({ quest, source: "cite", text })
  await ask(a, "owner", 404)
  assert.deepEqual(await ask(t), body(note))
  assert.deepEqual(await ask({ ...t, ref: bodyRef(visible(note)) }, "member"), body(visible(note)))

  const report = { short: "Summary", text: answer, parts, suggests: [] }
  const original = structuredClone({ report, scout })
  save("quest", { ...q, state: "delivered", report })
  let writes = 0
  const off = listen(() => { writes++ })
  for (const who of ["owner", "member"]) {
    const show = (text: string) => who === "owner" ? text : visible(text)
    const expected = body(show(answer))
    assert.deepEqual(await ask({ ...a, ref: expected.ref }, who), expected)
    assert.deepEqual(await ask(cite("Last words of answer"), who), { ...expected, source: "answer" })
    for (const [index, part] of parts.entries()) {
      const expected = body(show(part.text))
      assert.deepEqual(await ask({ quest, source: "part", index, ref: expected.ref }, who), expected)
      const passage = index ? "Last words of west" : "Last words of east"
      assert.deepEqual(await ask(cite(passage), who), { ...expected, source: "part", index })
    }
  }
  await ask(cite(hidden), "member", 404)
  await ask(cite("Last words of scout"), "owner", 404)
  await ask(a, "member", 409)
  await ask({ ...a, source: "part", index: 2 }, "owner", 404)
  for (const task of ["foreign", "builder", "missing"]) await ask({ ...t, task }, "owner", 404)
  for (const input of [a, t, cite("Last words of west")]) {
    await ask(input, "", 401)
    await ask(input, "owner", 403, "http://elsewhere.test")
    await ask(input, "outsider", 404)
    await ask({ ...input, quest: "missing" }, "owner", 404)
  }
  for (const input of [
    "{", null, [], {}, { ...a, quest: 1 }, { ...a, ref: "" }, { ...a, source: "unknown" },
    { ...a, index: 0 }, { ...a, task: scout.id }, { ...t, index: 0 }, { ...t, task: 1 },
    { ...a, source: "task" }, { ...a, source: "part" }, { ...a, source: "part", index: 0, task: scout.id },
    ...[-1, 0.5, "0", null].map(index => ({ ...a, source: "part", index })),
    cite(" "), cite("x".repeat(MAX_CITE_CHARS + 1)), { ...cite("answer"), ref: a.ref },
    JSON.stringify(a) + " ".repeat(20_000),
  ]) await ask(input, "owner", 400)

  off()
  assert.equal(writes, 0)
  assert.deepEqual(get("quest", quest)?.report, original.report)
  assert.deepEqual(get("task", scout.id), original.scout)
  removePerson({ id: "owner", owner: true, session: "" }, project.id, "member")
  await ask({ ...a, ref: bodyRef(visible(answer)) }, "member", 404)
  await ask({ ...t, ref: bodyRef(visible(note)) }, "member", 404)
  await ask(cite("Last words of west"), "member", 404)
  const changed = answer.slice(0, -1) + "!"
  save("quest", { ...q, report: { ...report, text: changed } })
  await ask(a, "owner", 409)
  assert.deepEqual(await ask({ ...a, ref: bodyRef(changed) }), body(changed))
  console.log("Read one 20,000-character answer, both same-title parts and the early scout note. Checked citations, redaction, refusals, revisions and unchanged originals.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
