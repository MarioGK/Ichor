/**
 * Checks that `ichor state`, `ichor watch`, the API (/api/state, /api/quest) and Web Push notifications
 * all speak the exact same plain sentences from src/status.ts for every quest in deploy/made-up.ts.
 * Also proves importing deploy/ichor.ts runs nothing, older-server fallback works, --details exposes
 * raw reasons, exit codes stay unchanged, and guests never receive raw reasons.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { freePort } from "../side.ts"
import { formatState, formatWatch, HELP, questLine, statusOf, waits, type Full, type QuestWithSay, type State } from "../ichor.ts"
import { byKey, leaders, project, quests, tasks, titleOf } from "../made-up.ts"
import { say, taskSay, type Status } from "../../src/status.ts"
import type { Quest } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const GROUP_RANK = { you: 0, run: 1, wait: 2, done: 3 } as const

// 1. Importing deploy/ichor.ts ran nothing and exposed the pure formatting functions & unchanged stop list.
eq(waits.join(","), "asking,push?,stuck,paused,delivered,stopped", "ichor watch stop states unchanged")
need(HELP.includes("--details"), "CLI help must name --details")

const expectedById = new Map<string, Status>()
const expectedGuestById = new Map<string, Status>()
const tasksByQuest = new Map<string, typeof tasks>()
for (const t of tasks) {
  const list = tasksByQuest.get(t.quest)
  if (list) list.push(t)
  else tasksByQuest.set(t.quest, [t])
}
for (const q of quests) {
  const qTasks = (tasksByQuest.get(q.id) ?? []).slice().sort((a, b) => a.n - b.n)
  expectedById.set(q.id, say(q, qTasks, { ask: project.push === "ask", live: project.live, title: titleOf }))
  expectedGuestById.set(q.id, say(q, [], { guest: true, ask: project.push === "ask", live: project.live }))
}

// 2. Pure formatState() without a server: order (you -> run -> wait), exact header start without (why),
//    indented Now/Next/You sentences, and older-server fallback when `say` is absent.
{
  const stateWithSay: State = {
    version: "abcdef1234567890",
    projects: [project],
    quests: quests.map(q => ({ ...q, say: expectedById.get(q.id)! })),
    servers: [{ id: "north", ssh: null, on: true, working: 2 }],
  }
  const out = formatState(stateWithSay)
  const lines = out.split("\n")
  need(lines[0] === "Ichor abcdef123", `Bad state header: ${lines[0]}`)

  let lastRank = -1
  let openCount = 0
  for (let i = 0; i < lines.length; i++) {
    const m = /^  Q(\d+) ([^:]+): (.+)$/.exec(lines[i]!)
    if (!m) continue
    openCount++
    const n = Number(m[1])
    const q = quests.find(x => x.n === n)
    need(q, `Unknown quest line in formatState: ${lines[i]}`)
    need(q.state !== "delivered" && q.state !== "stopped", `Closed quest ${q.id} appeared in formatState`)
    eq(lines[i], `  ${questLine(q)}`, `Quest header must begin Q${q.n} ${q.state}: title without (why)`)
    const exp = expectedById.get(q.id)!
    eq(lines[i + 1], `    Now: ${exp.now}`, `${q.id} formatState Now`)
    eq(lines[i + 2], `    Next: ${exp.next}`, `${q.id} formatState Next`)
    eq(lines[i + 3], `    You: ${exp.you}`, `${q.id} formatState You`)
    if (q.why && q.why.length >= 16) {
      need(!lines[i]!.includes(q.why), `${q.id} leaked raw why into header`)
      need(!lines[i + 1]!.includes(q.why), `${q.id} leaked raw why into Now`)
    }
    const rank = GROUP_RANK[exp.group]
    need(rank >= lastRank, `Quest ${q.id} (group ${exp.group}) appeared out of order after rank ${lastRank}`)
    lastRank = rank
  }
  const expectedOpen = quests.filter(q => q.state !== "delivered" && q.state !== "stopped").length
  eq(openCount, expectedOpen, "formatState printed every open made-up quest")

  // Older server returns no `say`: formatState still computes plain sentences locally.
  const olderState: State = {
    version: "abcdef1234567890",
    projects: [project],
    quests: quests.map(q => ({ ...q })),
    servers: [],
  }
  const olderOut = formatState(olderState)
  for (const q of quests.filter(x => x.state !== "delivered" && x.state !== "stopped")) {
    const fallback = statusOf(q, [], project, quests)
    need(olderOut.includes(`  ${questLine(q)}\n    Now: ${fallback.now}\n    Next: ${fallback.next}\n    You: ${fallback.you}`), `Older-server fallback failed for ${q.id}`)
    if (q.why && q.why.length >= 16) need(!olderOut.includes(`(${q.why})`), `Older-server fallback put raw why in brackets for ${q.id}`)
  }
}

// 3. Pure formatWatch() without a server: same sentences, one-line tasks via taskSay, stable across time,
//    --details adds raw quest & task why, and older-server fallback works.
{
  for (const q of quests) {
    const qTasks = (tasksByQuest.get(q.id) ?? []).slice().sort((a, b) => a.n - b.n)
    const exp = expectedById.get(q.id)!
    const full: Full = { ...q, tasks: qTasks, say: exp }
    const plain = formatWatch(full)
    const plainAgain = formatWatch(full)
    eq(plain, plainAgain, `${q.id} formatWatch must be deterministic (no running time)`)
    const expectedPrefix = [questLine(q), `  Now: ${exp.now}`, `  Next: ${exp.next}`, `  You: ${exp.you}`].join("\n")
    need(plain.startsWith(expectedPrefix), `${q.id} formatWatch prefix mismatch:\n${plain}`)
    for (const t of qTasks) {
      const ts = taskSay(t, q, qTasks)
      const expectedLine = `  T${t.n} ${t.state}: ${ts.title}${ts.again ? ` — ${ts.again}` : ""}`
      need(plain.includes(expectedLine), `${q.id} T${t.n} formatWatch line mismatch.\nWanted: ${expectedLine}\nGot:\n${plain}`)
    }
    if (q.why && q.why.length >= 16) need(!plain.includes(q.why), `${q.id} plain formatWatch leaked raw quest why`)

    const detailed = formatWatch(full, { details: true })
    if (q.why) need(detailed.includes(`  Why: ${q.why}`), `${q.id} --details missing raw quest why`)

    // Older server fallback without `say` on Full.
    const olderWatch = formatWatch({ ...q, tasks: qTasks })
    const localExp = say(q, qTasks)
    need(olderWatch.includes(`  Now: ${localExp.now}`), `${q.id} formatWatch older-server fallback failed`)
  }

  // Specific check: retried task in working_tasks shows plain reason without --details and raw reason with --details.
  const qWork = byKey.working_tasks!
  const wTasks = (tasksByQuest.get(qWork.id) ?? []).slice().sort((a, b) => a.n - b.n)
  const wFull: Full = { ...qWork, tasks: wTasks, say: expectedById.get(qWork.id)! }
  const wPlain = formatWatch(wFull)
  const wDetails = formatWatch(wFull, { details: true })
  need(wPlain.includes("Another quest changed the same file, so it is being joined again."), `working_tasks plain watch missing plain retry reason:\n${wPlain}`)
  need(!wPlain.includes("Your branch does not merge with origin/main."), `working_tasks plain watch leaked raw retry reason:\n${wPlain}`)
  need(wDetails.includes("Your branch does not merge with origin/main."), `working_tasks --details watch missing raw retry reason:\n${wDetails}`)

  // Also check event-only fallback when t.why and t.tried are absent.
  const tEventOnly = { ...wTasks[3]!, why: undefined, tried: undefined }
  const wEventOnly: Full = { ...qWork, tasks: [...wTasks.slice(0, 3), tEventOnly, wTasks[4]!], say: expectedById.get(qWork.id)! }
  need(!formatWatch(wEventOnly).includes("Your branch does not merge with origin/main."), "Plain watch leaked event why")
  need(formatWatch(wEventOnly, { details: true }).includes("Your branch does not merge with origin/main."), "--details watch missing event-only why fallback")

  // Also check explicit task.why with and without --details.
  const tWithWhy = { ...wTasks[3]!, why: "RAW_TASK_FAILURE_REASON" }
  const wCustom: Full = { ...qWork, tasks: [...wTasks.slice(0, 3), tWithWhy, wTasks[4]!], say: expectedById.get(qWork.id)! }
  need(!formatWatch(wCustom).includes("RAW_TASK_FAILURE_REASON"), "Plain watch leaked t.why")
  need(formatWatch(wCustom, { details: true }).includes("RAW_TASK_FAILURE_REASON"), "--details watch missing t.why")

  // Done task, stuck task, delivered quest and stopped quest with tries: 2 and an `again` event must never say
  // "is being tried again" or "is being joined again" in `ichor watch`, while --details keeps raw reasons.
  const FALSE_AGAIN = /is being tried again|is being joined again/i
  for (const [label, qState, tState, expectStuck] of [
    ["done", "working", "done", false],
    ["stuck", "stuck", "stuck", true],
    ["delivered", "delivered", "done", false],
    ["stopped", "stopped", "running", false],
  ] as const) {
    const qCase: Quest = { ...qWork, id: `q-watch-${label}`, state: qState }
    const tCase = { ...wTasks[3]!, quest: qCase.id, state: tState, tries: 2 }
    const watchPlain = formatWatch({ ...qCase, tasks: [tCase] })
    const watchDet = formatWatch({ ...qCase, tasks: [tCase] }, { details: true })
    need(!FALSE_AGAIN.test(watchPlain), `formatWatch (${label}) wrongly showed present-tense retry wording:\n${watchPlain}`)
    if (expectStuck) need(watchPlain.toLowerCase().includes("stopped after several tries"), `formatWatch (${label}) missing stuck retry text:\n${watchPlain}`)
    need(watchDet.includes(tCase.why!), `formatWatch --details (${label}) missing raw why:\n${watchDet}`)
  }
}

// 4. Live local server + real CLI + Push notifications: same sentence for `now` across all three for every made-up quest.
{
  const tmp = mkdtempSync("/tmp/ichor-same-words-")
  const port = freePort()
  const url = `http://127.0.0.1:${port}`
  const cwd = join(import.meta.dir, "../..")
  const { fakeTs } = await import("../fake-ts.ts")
  const ts = fakeTs()
  const env = {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: tmp,
    ICHOR_PORT: `${port}`,
    ICHOR_HOST: "127.0.0.1",
    ICHOR_ORIGIN: url,
    ICHOR_OWNER: "owner@example.com",
    ICHOR_EMPTY: "1",
    ...ts.env,
  }

  // Seed all made-up data (shared with a guest so that their notifications are checked on the exact same quests).
  ts.seed("project", project)
  ts.seed("user", { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: Date.now() })
  ts.seed("user", { id: "u-guest", name: "Guest", email: "guest@example.com", role: "guest", at: Date.now() })
  const seedProc = Bun.spawn([process.execPath, "-e", `
    import { openStore, save, savePeople, settled } from "./src/store.ts"
    import { leaders, project, quests, tasks } from "./deploy/made-up.ts"
    await openStore()
    savePeople(project.id, ["u-guest"], [])
    for (const l of leaders) save("leader", l)
    for (const t of tasks) save("task", t)
    for (const q of quests) save("quest", q)
    await settled(2_000)
    process.exit(0)
  `], { cwd, env, stdout: "pipe", stderr: "pipe" })
  const [seedExit, seedErr] = await Promise.all([seedProc.exited, new Response(seedProc.stderr).text()])
  need(seedExit === 0, `Seeding made-up store failed: ${seedErr}`)

  const app = Bun.spawn([process.execPath, "src/main.ts"], { cwd, env, stdout: "pipe", stderr: "pipe" })
  try {
    for (const end = Date.now() + 30_000; ; ) {
      if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break
      need(Date.now() < end && app.exitCode === null, `Local Ichor did not start for same-words check (exit=${app.exitCode}).`)
      await Bun.sleep(25)
    }
    const key = readFileSync(`${tmp}/key`, "utf8").trim()
    const headers = { authorization: `Bearer ${key}` }

    const apiState = await (await fetch(`${url}/api/state`, { headers })).json() as State
    eq(apiState.quests.length, quests.length, "/api/state returned all made-up quests")
    const apiStateById = new Map<string, QuestWithSay>(apiState.quests.map(q => [q.id, q]))

    // Real `ichor state` CLI output.
    const cliEnv = { PATH: process.env.PATH!, HOME: tmp, ICHOR_URL: url, ICHOR_KEY: key }
    const cliState = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "state"], { cwd, env: cliEnv, stdout: "pipe", stderr: "pipe" })
    need(cliState.exitCode === 0, `ichor state failed: ${new TextDecoder().decode(cliState.stderr)}`)
    const cliStateOut = new TextDecoder().decode(cliState.stdout)

    // Real `ichor watch` exit codes, --details, `ichor quest`, and `ichor help`.
    const watchDeliv = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "watch", "Q6"], { cwd, env: cliEnv, stdout: "pipe", stderr: "pipe" })
    eq(watchDeliv.exitCode, 0, "ichor watch on delivered quest must exit 0")
    const watchDelivOut = new TextDecoder().decode(watchDeliv.stdout)
    need(watchDelivOut.includes(expectedById.get(byKey.delivered!.id)!.now) && watchDelivOut.includes("Commit "), `Unexpected watch delivered output:\n${watchDelivOut}`)

    const qStuck = byKey.stuck_plans!
    const watchStuck = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "watch", `Q${qStuck.n}`], { cwd, env: cliEnv, stdout: "pipe", stderr: "pipe" })
    eq(watchStuck.exitCode, 3, "ichor watch on stuck quest must exit 3")
    const watchStuckOut = new TextDecoder().decode(watchStuck.stdout)
    need(watchStuckOut.includes(expectedById.get(qStuck.id)!.now) && !watchStuckOut.includes("First plan: Task 1 failed."), `Plain watch stuck output wrong:\n${watchStuckOut}`)

    const watchDetails = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "watch", `Q${qStuck.n}`, "--details"], { cwd, env: cliEnv, stdout: "pipe", stderr: "pipe" })
    eq(watchDetails.exitCode, 3, "ichor watch --details on stuck quest must exit 3")
    const watchDetailsOut = new TextDecoder().decode(watchDetails.stdout)
    need(watchDetailsOut.includes(expectedById.get(qStuck.id)!.now) && watchDetailsOut.includes("First plan: Task 1 failed."), `--details watch missing raw why:\n${watchDetailsOut}`)

    const cliQuest = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "quest", `Q${qStuck.n}`], { cwd, env: cliEnv, stdout: "pipe", stderr: "pipe" })
    eq(cliQuest.exitCode, 0, "ichor quest failed")
    const cliQuestJson = JSON.parse(new TextDecoder().decode(cliQuest.stdout)) as Full
    eq(cliQuestJson.why, qStuck.why, "ichor quest must keep raw why")
    eq(cliQuestJson.say?.now, expectedById.get(qStuck.id)!.now, "ichor quest JSON must include say")

    const cliHelp = Bun.spawnSync([process.execPath, "deploy/ichor.ts", "help"], { cwd, env: cliEnv, stdout: "pipe", stderr: "pipe" })
    eq(cliHelp.exitCode, 0, "ichor help failed")
    need(new TextDecoder().decode(cliHelp.stdout).includes("--details"), "ichor help must mention --details")

    // Build Web Push payloads for every made-up quest in a child process reading the exact same seeded DB.
    const pushProc = Bun.spawn([process.execPath, "-e", `
      import { openStore } from "./src/store.ts"
      import { buildLiveItem, currentNeeds, decide, defaultPrefs, needsFor, tellsOf, WAIT_MS } from "./src/push.ts"
      import { quests } from "./deploy/made-up.ts"
      await openStore()
      const allNeeds = currentNeeds()
      const needByQuest = new Map(allNeeds.filter(n => n.quest).map(n => [n.quest, n]))
      // A member is told of their own wishes only, and none of these quests is theirs.
      const member = { id: "u-guest", owner: false, name: "Guest", email: "guest@example.com" }
      const memberTold = new Map(tellsOf(member, needsFor(member)).filter(n => n.quest).map(n => [n.quest, n]))
      const now = Date.UTC(2026, 5, 1, 12, 0, 0)
      const ownerDev = {
        id: "dev-owner", owner: true, endpoint: "https://fcm.googleapis.com/fcm/send/o",
        tz: "UTC", v: 2, prefs: { ...defaultPrefs(true), quiet: false }, visible: false, closesToday: 0,
      }
      const ownerLiveDev = { ...ownerDev, prefs: { ...ownerDev.prefs, live: true } }
      const guestDev = {
        id: "dev-guest", owner: false, endpoint: "https://fcm.googleapis.com/fcm/send/g",
        tz: "UTC", v: 2, prefs: { ...defaultPrefs(false), quiet: false }, visible: false, closesToday: 0,
      }
      const out = {}
      for (const q of quests) {
        const n = needByQuest.get(q.id)
        const ownerNeed = n ? decide({ now, device: ownerDev, needs: [n], seen: new Map([[n.key, now - WAIT_MS]]), told: [] }).send?.payload : undefined
        const liveItem = q.state === "delivered" ? buildLiveItem(q) : undefined
        const ownerLive = liveItem ? decide({ now, device: ownerLiveDev, needs: [], seen: new Map(), told: [], lives: [liveItem] }).send?.payload : undefined
        const g = memberTold.get(q.id)
        const guestRes = g ? decide({ now, device: guestDev, needs: [g], seen: new Map([[g.key, now - WAIT_MS]]), told: [] }).send?.payload : undefined
        out[q.id] = { need: n, owner: ownerNeed ?? ownerLive, guest: guestRes }
      }
      console.log(JSON.stringify(out))
      process.exit(0)
    `], { cwd, env, stdout: "pipe", stderr: "pipe" })
    const [pushExit, pushOut, pushErr] = await Promise.all([pushProc.exited, new Response(pushProc.stdout).text(), new Response(pushProc.stderr).text()])
    need(pushExit === 0, `Push payload check failed: ${pushErr}`)
    const pushById = JSON.parse(pushOut) as Record<string, {
      need?: { title: string; body: string; kind: string; question?: string }
      owner?: { title: string; body: string; kind: string; url: string }
      guest?: { title: string; body: string }
    }>

    // Cross-check EVERY made-up quest across /api/state, /api/quest, `ichor state` CLI, and Web Push notification.
    for (const q of quests) {
      const expected = expectedById.get(q.id)!
      const fromState = apiStateById.get(q.id)
      need(fromState?.say, `/api/state missing say for ${q.id}`)
      eq(fromState!.say!.now, expected.now, `/api/state say.now mismatch for ${q.id}`)
      eq(fromState!.say!.next, expected.next, `/api/state say.next mismatch for ${q.id}`)
      eq(fromState!.say!.you, expected.you, `/api/state say.you mismatch for ${q.id}`)
      eq(fromState!.say!.needs, expected.needs, `/api/state say.needs mismatch for ${q.id}`)
      eq(fromState!.say!.group, expected.group, `/api/state say.group mismatch for ${q.id}`)

      const fromQuest = await (await fetch(`${url}/api/quest/${q.id}`, { headers })).json() as Full
      need(fromQuest.say, `/api/quest/${q.id} missing say`)
      eq(fromQuest.say!.now, fromState!.say!.now, `/api/quest vs /api/state say.now mismatch for ${q.id}`)
      eq(fromQuest.say!.next, fromState!.say!.next, `/api/quest vs /api/state say.next mismatch for ${q.id}`)
      eq(fromQuest.say!.you, fromState!.say!.you, `/api/quest vs /api/state say.you mismatch for ${q.id}`)

      if (q.state !== "delivered" && q.state !== "stopped") {
        const block = `  ${questLine(q)}\n    Now: ${expected.now}\n    Next: ${expected.next}\n    You: ${expected.you}`
        need(cliStateOut.includes(block), `ichor state CLI missing exact same words for ${q.id}.\nWanted:\n${block}`)
      }

      const pushed = pushById[q.id]
      need(!pushed?.guest, `A member must never be told of a quest that is not their own: ${q.id}`)
      if (pushed?.need) {
        need(pushed.owner, `Missing owner push payload for needing quest ${q.id}`)
        eq(pushed.owner!.title, pushed.need.title, `Owner notification title must match openNeeds for ${q.id}`)
        eq(pushed.owner!.body, pushed.need.body, `Owner notification body must match openNeeds for ${q.id}`)
        need(!/^Quest \d+/.test(pushed.owner!.title), `Owner notification title must not start with Quest N for ${q.id}: ${pushed.owner!.title}`)
        if (pushed.need.question) {
          eq(pushed.owner.url, `/#inbox/${encodeURIComponent(pushed.need.question)}`, `Question notification target for ${q.id}`)
        }
        if (pushed.need.kind === "stuck" || pushed.need.kind === "model" || pushed.need.kind === "owner") {
          need(pushed.owner!.body.includes(expected.now), `Owner notification missing exact say.now for ${q.id}: ${pushed.owner!.body}`)
        }
      } else if (q.state === "delivered") {
        need(pushed?.owner && pushed.owner.kind === "live", `Missing opt-in live payload for delivered quest ${q.id}`)
        const outcome = q.report ? "was answered" : q.liveProof ? "is live" : "was delivered"
        need(pushed!.owner!.title.startsWith(`${project.name}: '`) && pushed!.owner!.title.endsWith("' " + outcome), `Delivery title format wrong for ${q.id}: ${pushed!.owner!.title}`)
        const wantBuilt = (q.built?.trim() ? q.built : expected.now).replace(/\s+/g, " ").trim()
        need(pushed!.owner!.body.length <= 300 && wantBuilt.startsWith(pushed!.owner!.body.replace(/…$/, "")), `Live body mismatch for ${q.id}: ${pushed!.owner!.body}`)
      } else {
        need(!pushed?.owner, `Non-needing quest ${q.id} (${q.state}) must not produce a push notification`)
      }
    }

    // Verify `say` is never persisted to TerraScale.
    const stored = JSON.stringify(ts.docs("quest"))
    need(!stored.includes('"say":{'), "say must never be stored in TerraScale")
  } finally {
    app.kill()
    await app.exited
    ts.close()
    rmSync(tmp, { recursive: true, force: true })
  }
}

console.log(`All same-words checks passed across all ${quests.length} made-up quests (ichor state, ichor watch, /api/state, /api/quest, push notifications, --details, fallback, guest privacy).`)
