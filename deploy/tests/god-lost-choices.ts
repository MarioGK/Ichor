/** Every choice that a God offers reaches the person: on a button, or in the words when it may not have one. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "ichor-lost-choices-"))
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
Object.assign(process.env, { HOME: dir, ICHOR_HOME: dir, ICHOR_EMPTY: "1", ICHOR_TEST: "1" })
let failed = 0
async function check(what: string, fn: () => unknown) {
  try { await fn(); console.log("ok   " + what) } catch (e) { failed++; console.log(`FAIL ${what}\n     ${e instanceof Error ? e.message.split("\n").join("\n     ") : e}`) }
}
try {
  const { openStore, save, all, get } = await import("../../src/store.ts")
  const { apply, formatNotes, wish } = await import("../../src/god.ts")
  await openStore()
  const p = save("project", {
    id: "garden", name: "Garden", url: "https://example.invalid/g.git", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "a/m", leader: "a/m", party: "a/m", judge: "a/m", helper: "a/m" },
  })
  save("user", { id: "owner", name: "Owner", email: "owner@test.invalid", role: "owner", at: 1 })
  save("quest", { id: "q-1", n: 1, project: p.id, title: "Shed", goal: "Shed", state: "working", round: 1, at: 1 })
  function ask(reply: string, extra: Record<string, unknown>, questChat?: string) {
    const n = wish(p, { text: "Discuss the beds", by: "owner", questChat })
    apply(p, [n], { reply, asks: true, notes: [{ id: n.id, became: "answer" }], ...extra }, { server: "s", thread: "t", link: "", model: "a/m", started: Date.now() })
    const m = all("message").find(x => x.id.startsWith(`reply-${n.id}-`))
    assert.ok(m)
    return m
  }
  const channels = ["Beta", "Gamma", "Stable"]
  for (const chat of [undefined, "q-1"]) await check(`a protected decision keeps two buttons and names all choices${chat ? " in a quest chat" : ""}`, () => {
    const m = ask("Where should I publish it?", { answers: channels }, chat)
    assert.deepEqual(m.answers, ["Beta", "Gamma"])
    for (const c of channels) assert.ok(m.text.includes(`- ${c}`), `${c} is lost: ${m.text}`)
  })
  await check("a choice too long for a button is still named", () => {
    const long = "Raised beds along the south wall ".repeat(4).trim()
    const m = ask("Which beds?", { answers: ["Flat beds", long] })
    assert.deepEqual(m.answers, ["Flat beds"])
    assert.ok(m.text.includes(long))
  })
  await check("words stay as written when every choice has its button, and for a plain yes or no", () => {
    assert.equal(ask("Which bed?", { answers: channels }).text, "Which bed?")
    assert.equal(ask("Plant it?", { answers: ["Yes", "No"] }).text, "Plant it?")
  })
  await check("a secret among the choices is never written out", () => {
    const secret = "ghp_" + "z".repeat(36)
    assert.ok(!ask("Where should I publish it?", { answers: [...channels, secret] }).text.includes(secret))
  })
  await check("what a choice means is kept under the name that question tools use", () => {
    const m = ask("Which bed?", { answers: ["Flat", "Raised"], options: [{ label: "Flat", description: "Less wood" }, { label: "Raised", description: "Less bending" }] })
    assert.deepEqual(m.options?.map(o => o.detail), ["Less wood", "Less bending"])
  })
  await check("the God hears an answer with the choices that it chose from", () => {
    const m = ask("Which bed?", { answers: channels })
    const n = wish(p, { text: "Gamma", by: "owner", re: { message: m.id, project: p.id, from: "god", text: m.text } })
    assert.match(formatNotes(p, [n]).join("\n"), /> Which bed\?\n\s+Choices offered: Beta; Gamma; Stable/)
    assert.equal(get("message", m.id)?.text, "Which bed?")
  })
} finally { rmSync(dir, { recursive: true, force: true }) }
if (failed) { console.log(`${failed} failed`); process.exit(1) }
console.log("No choice of a God is lost.")
process.exit(0)
