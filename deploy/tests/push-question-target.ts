/** A choice tapped in a notification answers that very question, by the same rules as a reply in the chat. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "ichor-push-question-"))
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
Object.assign(process.env, { HOME: dir, ICHOR_HOME: dir, ICHOR_EMPTY: "1", ICHOR_TEST: "1", ICHOR_OWNER: "owner@example.com" })

let failed = 0
async function check(what: string, fn: () => unknown) {
  try { await fn(); console.log("ok   " + what) } catch (e) { failed++; console.log(`FAIL ${what}\n     ${e instanceof Error ? e.message.split("\n").join("\n     ") : e}`) }
}
try {
  const store = await import("../../src/store.ts")
  const auth = await import("../../src/auth.ts")
  const push = await import("../../src/push.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  await store.openStore()
  const { save, get, all } = store
  // Noon of the day before, outside of the quiet hours of every device here.
  let now = Math.floor(Date.now() / 86_400_000) * 86_400_000 - 43_200_000
  save("project", {
    id: "garden", name: "Garden", url: "https://example.invalid/g.git", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "a/m", leader: "a/m", party: "a/m", judge: "a/m", helper: "a/m" },
  })
  const endpoint = (id: string) => "https://fcm.googleapis.com/fcm/send/" + id
  const hits: { endpoint: string; payload: { actions?: { action: string; title: string }[]; key?: string } }[] = []
  await push.start(false, () => now)
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
  const p256dh = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url")
  const people = ["owner", "pat", "sam"]
  for (const id of people) save("user", { id, email: id + "@example.com", name: id, role: id === "owner" ? "owner" : "guest", at: 1 })
  store.savePeople("garden", ["pat", "sam"], [])
  for (const id of people) {
    const hash = auth.sha(id), email = id + "@example.com"
    privateTable("sessions").set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 86_400_000 })
    await push.subscribe(auth.live(hash)!, { endpoint: endpoint(id), p256dh, auth: Buffer.alloc(16, 1).toString("base64url"), tz: "UTC", v: 2 }, now)
  }
  const me = (id: string) => auth.live(auth.sha(id))!
  const flush = async (ms: number) => {
    now += ms
    await push.flushOnce(now, async (sub, body) => { hits.push({ endpoint: sub.endpoint, payload: JSON.parse(String(body)) }); return 201 })
    return hits.splice(0)
  }
  const ask = async (id: string, more: object = {}) => {
    const m = save("message", { id, project: "garden", from: "god", asks: true, text: "Which shape?", answers: ["Round", "Square"], at: now, ...more })
    await flush(0)
    const sent = await flush(push.WAIT_MS)
    return { m, sent, button: (who: string, title: string) => sent.find(h => h.endpoint === endpoint(who))?.payload.actions?.find(a => a.title === title)?.action }
  }
  const tap = (who: string, id: string, action?: string) => push.answer(me(who), { endpoint: endpoint(who), key: "ask:" + id, action: action ?? "none" })
  const replies = (id: string) => all("message").filter(m => m.from === "you" && m.re?.message === id)
  const open = (who: string, id: string) => push.needsFor(me(who)).some(n => n.message === id)

  await check("a question of a quest chat is answered in that quest chat", async () => {
    save("quest", { id: "q-1", n: 1, project: "garden", title: "Shed", goal: "Shed", state: "working", round: 1, at: now })
    const { button } = await ask("chat-ask", { questChat: "q-1", ownerOnly: true })
    assert.ok(button("owner", "Round"), "The owner gets the choices")
    assert.deepEqual(tap("owner", "chat-ask", button("owner", "Round")), { ok: true })
    const [reply] = replies("chat-ask")
    assert.equal(reply?.questChat, "q-1", "The answer must stay in the chat of that quest")
    assert.equal(reply?.text, "Round")
    assert.equal(open("owner", "chat-ask"), false)
  })

  await check("a Member's tap answers their own question once and names them", async () => {
    const { button } = await ask("own-ask", { to: "pat" })
    assert.equal(button("sam", "Square"), undefined, "Nobody else is asked")
    assert.deepEqual(tap("pat", "own-ask", button("pat", "Square")), { ok: true })
    assert.equal(replies("own-ask")[0]?.conversationAnswer?.role, "member", "The accepted answer must say who gave it")
    assert.equal(open("pat", "own-ask"), false)
    assert.equal(tap("pat", "own-ask", button("pat", "Round")).ok, false, "The first answer wins")
    assert.equal(replies("own-ask").length, 1)
  })

  await check("a tap after access ended changes nothing", async () => {
    const { button } = await ask("ended-ask", { to: "sam" })
    const action = button("sam", "Round")
    assert.ok(action)
    store.savePeople("garden", ["pat"], [])
    assert.equal(tap("sam", "ended-ask", action).ok, false)
    assert.equal(replies("ended-ask").length, 0)
  })

  await check("the global owner still answers a shared question with one tap", async () => {
    const { button } = await ask("owner-ask")
    assert.deepEqual(tap("owner", "owner-ask", button("owner", "Round")), { ok: true })
    assert.equal(tap("owner", "owner-ask", button("owner", "Round")).ok, false, "A second tap adds nothing")
    assert.equal(replies("owner-ask").length, 1)
    assert.equal(replies("owner-ask")[0]?.projectAnswerTo, "owner-ask", "It settles exactly this question, as a reply in the chat does")
    assert.ok(get("message", "owner-ask"))
  })
} finally { rmSync(dir, { recursive: true, force: true }) }
if (failed) { console.log(`${failed} failed`); process.exit(1) }
console.log("Notification answers reach the question they belong to.")
process.exit(0)
