/** Offline Q201 trial for routine wait messages, exhausted vs pending skips, and shared wait coverage. */
import { defaultModels, god, habitsMod, scenario, store, waitsMod } from "../trial-kit.ts"
import { need } from "../trial-root.ts"

await scenario("silent god: routine distinguishes pending vs exhausted open run and shares wait coverage", async c => {
  const prevDelay = waitsMod.waitTiming.delayMs
  const prevNow = Date.now
  try {
    waitsMod.waitTiming.delayMs = 100
    const owner = store.save("user", { id: "owner-h", name: "Owner", email: "oh@example.invalid", role: "owner", at: Date.now() })
    const p = c.project({ name: "Observatory", models: { ...defaultModels, god: "" } })
    const t0 = prevNow()
    Date.now = () => t0

    const h = store.save("habit", {
      id: "h-daily",
      project: p.id,
      text: "Check telescope logs",
      by: owner.id,
      on: true,
      tz: "UTC",
      when: { days: [0, 1, 2, 3, 4, 5, 6], every: 15 },
      at: t0 - 30 * 60_000,
      last: t0 - 15 * 60_000,
      next: t0 - 1_000,
    })

    // Pending previous run blocks duplicate and explains why.
    const prevId = habitsMod.habitMessageId(h.id, h.last!)
    const prevMsg = store.save("message", {
      id: prevId, project: p.id, from: "you", by: owner.id, habit: h.id, text: h.text, note: "open", at: h.last!,
    })
    const sent1 = habitsMod.habitsDue(t0)
    need(sent1.length === 0, "Routine sent duplicate while previous run was open")
    const afterPending = store.get("habit", h.id)!
    need(afterPending.skipped?.includes("still open") && !afterPending.skipped.includes("failed"), `Wrong pending skip text: ${afterPending.skipped}`)

    // Exhausted/failed previous run gives distinct wording pointing to Try again or pause.
    store.save("message", { ...prevMsg, state: "failed", missed: 3 })
    store.save("habit", { ...afterPending, next: t0 - 1_000 })
    const sent2 = habitsMod.habitsDue(t0)
    need(sent2.length === 0, "Routine sent duplicate while failed run was open")
    const afterFailed = store.get("habit", h.id)!
    need(/failed/i.test(afterFailed.skipped ?? "") && /Try again|pause/i.test(afterFailed.skipped ?? ""), `Wrong failed skip text: ${afterFailed.skipped}`)

    // A queued owner note behind an open routine note is covered by the workspace God wait.
    store.save("message", { ...prevMsg, state: undefined, missed: 0 })
    const oNote = god.wish(p, { text: "Manual owner wish", by: owner.id })
    await god.godStep(store.get("project", p.id)!)
    const gw = store.get("project", p.id)!.godWait!
    need(gw.notes.includes(prevMsg.id) && gw.notes.includes(oNote.id), `Routine + owner note not both covered: ${JSON.stringify(gw.notes)}`)
    const notices = store.all("message").filter(m => m.id.startsWith("waits-"))
    need(notices.length === 1 && notices[0]!.asks === true, "Expected single immediate owner wait notice")
  } finally {
    Date.now = prevNow
    waitsMod.waitTiming.delayMs = prevDelay
  }
})
