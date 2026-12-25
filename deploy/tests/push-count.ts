/**
 * Checks deploy/push-count.ts on a small made-up history with a known result:
 * - plan approval (asking) that settles within 2m vs stays open;
 * - ready to finish (push? with delayed pushing) vs auto-push (passed + immediate pushing);
 * - stuck + delivered;
 * - model choice / owner wait (0 before, 1 now);
 * - three needs within 2m bundled into 1 notification;
 * - night quiet hours (22:00-07:00) merged into 1 morning summary;
 * - next-morning reminder (>= 8h) once and then quiet;
 * - old God "?" answers (lowest vs highest bounds) and explicit asks:true;
 * - 400-event cap tracking, CLI --file invocation, and zero message-text leakage.
 */
import { Database } from "bun:sqlite"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { countHistory, formatReport, type CountInput } from "../push-count.ts"
import { freePort } from "../side.ts"
import type { Message, Project, Quest } from "../../src/types.ts"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const eq = <T>(actual: T, expected: T, what: string) => {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const project: Project = {
  id: "p-ichor",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: { god: "a/m1", leader: "a/m1", party: "a/m1", judge: "a/m1", helper: "a/m1" },
}

// Day 1: 2026-06-10 UTC
const d1 = (h: number, m: number, s = 0) => Date.UTC(2026, 5, 10, h, m, s)
const d2 = (h: number, m: number, s = 0) => Date.UTC(2026, 5, 11, h, m, s)
const d3 = (h: number, m: number, s = 0) => Date.UTC(2026, 5, 12, h, m, s)

const quests: Quest[] = [
  // Q1: Plan approved in 1m (settled <2m -> before: 1 plan, now: 0), then auto-push (passed + immediate pushing -> 0 ready),
  //     then delivered (before: 1 delivered, now: 0).
  {
    id: "q1", n: 1, project: project.id, title: "Fast approve and auto push", goal: "g", state: "delivered", round: 1,
    at: d1(10, 0), ended: d1(10, 15),
    events: [
      { at: d1(10, 0), what: "posted" },
      { at: d1(10, 1), what: "planned" },
      { at: d1(10, 2), what: "go" },
      { at: d1(10, 5), what: "begun", n: 1 },
      { at: d1(10, 10), what: "passed", n: 1 },
      { at: d1(10, 10), what: "pushing" },
      { at: d1(10, 15), what: "delivered" },
    ],
  },

  // Q2: Plan waited 10m (before: 1 plan, now: 1 plan), then push? waited 5m (before: 1 ready, now: 1 ready), then delivered (before: 1 delivered, now: 0).
  {
    id: "q2", n: 2, project: project.id, title: "Ask plan and ask push", goal: "g", state: "delivered", round: 1,
    at: d1(11, 0), ended: d1(11, 40),
    events: [
      { at: d1(11, 0), what: "posted" },
      { at: d1(11, 5), what: "planned" },
      { at: d1(11, 15), what: "go" },
      { at: d1(11, 30), what: "passed", n: 1 },
      { at: d1(11, 35), what: "pushing" },
      { at: d1(11, 40), what: "delivered" },
    ],
  },

  // Q3: Model choice wait (cause: owner, why mentions model limit) stayed open 5m -> before: 0, now: 1 model!
  {
    id: "q3", n: 3, project: project.id, title: "Model limit choice", goal: "g", state: "delivered", round: 1,
    at: d1(12, 0), ended: d1(12, 30),
    events: [
      { at: d1(12, 0), what: "posted" },
      { at: d1(12, 5), what: "waits", cause: "owner", why: "Model reached its limit; choose another model." },
      { at: d1(12, 10), what: "on" },
      { at: d1(12, 30), what: "delivered" },
    ],
  },

  // Q4, Q5, Q6: Three needs within 2 minutes (13:00 asking, 13:00:30 push?, 13:01 stuck) ->
  // Before: 1 plan + 1 ready + 1 stuck = 3;
  // Now: Q4 (plan) + Q5 (ready) mature at 13:02 -> bundled into 1 ("2 things need you") while Q6 (stuck, self-settling)
  // waits its own 2 minutes until 13:03 -> 1 stuck! Wait: let's have Q4 (plan) at 13:00, Q5 (ready) at 13:00:30,
  // and Q6 (plan) at 13:01 so all 3 non-self-settling needs bundle into 1!
  {
    id: "q4", n: 4, project: project.id, title: "Bundle A", goal: "g", state: "stopped", round: 1,
    at: d1(13, 0), ended: d1(13, 10),
    events: [
      { at: d1(13, 0), what: "planned" },
      { at: d1(13, 10), what: "go" },
      { at: d1(13, 10), what: "stopped" },
    ],
  },
  {
    id: "q5", n: 5, project: project.id, title: "Bundle B", goal: "g", state: "delivered", round: 1,
    at: d1(13, 0), ended: d1(13, 15),
    events: [
      { at: d1(13, 0, 30), what: "passed", n: 1 },
      { at: d1(13, 10), what: "pushing" },
      { at: d1(13, 15), what: "delivered" },
    ],
  },
  {
    id: "q6", n: 6, project: project.id, title: "Bundle C", goal: "g", state: "stopped", round: 1,
    at: d1(13, 1), ended: d1(13, 10),
    events: [
      { at: d1(13, 1), what: "planned" },
      { at: d1(13, 10), what: "go" },
      { at: d1(13, 10), what: "stopped" },
    ],
  },

  // Q7: Stuck at 14:00 Day 1, never touched until 10:00 Day 3 ->
  // Before: 1 stuck;
  // Now: 1 stuck at 14:02 Day 1 + 1 morning reminder at 07:00 Day 2, then quiet on Day 3!
  {
    id: "q7", n: 7, project: project.id, title: "Long stuck", goal: "g", state: "stopped", round: 1,
    at: d1(14, 0), ended: d3(10, 0),
    events: [
      { at: d1(14, 0), what: "stuck", cause: "rounds", why: "Still failing." },
      { at: d3(10, 0), what: "stopped" },
    ],
  },

  // Q8 & Q9: Both hit during night quiet hours (23:00 Day 1 and 01:00 Day 2) ->
  // Before: 1 plan + 1 stuck = 2;
  // Now: held until 07:00 Day 2, where Q7 reminder + Q8 plan + Q9 stuck arrive as ONE morning bundle!
  // Wait: let's put Q8 & Q9 on Night 2 (23:00 Day 2 & 01:00 Day 3) so Q7's Day 2 morning reminder is tested separately!
  {
    id: "q8", n: 8, project: project.id, title: "Night plan", goal: "g", state: "stopped", round: 1,
    at: d2(23, 0), ended: d3(9, 0),
    events: [
      { at: d2(23, 0), what: "planned" },
      { at: d3(9, 0), what: "go" },
      { at: d3(9, 0), what: "stopped" },
    ],
  },
  {
    id: "q9", n: 9, project: project.id, title: "Night stuck", goal: "g", state: "stopped", round: 1,
    at: d3(1, 0), ended: d3(9, 0),
    events: [
      { at: d3(1, 0), what: "stuck", cause: "merge", why: "Conflict." },
      { at: d3(9, 0), what: "stopped" },
    ],
  },

  // Q22 (outside 1..21): must be ignored!
  {
    id: "q22", n: 22, project: project.id, title: "Future quest", goal: "g", state: "delivered", round: 1,
    at: d3(15, 0), ended: d3(16, 0),
    events: [
      { at: d3(15, 0), what: "planned" },
      { at: d3(15, 30), what: "go" },
      { at: d3(16, 0), what: "delivered" },
    ],
  },
]

const SECRET_TEXT = "TOP_SECRET_MESSAGE_BODY_NEVER_PRINT"

const messages: Message[] = [
  // Explicit asks:true God question at 16:00 Day 1, answered 10m later -> before: 1, nowLow: 1, nowHigh: 1
  { id: "m1", project: project.id, from: "god", text: `${SECRET_TEXT} Which logo?`, asks: true, at: d1(16, 0) },
  { id: "m2", project: project.id, from: "you", by: "owner", text: "First one.", at: d1(16, 10) },

  // Old God "?" message WITHOUT asks field at 17:00 Day 1, answered 10m later ->
  // Before: 1; nowLow: 0; nowHigh: 1!
  { id: "m3", project: project.id, from: "god", text: "Shall I also tidy the tests?", at: d1(17, 0) },
  { id: "m4", project: project.id, from: "you", by: "owner", text: "No thanks.", at: d1(17, 10) },

  // Old God "?" message WITHOUT asks field at 18:00 Day 1, answered within 1 minute ->
  // Before: 1; nowLow: 0; nowHigh: 0 (settled within 2 minutes even if it stopped work)!
  { id: "m5", project: project.id, from: "god", text: "Quick check?", at: d1(18, 0) },
  { id: "m6", project: project.id, from: "you", by: "owner", text: "Yep.", at: d1(18, 1) },

  // God message with asks:false and "?" -> never counts before or now!
  { id: "m7", project: project.id, from: "god", text: "Want anything else?", asks: false, at: d1(19, 0) },
]

const input: CountInput = {
  projects: [project],
  quests,
  messages,
}

const report = await countHistory(input, { workspace: "Ichor", from: 1, to: 21, tz: "UTC" })

eq(report.questCount, 9, "Only quests 1..21 counted (Q22 excluded)")
eq(report.explicitGodQuestions, 1, "Explicit asks:true count")
eq(report.ambiguousOldQuestions, 2, "Ambiguous old '?' count (m3 and m5)")

// Verify BEFORE counts:
// plan: Q1(1) + Q2(1) + Q4(1) + Q6(1) + Q8(1) = 5
// ready: Q2(1) + Q5(1) = 2
// stuck: Q7(1) + Q9(1) = 2
// model: 0 (before never notified on q.wants)
// delivered: Q1(1) + Q2(1) + Q3(1) + Q5(1) = 4
// question: m1(1) + m3(1) + m5(1) = 3
// total before = 16
eq(report.before.plan, 5, "Before plan")
eq(report.before.ready, 2, "Before ready")
eq(report.before.stuck, 2, "Before stuck")
eq(report.before.model, 0, "Before model")
eq(report.before.delivered, 4, "Before delivered")
eq(report.before.question, 3, "Before question")
eq(report.before.total, 16, "Before total")

// Verify NOW LOW counts:
// Q1: plan settled in 1m (0), auto-push (0), delivered (0)
// Q2: 1 plan (11:07), 1 ready (11:32), delivered (0)
// Q3: 1 model (12:07), delivered (0)
// Q4+Q5+Q6: bundled at 13:02 -> 1 bundled
// Q7: 1 stuck (14:02 Day 1) + 1 morning reminder (07:00 Day 2) -> quiet on Day 3
// m1: 1 question (16:02 Day 1)
// m3, m5: ignored in low
// Q8+Q9: quiet night Day 2 -> bundled at 07:00 Day 3 -> 1 bundled
// Total nowLow = 1 plan + 1 ready + 1 model + 1 stuck + 1 question + 2 bundled + 1 reminder = 8
eq(report.nowLow.plan, 1, "Now low plan")
eq(report.nowLow.ready, 1, "Now low ready")
eq(report.nowLow.model, 1, "Now low model")
eq(report.nowLow.stuck, 1, "Now low stuck")
eq(report.nowLow.delivered, 0, "Now low delivered")
eq(report.nowLow.question, 1, "Now low question")
eq(report.nowLow.bundled, 2, "Now low bundled")
eq(report.nowLow.reminder, 1, "Now low reminder")
eq(report.nowLow.total, 8, "Now low total")

// Verify NOW HIGH counts:
// Same as nowLow + m3 (stayed open 10m -> +1 question); m5 settled in 1m -> +0!
// Total nowHigh = 9
eq(report.nowHigh.question, 2, "Now high question (m1 + m3, m5 settled <2m)")
eq(report.nowHigh.total, 9, "Now high total")

// Verify formatted output mentions caveats and NEVER leaks message text.
const formatted = formatReport(report)
need(formatted.includes("What cannot be known from the past:"), "Missing caveats section")
need(formatted.includes("400 events"), "Missing 400-event cap caveat")
need(formatted.includes("Now low") && formatted.includes("Now high"), "Missing low/high columns")
need(!formatted.includes(SECRET_TEXT), "Formatted output leaked message text!")

// Verify CLI --file execution end-to-end.
const tmp = mkdtempSync(join(tmpdir(), "ichor-push-count-test-"))
try {
  const file = join(tmp, "state.json")
  writeFileSync(file, JSON.stringify(input))
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "../push-count.ts"), "--file", file, "--workspace", "Ichor", "--tz", "UTC"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: tmp },
  })
  eq(run.exitCode, 0, `CLI exited ${run.exitCode}: ${run.stderr.toString()}`)
  const out = run.stdout.toString()
  need(out.includes("Total per device") && out.includes("16") && out.includes("8") && out.includes("9"), `Unexpected CLI output:\n${out}`)
  need(!out.includes(SECRET_TEXT), "CLI output leaked message text!")

  // Missing key without --file exits non-zero cleanly.
  const noKey = Bun.spawnSync([process.execPath, join(import.meta.dir, "../push-count.ts")], {
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: tmp },
  })
  need(noKey.exitCode !== 0 && noKey.stderr.toString().includes("No key found"), `Expected missing-key error, got exit=${noKey.exitCode}`)

  // Live mode against a throwaway Ichor subprocess with 305 messages (verifies /api/state + /open/KEY + /live hello + "older" paging).
  const liveHome = mkdtempSync(join(tmpdir(), "ichor-push-count-live-"))
  const db = new Database(join(liveHome, "ichor.db"), { create: true })
  db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
  db.run("CREATE TABLE IF NOT EXISTS outbox (kind TEXT, id TEXT, json TEXT, rev INTEGER, PRIMARY KEY (kind, id))")
  const putDoc = db.query("INSERT INTO docs VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET json = excluded.json")
  db.run("BEGIN")
  putDoc.run("project", project.id, JSON.stringify(project))
  putDoc.run("quest", "q1", JSON.stringify(quests[1]!)) // Q2: 1 plan, 1 ready, 1 delivered before; 1 plan, 1 ready now
  // Oldest message (beyond first 300-message hello page!) is an explicit God question answered 10m later:
  putDoc.run("message", "000000000000000000000001", JSON.stringify({
    id: "000000000000000000000001", project: project.id, from: "god", text: `${SECRET_TEXT} Older question?`, asks: true, at: d1(10, 0),
  }))
  putDoc.run("message", "000000000000000000000002", JSON.stringify({
    id: "000000000000000000000002", project: project.id, from: "you", by: "owner", text: "Answer", at: d1(10, 10),
  }))
  // 303 filler messages after that so hello only brings the newest 300 and push-count MUST page via "older":
  for (let i = 0; i < 303; i++) {
    const id = String(i + 3).padStart(24, "0")
    putDoc.run("message", id, JSON.stringify({
      id, project: project.id, from: "god", text: `Update ${i}`, asks: false, at: d1(10, 20) + i * 1_000,
    }))
  }
  db.run("COMMIT")
  db.close()

  const port = freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const srv = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: join(import.meta.dir, "../.."),
    stdout: "ignore",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!, HOME: liveHome, ICHOR_HOME: liveHome, ICHOR_EMPTY: "1",
      ICHOR_HOST: "127.0.0.1", ICHOR_PORT: String(port), ICHOR_ORIGIN: baseUrl,
    },
  })
  try {
    let ok = false
    for (let i = 0; i < 600; i++) {
      if (await fetch(`${baseUrl}/health`).then(r => r.ok, () => false)) { ok = true; break }
      await Bun.sleep(50)
    }
    need(ok, "Throwaway Ichor for push-count live test did not become healthy")
    const liveKey = readFileSync(join(liveHome, "key"), "utf8").trim()
    const liveRun = Bun.spawnSync([process.execPath, join(import.meta.dir, "../push-count.ts"), "--workspace", "Ichor", "--tz", "UTC"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH!, HOME: tmp, ICHOR_URL: baseUrl, ICHOR_KEY: liveKey },
    })
    eq(liveRun.exitCode, 0, `Live push-count failed: ${liveRun.stderr.toString()}`)
    const liveOut = liveRun.stdout.toString()
    need(liveOut.includes("305 messages"), `Expected all 305 messages via hello+older, got:\n${liveOut}`)
    need(liveOut.includes("God question") && liveOut.includes("Total per device"), `Missing rows in live output:\n${liveOut}`)
    need(!liveOut.includes(SECRET_TEXT) && !liveOut.includes(liveKey), "Live push-count leaked secret or message text!")
  } finally {
    srv.kill()
    await srv.exited
    rmSync(liveHome, { recursive: true, force: true })
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log("All push-count tests passed (before=16, now=8..9, 2m settle, bundling, night quiet, morning reminder, ambiguous old '?', CLI --file + live hello/older paging, no leaks).")
