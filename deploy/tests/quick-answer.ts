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

  check("Which logo?", ["Use the blue version of the logo with a longer label", "Owl", "Lantern"], ["Owl", "Lantern"])
  check("Which language should I use?", ["English", "Portuguese"], ["English", "Portuguese"])
  check("When should I schedule the meeting?", ["Today", "Tomorrow"], ["Today", "Tomorrow"])
  check("Should I use tabs or spaces?", ["Tabs", "Spaces"], ["Tabs", "Spaces"])
  check("Which color should the header be?", ["Blue", "Green"], ["Blue", "Green"])
  check("What next?", ["Delete it", "Pay $10", "Go live", "Deploy now", "Wait"], ["Wait"])
  check("May I permanently empty the downloads directory?", ["Yes", "Proceed", "Do it", "No"], ["No"])
  check("May I permanently shred all the backups?", ["OK", "All of them", "Keep it"], ["Keep it"])
  check("May I permanently clear the entire inbox?", ["Sure", "Cancel"], ["Cancel"])
  check("May I permanently get rid of the old database?", ["Go ahead", "No"], ["No"])
  check("Posso apagar o banco de dados antigo?", ["Sim, apague", "Não apague"], ["Não apague"])
  check("Which?", ["京都", "大阪"], ["京都", "大阪"])
  check("Open it?", [" Yes! ", "No"], ["No"])
  check("Keep this?", ["YES"], [])
  check("Round or square?", [], [])
  check("Choose", [true, {}, " Blue ", "Blue", "Green"], ["Blue", "Green"])
  check("Which?", ["Blue", "Green"], [], false)
  console.log("Only explicit, complete choices are saved for questions. A plain Yes opens no shortcut.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
