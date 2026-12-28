import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Project, Run } from "../../src/types.ts"

const dir = mkdtempSync("/tmp/ichor-grouping-")
process.env.ICHOR_HOME = dir
process.env.ICHOR_EMPTY = "1"
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, save } = await import("../../src/store.ts")
  const { apply, wish } = await import("../../src/god.ts")
  const { canCut } = await import("../../src/campaign.ts")
  const { wishesOf } = await import("../../src/prompts.ts")
  const owner = save("user", { id: "owner", role: "owner", name: "Owner", email: "owner@example.invalid", at: 1 })
  let index = 0
  function send(text: string, quotes: string[], deliveries: number[][], ids?: string[], approvals?: string[]) {
    const id = "garden-" + ++index
    const p = save("project", { id, name: id, url: "https://example.invalid/" + id, branch: "main", models: {} } as Project)
    const note = wish(p, { text, by: owner.id })
    const run: Run = { server: "", thread: id, link: "", model: "", started: Date.now() }
    const items = quotes.map((quote, i) => ({ note: note.id, key: "edit" + i, quote,
      delivery: ids?.[i], approval: approvals?.[i] }))
    const quests = deliveries.map(group => ({
      title: quotes[group[0]!]!, goal: group.map(i => quotes[i]).join(". "), small: true,
      notes: [note.id], items: group.map(i => items[i]!.key),
    }))
    const answer = { notes: [{ id: note.id, became: "quest" }], reply: "Done", coverage: { complete: true, items }, quests }
    const replay = () => apply(p, [get("message", note.id)!], answer, run)
    replay()
    const records = () => all("quest").filter(q => q.project === id)
    const saved = records()
    const source = get("message", note.id)!
    const receipt = all("message").filter(m => m.id.startsWith(`reply-${note.id}-`)).map(m => m.text).join("\n")
    if (source.note === "done") {
      const snapshot = structuredClone(saved)
      replay()
      assert.deepEqual(records(), snapshot)
    } else {
      assert.equal(source.note, "open")
      assert.equal(source.coverage?.items.length, quotes.length)
      assert.match(receipt, /Unresolved/)
    }
    return { saved, source, receipt }
  }

  const edits = ["Label rows", "Align columns", "Wrap names", "Show dates", "Format totals", "Print headings"]
  const group = send("Check the same report preview. " + edits.join(". "), edits, [[0, 1, 2, 3, 4, 5]], edits.map(() => "preview"))
  assert.equal(group.source.note, "done")
  assert.equal(group.saved.length, 1)
  const q = group.saved[0]!
  assert.equal(canCut(q), false, "Leader must preserve the shared delivery")
  assert.ok(!q.small)
  assert.equal(q.by, owner.id)
  assert.equal(q.wished, group.source.at)
  assert.deepEqual(q.words, edits)
  assert.deepEqual(wishesOf(q).slice(1).map(w => w.text), edits)
  assert.match(group.receipt, /Created 1 quest · .*Linked 6 outcomes\./s)
  for (const [i, quote] of edits.entries()) {
    assert.equal(q.sourceItems?.[i]?.key, "edit" + i)
    assert.equal(q.sourceItems?.[i]?.note, group.source.id)
    assert.ok(group.receipt.includes(`edit${i} → Q${q.n} · ${q.state}`), quote)
  }

  const { groupedEvidence } = await import("../../src/engine/judging.ts")
  const checks = edits.map((quote, i) => ({ of: i + 2, there: true, saw: quote + " verified in preview" }))
  assert.ok(groupedEvidence(checks, edits.length))
  assert.ok(!groupedEvidence(checks.slice(1), edits.length))
  assert.ok(!groupedEvidence([...checks, checks[0]], edits.length))
  assert.ok(!groupedEvidence([{ ...checks[0], saw: "P1" }, ...checks.slice(1)], edits.length))

  const three = edits.slice(0, 3)
  const mixed = "Ticket #41: Label rows. Align columns.\nTicket #42: Wrap names."
  const split = send(mixed, three, [[0, 1], [2]], ["layout", "layout", "names"])
  assert.equal(split.source.note, "done")
  assert.deepEqual(split.saved.map(q => q.words), [three.slice(0, 2), three.slice(2)])
  assert.ok(split.saved.every(q => !q.after?.length))
  assert.match(split.receipt, /Created 2 quests .*Linked 3 outcomes\./s)
  const blocked = send(mixed, three, [[0, 1, 2]])
  assert.equal(blocked.saved.length, 0)
  assert.match(blocked.receipt, /Separate distinct ticket IDs/)
  assert.equal(send("One quest: " + mixed, three, [[0, 1, 2]]).saved.length, 1)
  assert.equal(send("One quest: " + mixed, three, [[0], [1], [2]]).saved.length, 0)
  assert.equal(send("One quest.\n1. Label rows.\n2. Align columns.", ["Label rows"], [[0]]).saved.length, 0)
  assert.equal(send("Separate quests. " + mixed, three, [[0, 1], [2]]).saved.length, 1)
  assert.equal(send("Separate quests. " + mixed, three, [[0], [1], [2]]).saved.length, 3)
  assert.equal(send("One quest per ticket. " + mixed, three, [[0, 1], [2]]).saved.length, 2)
  assert.equal(send("One quest per ticket. " + mixed, three, [[0], [1], [2]]).saved.length, 1)
  assert.equal(send("ABC-51: Label rows. Align columns.\nABC-52: Wrap names.", three, [[0, 1, 2]]).saved.length, 0)
  assert.equal(send(three.join(". "), three, [[0], [1], [2]], three.map(() => "preview")).saved.length, 0)
  assert.equal(send(three.join(". "), three, [[0, 1, 2]], ["a", "b", "c"]).saved.length, 0)
  assert.equal(send(three.join(". "), three, [[0, 1, 2]], undefined, ["none", "owner", "none"]).saved.length, 0)
  const restricted = ["Show inventory", "Spend $50 on seeds", "Delete old records"]
  const denied = send("One quest: " + restricted.join(". "), restricted, [[0, 1, 2]])
  assert.equal(denied.saved.length, 0)
  assert.match(denied.receipt, /Separate approval boundaries/)
  console.log("Six outcomes share one delivery. Mixed tickets, explicit grouping, proof scope, replay and approval boundaries checked.")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
