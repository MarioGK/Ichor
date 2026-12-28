import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import type { Me } from "../../src/auth.ts"
import type { Question } from "../../src/types.ts"

if (process.argv.includes("--shots")) {
  const root = resolve(import.meta.dir, "../..")
  const page = "deploy/tests/decision-journal-page.ts"
  // Main parent of the reviewed Q115 merge, before the journal was added.
  const before = "31f0be2f51dbc56eb090979cb70bae2e7c37435f044931963177d525a39d8946"
  const after = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim()
  // Stage a fresh pair. A worker's HOME is disposable, so print the same
  // command for the Angel to run in the review checkout to retain the PNGs.
  const parent = join(homedir(), "ichor", "shots")
  mkdirSync(parent, { recursive: true })
  const shots = mkdtempSync(join(parent, "q115-"))
  const env = { ...process.env, ICHOR_REQUIRE_CHROME: "1", ICHOR_DECISION_SHOT_DIR: shots, ICHOR_DECISION_PAIR: "1" }
  // As in chat-width-runner, the isolated worker lacks the NixOS login environment.
  const lib = "/run/current-system/sw/share/nix-ld/lib"
  if (existsSync(join(lib, "ld.so"))) {
    const paths = new Set([lib, ...(process.env.NIX_LD_LIBRARY_PATH || "").split(":").filter(Boolean)])
    for (const [pkg, soname] of [["glib", "libglib-2.0.so.0"], ["cups", "libcups.so.2"]] as const) {
      if ([...paths].some(path => existsSync(join(path, soname)))) continue
      const name = readdirSync("/nix/store").find(n => n.includes("-" + pkg + "-") && existsSync(join("/nix/store", n, "lib", soname)))
      if (name) paths.add(join("/nix/store", name, "lib"))
    }
    Object.assign(env, { NIX_LD: process.env.NIX_LD || join(lib, "ld.so"), NIX_LD_LIBRARY_PATH: [...paths].join(":") })
  }
  const old = mkdtempSync("/tmp/ichor-journal-before-")
  try {
    const archive = join(old, "source.tar")
    execFileSync("git", ["archive", "-o", archive, before], { cwd: root })
    execFileSync("tar", ["-xf", archive, "-C", old])
    symlinkSync(join(root, "node_modules"), join(old, "node_modules"), "dir")
    copyFileSync(join(root, page), join(old, page))
    for (const [mode, cwd, sha] of [["before", old, before], ["after", root, after]] as const) {
      console.log(mode, sha, shots)
      const run = spawnSync(process.execPath, [page], {
        cwd, env: { ...env, ICHOR_DECISION_MODE: mode }, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
      })
      if (run.error) throw run.error
      process.stdout.write(run.stdout)
      assert.equal(run.status, 0, mode + " capture failed: " + (run.signal ?? run.status))
      for (const [width, height, scale] of [[360, 800, 2], [390, 844, 2], [1440, 900, 1]] as const) {
        const file = join(shots, mode + "-" + width + ".png")
        const png = readFileSync(file)
        assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", file)
        assert.equal(png.readUInt32BE(16), width * scale, file)
        assert.equal(png.readUInt32BE(20), height * scale, file)
        if (mode === "after") {
          assert.ok(!png.equals(readFileSync(join(shots, "before-" + width + ".png"))), file)
          // Older page helpers save PNGs but silently ignore ICHOR_DECISION_PAIR.
          assert.ok(run.stdout.split("\n").some(line => line.startsWith(width + " ") && line.includes('{"changed":') && line.includes('"contrast":')),
            "Missing decision row pixel and contrast measurements at " + width)
        }
        const dir = join(parent, "q115-" + mode)
        mkdirSync(dir, { recursive: true })
        const saved = join(dir, mode + "-" + width + ".png")
        copyFileSync(file, saved)
        assert.ok(readFileSync(saved).equals(png), saved)
        console.log(saved, png.length, "bytes")
      }
    }
    console.log("Angel: run bun deploy/tests/decision-journal.ts --shots in the review checkout to retain all six PNGs in $HOME/ichor/shots/q115-{before,after}/")
  } finally {
    rmSync(shots, { recursive: true, force: true })
    rmSync(old, { recursive: true, force: true })
  }
  process.exit(0)
}

const home = mkdtempSync("/tmp/ichor-journal-")
process.env.ICHOR_HOME = home
process.env.ICHOR_OWNER = "account-ada@example.invalid"
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { get, save, remove, newId } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { live } = await import("../../src/auth.ts")
  const { setProjectRole, removePerson } = await import("../../src/access.ts")
  const { runWithOwnerSocket } = await import("../../src/owner-action.ts")
  const { answerQuestion, setAnswerHandler } = await import("../../src/ask.ts")
  const { buildSettledRepeat } = await import("../../src/answer-repeat.ts")
  const { say } = await import("../../src/shared.ts")
  const { search } = await import("../../src/search.ts")
  setAnswerHandler(undefined)

  function signIn(id: string, name: string) {
    const hash = newId(), email = id + "@example.invalid"
    save("user", { id, name, email, role: id === "account-ada" ? "owner" : "guest", at: 1 })
    privateTable("sessions").set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 600_000 })
    return live(hash)!
  }
  const ada = signIn("account-ada", "Ada"), pat = signIn("account-pat", "Pat"), sam = signIn("account-sam", "Sam")
  const project = "harbor"
  for (const id of [project, "island"]) {
    save("project", { id, name: id, url: "https://example.invalid", branch: "main", rule: "any", servers: [],
      push: "ask", members: id === project ? [pat.id, sam.id] : [],
      models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" } })
  }
  setProjectRole(ada, project, pat.id, "owner", 0)
  const decisions = (me: Me, text: string, scope?: string) =>
    search(me, { text, project: scope }).filter(h => h.kind === "decision")
  function one(me: Me, text: string, scope?: string) {
    const rows = decisions(me, text, scope)
    assert.equal(rows.length, 1, "one decision for " + text)
    return rows[0]!
  }
  function prompt(id: string, text: string): Question {
    return { id, n: 1, state: "open", kind: "asked", about: "other", who: "leader",
      at: 1, server: "local", thread: "private-thread", parts: [{ text, choices: [] }] }
  }
  const quest = (id: string) => get("quest", id)!
  const item = (id: string) => quest(id).questions![0]!
  function submit(me: Me, id: string, text: string) {
    const question = item(id).id
    assert.ok(runWithOwnerSocket(me, "answer", { quest: id, project, question, text },
      () => answerQuestion(id, question, text, "owner").ok))
  }

  const open = prompt("layout", "How should the progress report be laid out?")
  save("quest", { id: "dock", n: 7, project, title: "Dock layout", goal: "Plan", state: "paused", at: 1,
    round: 1, questions: [open] })
  assert.deepEqual(decisions(ada, "progress"), [])
  submit(pat, "dock", "Café columns")
  const accepted = privateTable<{ at: number }>("owner_receipts").get(item("dock").ownerAction!)!
  const first = one(ada, "q7 cafe")
  assert.deepEqual([first.project, first.quest, first.n, first.at], [project, "dock", 7, accepted.at])
  assert.deepEqual(first.decision, { action: "Answered", actor: { name: "Pat", role: "project" }, timeKnown: true })
  assert.ok(first.marks.some(([a, b]) => first.text.slice(a, b) === "Café"))
  for (const me of [pat, sam]) assert.deepEqual(search(me, { text: "cafe" }), [])
  assert.ok(!JSON.stringify(first).includes(item("dock").ownerAction!))

  const past = { ...prompt("past", "Which compass?"), state: "answered" as const, answer: "Sextant", task: 3,
    why: "failure-sentinel", by: "owner" as const }
  save("quest", { ...quest("dock"), id: "old", n: 8, title: "Navigation", questions: [past,
    { ...past, id: "keys", about: "keys", answer: "credential-sentinel" },
    { ...past, id: "masked", answer: "(hidden) mask-sentinel" },
    { ...past, id: "unsafe", answer: "password=unsafe-sentinel123" },
    { ...past, id: "suggested", answer: "Star chart", parts: [{ text: "Chart?", choices: [],
      suggestion: { text: "try", why: "suggestion-sentinel" } }] },
  ] })
  save("task", { id: "chart", quest: "old", n: 3, title: "Map", brief: "Plot", after: [], state: "done", tries: 1 })
  const old = one(ada, "sextant")
  assert.deepEqual([old.quest, old.at, old.decision], ["old", 0, { action: "Answered", task: "chart", timeKnown: false }])
  assert.equal(one(ada, "star chart").decision?.reason, undefined)
  assert.deepEqual(search(ada, { text: "sentinel" }), [])
  remove("task", "chart")
  assert.deepEqual(decisions(ada, "sextant"), [])

  const draft = { ...prompt("repeat-item", "How should the progress report be laid out?"),
    parts: [{ text: open.parts[0]!.text, choices: ["List", "Table"] }] }
  const auto = buildSettledRepeat(draft, { version: 1, decision: "report-layout-v1", source: "memory", sourceId: "layout",
    revision: "1", scope: "global", project, quest: "repeat", parts: draft.parts, answer: "List", reason: "Saved preference" }, 22)
  save("quest", { ...quest("dock"), id: "repeat", title: "Schedule", n: 9, questions: [auto], events: [] })
  const automatic = one(ada, "saved preference")
  assert.equal(automatic.at, 22)
  assert.deepEqual(automatic.decision, { action: "Answered automatically", automatic: true, reason: "Saved preference", timeKnown: true })
  submit(ada, "repeat", "Table")
  assert.equal(one(ada, "table").decision?.reason, undefined)
  save("quest", { ...quest("repeat"), questions: [{ ...item("repeat"), sent: true }] })
  save("user", { ...get("user", ada.id)!, name: "Adele" })
  submit(ada, "repeat", "List")
  const latest = one(ada, "q9 list")
  assert.deepEqual(latest.decision, { action: "Corrected", actor: { name: "Adele", role: "global" }, timeKnown: true })
  assert.deepEqual(decisions(ada, "q9 ada list"), [])
  assert.equal(one(ada, "q9 ada").decision?.actor?.name, "Ada")
  assert.deepEqual(decisions(ada, "saved preference"), [])
  save("quest", { ...quest("repeat"), questions: [{ ...item("repeat"), answer: "Unverified replacement" }] })
  assert.equal(one(ada, "replacement").decision?.actor, undefined)

  const actor = { id: pat.id, name: "Pat", role: "project" as const }
  const decision = { actor, action: "go" as const }
  for (const [id, workspace] of [["dock", project], ["reef", "island"]] as const) {
    save("quest", { ...quest("dock"), id, project: workspace, title: id, questions: id === "dock" ? quest("dock").questions : [],
      events: [{ what: "decision", at: 42, decision }, { what: "go", at: 42, decision, why: "diagnostic-sentinel" },
        { what: "decision", at: 43, decision: { actor, action: "back" } }] })
  }
  assert.equal(decisions(ada, "approved the plan").length, 2)
  assert.equal(one(ada, "approved the plan", "island").quest, "reef")
  assert.equal(one(sam, "approved the plan").quest, "dock")
  assert.deepEqual(decisions(sam, "took back"), [])
  assert.deepEqual(decisions(ada, "diagnostic-sentinel"), [])

  const ask = save("message", { id: newId(), project, from: "god", text: "Which pigment?", asks: true, at: Date.now() - 10 })
  const id = newId()
  await say(pat, { id, project, text: "Ultramarine", re: { message: ask.id }, media: [] })
  const reply = save("message", { ...get("message", id)!, became: { kind: "answer", quest: "dock" } })
  save("user", { ...get("user", pat.id)!, name: "Renamed" })
  setProjectRole(ada, project, pat.id, "member", get("project", project)!.peopleRev!)
  assert.deepEqual(one(ada, "cafe").decision, first.decision)
  const shared = one(sam, "pigment ultramarine")
  assert.deepEqual([shared.project, shared.quest, shared.n, shared.at, shared.decision?.message], [project, "dock", 7, reply.at, id])
  assert.deepEqual(shared.decision?.actor, { name: "Pat", role: "project" })
  assert.doesNotMatch(JSON.stringify([shared, first, latest, one(sam, "approved the plan")]),
    /account-|@example|ownerAction|answerActions|receipt|value_hash|private-thread|Renamed|sentinel/)
  save("message", { ...reply, conversationAnswer: undefined, note: undefined })
  const historic = one(sam, "ultramarine")
  assert.equal(historic.decision?.actor, undefined)
  assert.equal(historic.at, reply.at)
  assert.equal(historic.id, shared.id)
  save("message", { ...reply, ownerOnly: true })
  assert.deepEqual(search(sam, { text: "ultramarine" }), [])
  save("message", { ...reply, became: { kind: "answer", quest: "reef" } })
  for (const me of [ada, sam]) assert.deepEqual(decisions(me, "ultramarine"), [])
  save("message", { ...reply, text: "password=reply-sentinel123" })
  assert.deepEqual(search(ada, { text: "reply-sentinel" }), [])
  save("message", reply)
  save("message", { ...ask, ownerOnly: true })
  assert.deepEqual(search(sam, { text: "ultramarine" }), [])
  save("message", ask)
  removePerson(ada, project, sam.id)
  assert.deepEqual(search(sam, { text: "ultramarine" }), [])
  assert.equal(one(ada, "ultramarine").id, shared.id)
  remove("message", ask.id)
  assert.deepEqual(decisions(ada, "ultramarine"), [])
  remove("quest", "dock")
  assert.deepEqual(decisions(ada, "cafe"), [])
  console.log("PASS decision identities, corrections, unknown history, reasons, links and account isolation")
} finally {
  rmSync(home, { recursive: true, force: true })
}
