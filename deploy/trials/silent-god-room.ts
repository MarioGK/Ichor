/** Offline Q201 trial for private archived-room migration across interrupted restarts and guest isolation. */
import { member, ownerOnlyMedia, ownerOnlyMessage, seen } from "../../src/member.ts"
import { moveRooms } from "../../src/move.ts"
import { searchMod, sharedMod, scenario, store } from "../trial-kit.ts"
import { need } from "../trial-root.ts"

await scenario("silent god: archived room moves owner notes home privately across restarts", async c => {
  const owner = store.save("user", { id: "owner-m", name: "Owner", email: "om@example.invalid", role: "owner", at: Date.now() })
  const guest = store.save("user", { id: "guest-m", name: "Guest", email: "gm@example.invalid", role: "guest", at: Date.now() })
  const home = c.project({ name: "Citadel" })
  const other = c.project({ name: "Bastion" })
  store.savePeople(home.id, [guest.id], [])
  store.savePeople(other.id, [guest.id], [])

  const secret = "PRIVATE_ROOM_MARKER_991"
  const room = store.save("room", { id: "rm-old", name: "Old Room", gods: [home.id, other.id], at: Date.now() - 10_000 })

  const privMedia = store.save("media", {
    id: "med-priv", name: "secret.txt", type: "text/plain", size: 20, by: owner.id, at: Date.now() - 9_000, words: secret, room: room.id,
  } as any)
  const derivedMedia = store.save("media", {
    id: "med-derived", name: "secret-copy.txt", type: "text/plain", size: 20, by: owner.id, at: Date.now() - 8_000, of: privMedia.id, words: secret, room: room.id,
  } as any)

  const openNote = store.save("message", {
    id: "rm-open", project: other.id, from: "you", by: owner.id, text: `Open ${secret}`, media: [privMedia.id], note: "open", at: Date.now() - 7_000, room: room.id,
  } as any)
  const failedNote = store.save("message", {
    id: "rm-failed", project: home.id, from: "you", by: owner.id, text: `Failed ${secret}`, note: "open", missed: 3, state: "failed", at: Date.now() - 6_000, room: room.id,
  } as any)
  const closedNote = store.save("message", {
    id: "rm-closed", project: home.id, from: "you", by: owner.id, text: "Closed ordinary note", note: "done", at: Date.now() - 5_000, room: room.id,
  } as any)
  const sharedMsg = store.save("message", {
    id: "rm-shared", project: home.id, from: "god", text: "Shared room message", at: Date.now() - 4_000, room: room.id,
  } as any)

  // First run migrates everything and removes the room.
  moveRooms()
  need(!store.get("room", room.id), "Archived room was not removed")

  // Re-run moveRooms (simulating repeated restart) and confirm idempotency.
  store.save("room", room)
  moveRooms()
  const handoffs = store.all("message").filter(m => m.id.startsWith(`moved-room-${room.id}-`))
  need(handoffs.length === 2, `Expected 2 handoffs (open + failed), got ${handoffs.length}`)

  const movedOpen = store.get("message", openNote.id)!
  const movedFailed = store.get("message", failedNote.id)!
  const movedClosed = store.get("message", closedNote.id)!
  const movedShared = store.get("message", sharedMsg.id)!
  need(movedOpen.project === other.id && movedOpen.ownerOnly === true && movedOpen.text.includes(secret), "Open note not preserved privately at addressed God")
  need(movedFailed.project === home.id && movedFailed.ownerOnly === true && movedFailed.state === "failed", "Failed note not preserved privately at home God")
  need(!movedClosed.ownerOnly && !movedShared.ownerOnly, "Ordinary/closed messages became private")

  // Privacy enforcement across member projections, reply/cite chains, derived media, mayRead, and search.
  const guestView = seen({ id: guest.id })
  const guestMe = { id: guest.id, email: guest.email, name: guest.name, owner: false }
  need(guestView.gods.has(home.id) && guestView.gods.has(other.id), `Guest missing gods: ${JSON.stringify([...guestView.gods])}`)
  need(!member(guestView, "message", movedOpen), "Guest read moved open owner note")
  need(!member(guestView, "message", movedFailed), "Guest read moved failed owner note")
  for (const h of handoffs) need(!member(guestView, "message", h), "Guest read private handoff line")
  need(!!member(guestView, "message", movedShared), `Guest lost ordinary shared message: ${JSON.stringify(movedShared)}`)

  const replyLeak = store.save("message", {
    id: "rm-reply-leak", project: other.id, from: "god", text: "Reply quoting private", re: { message: movedOpen.id, project: other.id, from: "you", text: "quote" }, at: Date.now(),
  })
  const citeLeak = store.save("message", {
    id: "rm-cite-leak", project: other.id, from: "god", text: "Cite quoting private", cites: [{ message: movedOpen.id, project: other.id, from: "you", text: "quote" }], at: Date.now(),
  })
  need(ownerOnlyMessage(replyLeak) && !member(guestView, "message", replyLeak), "Reply chain leaked private note")
  need(ownerOnlyMessage(citeLeak) && !member(guestView, "message", citeLeak), "Cite chain leaked private note")

  need(ownerOnlyMedia(store.get("media", privMedia.id)!) && !sharedMod.mayRead(guestMe, privMedia.id), "Guest read private media")
  need(ownerOnlyMedia(store.get("media", derivedMedia.id)!) && !sharedMod.mayRead(guestMe, derivedMedia.id), "Guest read derived private media")

  const guestHits = searchMod.search(guestMe, { text: secret })
  need(guestHits.length === 0, `Guest search leaked private marker: ${JSON.stringify(guestHits)}`)

  // A room with no valid God keeps its messages untouched.
  const orphan = store.save("room", { id: "rm-orphan", name: "Orphan", gods: ["missing-god"], at: Date.now() })
  store.save("message", { id: "rm-orphan-m", project: "missing-god", from: "you", text: "Keep me", at: Date.now(), room: orphan.id } as any)
  moveRooms()
  need(!!store.get("room", orphan.id) && !!store.get("message", "rm-orphan-m"), "No-home room was dropped")
})
