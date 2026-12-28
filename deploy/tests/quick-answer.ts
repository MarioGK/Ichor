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

  check("Which logo?", ["Use the blue version of the logo with a longer label that goes well past the hundred-character choice label limit", "Owl", "Lantern"], ["Owl", "Lantern"])
  check("Which UI option?", ["Use the blue version of the logo with a longer label", "Owl", "Lantern"], ["Use the blue version of the logo with a longer label", "Owl", "Lantern"])
  check("Which language should I use?", ["English", "Portuguese"], ["English", "Portuguese"])
  check("When should I schedule the meeting?", ["Today", "Tomorrow"], ["Today", "Tomorrow"])
  check("Should I use tabs or spaces?", ["Tabs", "Spaces"], ["Tabs", "Spaces"])
  check("Which color should the header be?", ["Blue", "Green"], ["Blue", "Green"])
  for (const field of ["token", "api_key"]) {
    check("Which settings?", [`Use ${field}=dummy123`, "Use defaults"], ["Use defaults"])
  }
  check("Which?", ["京都", "大阪"], ["京都", "大阪"])
  check("Open?", ["Y\u200bes", "Details"], [])
  check("Open it?", [" Yes! ", "No"], [])
  check("Keep this?", ["YES"], [])
  check("Which account?", ["Use ghp_" + "x".repeat(12), "Use the backup"], ["Use the backup"])
  const named = ["Keep the old database", "Use  the new database"]
  check("Which database?", named, named)
  for (const bare of [" Yes ", "NO", "ok", "Sim", "Não"]) {
    check("Which database?", [bare, named[0]], [])
    check("Which database?", [...named, bare], [])
  }
  check("Round or square?", [], [])
  check("Choose", [true, {}, " Blue ", "Blue", "Green"], ["Blue", "Green"])
  check("Which?", ["Blue", "Green"], [], false)
  console.log("Only explicit, complete choices are saved for questions. A bare answer suppresses every button.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
