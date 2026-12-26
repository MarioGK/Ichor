/** Every workspace shares one quest sequence. Use the real posting path and an isolated store. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeTs } from "../fake-ts.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-quest-numbers-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
process.env.TS_KEY = ""
delete process.env.TS_KEY_FILE
process.on("exit", () => rmSync(home, { recursive: true, force: true }))

const { all, get, remove, save } = await import("../../src/store.ts")
const { post } = await import("../../src/quests.ts")
const { nextQuest } = await import("../../src/engine/hour.ts")
const project = (id: string) => save("project", {
  id, name: id, url: "", branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: "", leader: "", party: "", judge: "", helper: "" },
})
const a = project("apple"), b = project("berry"), c = project("cherry")
const wish = { title: "Export", goal: "Export the report." }
const first = post(a, wish)
assert.deepEqual([first.n, post(b, wish).n, post(a, wish).n], [1, 2, 3])
save("project", { ...c, archived: Date.now() })
const restored = save("quest", { ...first, id: "restored", project: c.id, n: 410 })
const follow = nextQuest(a, first, ["Export to CSV"], ["Export to PDF"])
assert.equal(follow.n, 411)
assert.deepEqual(follow.after, [1])
assert.equal(get("quest", restored.id)?.n, 410)
console.log("Interleaved workspaces got #1, #2, #3. Archived #410 retained its number. Follow-up #411 links to #1.")

const batch = await Promise.all(Array.from({ length: 32 }, (_, i) =>
  Promise.resolve().then(() => post(i % 2 ? a : b, { ...wish, small: true }))))
assert.deepEqual(batch.map(q => q.n), Array.from({ length: 32 }, (_, i) => i + 412))
assert.equal(new Set(all("quest").map(q => q.n)).size, all("quest").length)
console.log("32 queued posts across two workspaces got distinct numbers #412–443.")

remove("quest", batch.at(-1)!.id)
assert.equal(post(a, wish).n, 444)
save("quest", { ...restored, id: "legacy", n: 600 })
remove("quest", "legacy")
assert.equal(post(b, wish).n, 601)
console.log("Removing the latest posted #443 and imported #600 keeps both numbers reserved.")

// A partial historical document must not poison all future numbers.
const { n: _, ...partial } = restored
save("quest", { ...partial, id: "partial" } as typeof restored)
assert.equal(post(a, wish).n, 602)
assert.equal(post(b, wish).n, 603)
save("quest", { ...restored, id: "limit", n: Number.MAX_SAFE_INTEGER })
assert.throws(() => post(a, wish), /quest number/i)
console.log("Malformed history leaves #602 and #603 distinct. Unsafe numbers are refused before posting.")

// Use a new process for each post so that only TerraScale can carry the number over.
const ts = fakeTs()
try {
  ts.seed("project", a)
  ts.seedPrivate("quest_numbers", "global", { highest: 700 })
  for (const n of [701, 702]) {
    const child = Bun.spawn([process.execPath, "-e", `
      import { openStore, get, settled } from "./src/store.ts"
      import { post } from "./src/quests.ts"
      await openStore()
      post(get("project", "apple"), { title: "Export", goal: "Export the report." })
      await settled()
      process.exit(0)
    `], {
      cwd: join(import.meta.dir, "../.."),
      env: { ...ts.env, ICHOR_HOME: home, ICHOR_TEST: "1", HOME: home, PATH: process.env.PATH },
      stderr: "inherit",
    })
    assert.equal(await child.exited, 0)
    const [saved] = ts.docs<{ n: number; id: string }>("quest")
    assert.equal(saved?.n, n)
    assert.deepEqual(ts.privateRows("quest_numbers"), [{ highest: n }])
    assert(ts.remove("quest", saved!.id))
  }
  console.log("Two cold starts against local TerraScale assigned #701 then #702 despite an empty quest collection.")
} finally {
  await ts.close()
}
