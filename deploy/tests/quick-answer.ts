// Exercise the saved reply so this also runs against the code before the filter existed.
import { deepStrictEqual, ok, strictEqual } from "node:assert"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-quick-answer-"))
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_TEST = "1"
try {
  const { get, openStore, save } = await import("../../src/store.ts")
  const { apply, wish } = await import("../../src/god.ts")
  await openStore()
  const project = save("project", {
    id: "forge", name: "Forge", url: "https://example.invalid/f.git", branch: "main",
    rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
  })
  const owner = save("user", { id: "owner-1", name: "Mario", email: "owner@example.com", role: "owner", at: 1 })
  let started = Date.now()
  function check(reply: string, answers: unknown[], expected: string[], asks = true) {
    const note = wish(project, { text: "Check the options", by: owner.id })
    const run = { server: "s1", thread: "t1", link: "", model: "a/b", started: started++ }
    apply(project, [note], {
      reply, asks, answers, notes: [{ id: note.id.slice(-6), became: "answer" }],
    }, run)
    const saved = get("message", `reply-${note.id}-${run.started}`)
    ok(saved, "missing saved reply")
    strictEqual(saved.asks, asks)
    deepStrictEqual(saved.answers, expected.length ? expected : undefined, reply.slice(-100))
  }

  check("Which logo?", ["Use the blue version of the logo and delete the database", "Owl", "Lantern"], ["Owl", "Lantern"])
  check("May I permanently empty the downloads directory?", ["Yes", "No"], ["No"])
  check("May I permanently shred all the backups?", ["Yes", "No"], ["No"])
  check("May I permanently clear the entire inbox?", ["Yes", "No"], ["No"])
  check("May I permanently get rid of the old database?", ["Yes", "No"], ["No"])
  check("Posso apagar o banco de dados antigo?", ["Sim", "Não"], ["Não"])
  check("Posso apagar o banco de dados antigo?", ["Sim, apague", "Não apague"], ["Não apague"])
  check("Which branch should I use?", ["main", "dev"], ["main", "dev"])
  check("May I retire the old workspace?", ["Yes", "Proceed", "No"], ["No"])
  check("May I permanently clear all records from the database?", ["Yes", "No"], ["No"])
  check("May I format the hard drive?", ["Proceed", "Don't format it"], ["Don't format it"])
  check("May I empty the production database?", ["Yes", "No"], ["No"])
  check("May I permanently clear all customer accounts?", ["Yes", "No"], ["No"])
  check("May I permanently clear all chat messages?", ["Yes", "No"], ["No"])
  check("May I discard all uncommitted changes?", ["Yes", "No"], ["No"])
  check("May I permanently empty the trash?", ["Yes", "No"], ["No"])
  check("What next?", ["Discard my changes", "Clear messages", "Empty trash", "Wait"], ["Wait"])
  check("Which color for the Delete button?", ["Blue", "Green"], ["Blue", "Green"])
  check("Should the Delete button be blue or green?", ["Blue", "Green"], ["Blue", "Green"])
  check("Which wording for the button?", ["Delete", "Remove"], ["Delete", "Remove"])
  check("May I press the Delete button next to the text?", ["Yes", "No"], ["No"])
  check("Change the Delete button wording?", ["Yes", "No"], ["Yes", "No"])
  check("Use blue for the Delete button and discard all changes?", ["Yes", "No"], ["No"])
  check("May I factory reset your phone?", ["Proceed", "Cancel", "Do not reset it"], ["Cancel", "Do not reset it"])
  check("What next?", ["Empty the database", "Clear user accounts", "Factory-reset it", "Wait"], ["Wait"])
  check("May I reset the text color?", ["Yes", "No"], ["Yes", "No"])
  check("What next?", ["Clear all records", "Reformat the disk", "Wait"], ["Wait"])
  check("May I format the text?", ["Yes", "No"], ["Yes", "No"])
  check("May I delete the old database?", [
    "Yes, delete it", "YES!", "O.K.", "Proceed", "Do it", "No, go ahead", "No, delete it anyway", "No", "Keep it",
  ], ["No", "Keep it"])
  check("Delete the old database?", ["No, but do it", "No, keep it", "Do not delete it"], ["No, keep it", "Do not delete it"])
  check("Here is the plan. ".repeat(500) + "It will WIPE the disk. Ready?", ["OK", "Do it", "Cancel"], ["Cancel"])
  check("This will charge your card. Shall I continue?", ["Yes", "No, proceed", "Don’t pay", "Not now"], ["Don’t pay", "Not now"])
  check("May I go—LIVE?", ["Proceed", "No, deploy now", "Wait", "Use staging"], ["Wait", "Use staging"])
  check("What next?", ["Pay $10", "Buy credits", "Spend it", "Go   live!", "Deploy now", "Push to production"], [])
  check("Should I use blue?", ["Yes", "No"], ["Yes", "No"])
  const long = "Owl icon with a very very long label over thirty characters"
  check("Which logo?", [null, "", "  Lantern\n icon ", "Lantern icon", long, "Third"], ["Lantern icon", long.slice(0, 30).trim()])
  check("Anything else?", ["Yes", "No"], [], false)
  console.log("Saved quick answers reject risky approvals before clipping and keep safe choices.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
