/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import type { AlertPayload, ClosePayload, PushPayload } from "../../src/push.ts"
import { need } from "../trial-root.ts"
import { ichorHome, models, defaultModels, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("model limit asks the owner once", async c => {
  const auth = await import("../../src/auth.ts")
  const push = await import("../../src/push.ts")
  const webpush = await import("../../src/webpush.ts")

  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))
  const p256dh = Buffer.from(pub).toString("base64url")
  const authB64 = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url")

  const key = readFileSync(`${ichorHome}/key`, "utf8").trim()
  const byKey = `key:${auth.sha(key).slice(0, 16)}`
  const tokHash = auth.sha(`trial-owner-${Math.random()}`)
  const { privateTable } = await import("../../src/private-store.ts")
  privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions").set(tokHash, { hash: tokHash, user: "owner", email: "", via: byKey, until: Date.now() + 86_400_000 })
  const meOwner = auth.live(tokHash)!
  need(meOwner?.owner, "Trial owner session failed.")

  const endpoint = "https://fcm.googleapis.com/fcm/send/trial-model-limit"
  let clock = Date.UTC(2026, 6, 1, 12, 0, 0)
  await push.start(false, () => clock)
  await push.subscribe(meOwner, { endpoint, p256dh, auth: authB64, tz: "UTC", v: 2, prefs: { quiet: false } }, clock)

  const sent: { payload: PushPayload; tag: string }[] = []
  const recordSend: typeof webpush.send = async (_sub, payload, opts) => {
    sent.push({ payload: JSON.parse(String(payload)) as PushPayload, tag: opts.tag })
    return 201
  }

  const fallbackModel = "claudeAgent/claude-sonnet-5-5:medium"
  // A limit holds for a model at every thinking level, so the builder gets a model that the Leader and the Judge do not use.
  const models21 = { ...defaultModels, party: "claudeAgent/claude-sonnet-5-6:high" }
  const p = c.project({ push: "alone", fallback: "ask", models: models21, allowed: { party: [fallbackModel] } })
  let secondModel = ""
  c.agent(byRole({
    leader: json({
      summary: "Write asked.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write asked", brief: "Create asked.txt", role: "builder", done_means: "asked.txt has ok", files: ["asked.txt"], after: [] }],
      tests: ["asked.txt has ok"],
      ask: false,
    }),
    builder: [
      () => ({ text: "", error: "Claude usage limit reached (429)", status: "failed" }),
      t => {
        secondModel = t.model
        t.write("asked.txt", "ok\n")
        t.ship("Write asked.txt")
        return json({ done: true, summary: "Wrote asked.txt", checks: [{ what: "cat asked.txt", passed: true, saw: "ok" }] })
      },
    ],
    check: passCheck,
    judge: json({ passed: true, evidence: ["asked.txt has ok"], problems: [] }),
  }))

  try {
    const q = c.post(p, { title: "Ask on limit", goal: "asked.txt has ok" })
    const waiting = await c.waitFor(q.id, x => !!x.wants, 45_000)
    need(waiting.wants?.tier === "party" && waiting.wants.models.some(m => m.model === fallbackModel && m.until === undefined),
      `Quest did not pause waiting for owner model choice: ${JSON.stringify(waiting.wants)}`)

    // First seen at clock -> nothing before 2 minutes; one notification with button at +2 minutes.
    await push.flushOnce(clock, recordSend)
    need(sent.length === 0, `Expected 0 notifications before 2m, got ${sent.length}`)
    clock += push.WAIT_MS
    await push.flushOnce(clock, recordSend)
    const alerts1 = sent.filter(s => !("close" in s.payload))
    need(alerts1.length === 1, `Expected exactly 1 notification for model limit, got ${alerts1.length}: ${JSON.stringify(sent)}`)
    const note = alerts1[0]!.payload as AlertPayload
    need(note.kind === "needs" && note.tag.startsWith("need-") && note.keys?.length === 1, `Bad model notification payload: ${JSON.stringify(note)}`)
    need(note.actions?.length === 1 && note.actions[0]!.action === "0", `Expected 1 quick-answer button for fallback model, got: ${JSON.stringify(note.actions)}`)

    // Later tick before answering sends NO second notification.
    clock += 60_000
    await push.flushOnce(clock, recordSend)
    need(sent.filter(s => !("close" in s.payload)).length === 1, "Model limit must not send a second notification.")

    // Answer by its notification button -> picks fallbackModel and resumes the quest!
    const ans = push.answer(meOwner, { endpoint, key: note.keys![0]!, action: note.actions![0]!.action })
    need(ans.ok === true, `Answering by notification button failed: ${JSON.stringify(ans)}`)

    // Quest finishes and delivers on the chosen fallback model.
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(secondModel === fallbackModel, `Expected fallback model ${fallbackModel}, got ${secondModel}.`)
    need(done.state === "delivered" && c.mainFile(p, "asked.txt") === "ok\n", "Quest did not deliver asked.txt.")

    // After delivery: NO second alerting notification (live is off by default), and settled need closes on the device.
    clock += push.WAIT_MS + 60_000
    await push.flushOnce(clock, recordSend)
    const alertsFinal = sent.filter(s => !("close" in s.payload))
    const closes = sent.filter(s => "close" in s.payload)
    need(alertsFinal.length === 1, `Expected no second alerting notification after delivery, got ${alertsFinal.length}: ${JSON.stringify(alertsFinal)}`)
    need(closes.length === 1 && (closes[0]!.payload as ClosePayload).tags.includes(note.tag) && (closes[0]!.payload as ClosePayload).badge === 0,
      `Expected 1 close push for settled model need, got: ${JSON.stringify(closes)}`)
  } finally {
    push.stop()
    models.clearLimits()
  }
})
