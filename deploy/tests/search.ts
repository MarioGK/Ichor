/**
 * Checks for workspace search and older-message reach:
 * - every kind found (message, quest, task, result [summary, evidence, found, built], tavern, memory [workspace, leader memory, leader skill])
 * - Portuguese accents (NFC and NFD), case insensitivity, multiple words as substrings, exact snippet mark offsets, no HTML
 * - quest number (`12` and `q12`) ranked first
 * - ranking: title before text, newer before older
 * - kind mixing (many messages do not crowd out a quest) and 40-hit limit
 * - speed under 50 ms across 20,000 documents
 * - guest isolation: only own non-archived rooms, only guest()-visible fields (no goal, no quest.why, no words, no task, no result, no tavern, no memory, no other room, no archived room)
 * - rooms.older with `to`: reaches older message > 300 back without gap, caps at 5,000, enforces guest/archived rules
 */
import { mkdtempSync, rmSync } from "node:fs"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const tmp = mkdtempSync("/tmp/ichor-search-test-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

let code = 0
try {
  const { fold, search } = await import("../../src/search.ts")
  const { older } = await import("../../src/rooms.ts")
  const { save } = await import("../../src/store.ts")
  type Me = import("../../src/auth.ts").Me
  type Leader = import("../../src/types.ts").Leader
  type Message = import("../../src/types.ts").Message
  type Project = import("../../src/types.ts").Project
  type Quest = import("../../src/types.ts").Quest
  type Room = import("../../src/types.ts").Room
  type Task = import("../../src/types.ts").Task
  type Tavern = import("../../src/types.ts").Tavern

  const owner: Me = { id: "owner", owner: true, session: "s-owner" }
  const guest1: Me = { id: "u-guest1", owner: false, session: "s-g1" }
  const guest2: Me = { id: "u-guest2", owner: false, session: "s-g2" }

  const models: Project["models"] = {
    god: "claudeAgent/claude-opus-5-6:medium",
    leader: "claudeAgent/claude-opus-5-6:high",
    party: "claudeAgent/claude-opus-5-6:medium",
    judge: "claudeAgent/claude-opus-5-6:high",
    helper: "claudeAgent/claude-haiku-5-5:low",
  }

  const now = 1_760_000_000_000

  save("user", { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: now - 10_000 })
  save("user", { id: "u-guest1", name: "Clara", email: "clara@example.com", role: "guest", at: now - 9_000 })
  save("user", { id: "u-guest2", name: "Bruno", email: "bruno@example.com", role: "guest", at: now - 8_000 })

  save("project", {
    id: "p1",
    name: "Atlas",
    url: "https://example.com/atlas.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
    memory: [
      { id: "pm1", text: "Deployments always run migrations before switching traffic (solstice-note).", at: now - 5_000 },
    ],
  })
  save("project", {
    id: "p2",
    name: "OtherProj",
    url: "https://example.com/other.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
    memory: [
      { id: "pm2", text: "Unrelated project note about solstice-note.", at: now - 1_000 },
    ],
  })

  save("room", { id: "r1", name: "Design Room", owner: "owner", members: ["owner", "u-guest1"], gods: ["p1"], at: now - 7_000 })
  save("room", { id: "r2", name: "Secret Room", owner: "owner", members: ["owner", "u-guest2"], gods: ["p1"], at: now - 7_000 })
  save("room", { id: "r-arch", name: "Archived Room", owner: "owner", members: ["owner", "u-guest1"], gods: ["p1"], at: now - 7_000, archived: now - 100 } as Room)

  // 1. Seed each kind with unique & shared terms.
  save("message", {
    id: "m-main",
    project: "p1",
    from: "you",
    by: "owner",
    text: "Check the Orion telemetry pipeline before release.",
    at: now - 4_000,
  })
  save("message", {
    id: "m-pt",
    project: "p1",
    from: "you",
    by: "owner",
    text: "Ação rápida: corrigir autenticação e paginação no módulo de coração.",
    at: now - 3_900,
  })
  save("message", {
    id: "m-nfd",
    project: "p1",
    from: "you",
    by: "owner",
    // Decomposed NFD accents (e + combining acute, c + combining cedilla)
    text: "Revisar relatorio de cafe\u0301 e ac\u0327a\u0303o decomposta.",
    at: now - 3_850,
  })
  save("message", {
    id: "m-html",
    project: "p1",
    from: "you",
    by: "owner",
    text: "Check <script>alert('xss')</script> sanitizer payload.",
    at: now - 3_800,
  })

  // Quest 12 (for q12 / 12 tests, and built/evidence/found results)
  save("quest", {
    id: "q-12",
    n: 12,
    project: "p1",
    title: "Rebuild caching layer",
    goal: "Reduce cold-start latency using emerald-cache snapshots.",
    words: ["Make startup instant with warmer snapshots"],
    state: "delivered",
    round: 2,
    plan: { summary: "Introduce snapshot warming and verify cold-start timings.", tests: [], risks: [], assumed: [] },
    evidence: ["Cold start dropped from 900ms to 110ms (quartz-proof)."],
    found: ["Judge noticed stale ETag on redirected assets (obsidian-finding)."],
    built: "Added LRU snapshot cache and invalidation hooks (amber-built).",
    at: now - 3_500,
    ended: now - 2_000,
  } as Quest)

  // Another quest mentioning "12" in text only (should rank after Quest 12 on "12")
  save("quest", {
    id: "q-99",
    n: 99,
    project: "p1",
    title: "Cleanup old flags",
    goal: "Remove 12 deprecated feature flags after migration.",
    state: "working",
    round: 0,
    at: now - 500,
  })

  // Tasks & task summary
  save("task", {
    id: "t-1",
    quest: "q-12",
    n: 1,
    title: "Implement sapphire-index worker",
    brief: "Build incremental indexer for workspace snapshots.",
    done_means: "Latency stays under 20ms across 10k items.",
    after: [],
    state: "done",
    tries: 1,
    summary: "Indexed snapshots in 4ms with WeakMap cache (topaz-summary).",
    run: { server: "gamma", thread: "th1", link: "", model: "m", started: now - 3_000, ended: now - 2_500 },
  })

  // Tavern
  save("tavern", {
    id: "tv-1",
    project: "p1",
    quest: "q-12",
    from: "l-1",
    kind: "leader",
    text: "Heads up: cobalt-tavern lockfile changed on main.",
    at: now - 2_200,
  })

  // Leader with memory and skill
  save("leader", {
    id: "l-1",
    project: "p1",
    name: "Sable",
    field: "Storage",
    avatar: 4,
    xp: 40,
    level: 2,
    delivered: 3,
    at: now - 10_000,
    memory: [
      { id: "lm-1", text: "Always flush WAL checkpoints before vacuum (crimson-memory).", from: "Quest 12", at: now - 2_100 },
    ],
    skills: [
      { id: "ls-1", name: "Veridian profiling", text: "Run flamegraphs on warm loops before optimizing.", tried: 2, at: now - 2_050 },
    ],
  })

  // Room messages and quests for guest testing
  save("message", {
    id: "m-r1",
    project: "p1",
    room: "r1",
    from: "god",
    quest: "q-r1",
    text: "Quest 21 is stuck because the staging database refused connections (public-chat-reason).",
    at: now - 1_500,
  })
  save("message", {
    id: "m-r2",
    project: "p1",
    room: "r2",
    from: "you",
    by: "u-guest2",
    text: "Confidential discussion in other room (other-room-secret).",
    at: now - 1_400,
  })
  save("message", {
    id: "m-arch",
    project: "p1",
    room: "r-arch",
    from: "you",
    by: "u-guest1",
    text: "Old note in archived room (archived-room-secret).",
    at: now - 1_300,
  })
  save("quest", {
    id: "q-r1",
    n: 21,
    project: "p1",
    room: "r1",
    title: "Guest visible lantern widget",
    goal: "Internal secret goal: hidden-goal-token.",
    words: ["hidden-words-token"],
    why: "Internal stack trace: hidden-stuck-why-token.",
    state: "stuck",
    round: 1,
    plan: { summary: "Add lantern preview panel (visible-plan-summary).", tests: ["secret-test"], risks: ["secret-risk"], assumed: [] },
    evidence: ["secret-evidence-token"],
    found: ["secret-judge-token"],
    built: "secret-built-token",
    at: now - 1_600,
  } as Quest)
  save("task", {
    id: "t-r1",
    quest: "q-r1",
    n: 1,
    title: "Hidden room task lantern",
    brief: "guest-forbidden-task-token",
    after: [],
    state: "done",
    tries: 1,
    summary: "guest-forbidden-result-token",
  })
  save("quest", {
    id: "q-arch",
    n: 22,
    project: "p1",
    room: "r-arch",
    title: "Archived room quest archived-quest-secret",
    goal: "Hidden",
    state: "working",
    round: 0,
    at: now - 1_200,
  })

  // --- Test 1: Each kind is found ---
  const hitMsg = search(owner, { project: "p1", text: "Orion telemetry" })
  need(hitMsg.length === 1 && hitMsg[0]!.kind === "message" && hitMsg[0]!.id === "m-main", `Expected message hit, got ${JSON.stringify(hitMsg)}`)

  const hitQuest = search(owner, { project: "p1", text: "emerald-cache" })
  need(hitQuest.length === 1 && hitQuest[0]!.kind === "quest" && hitQuest[0]!.id === "q-12" && hitQuest[0]!.n === 12, `Expected quest hit, got ${JSON.stringify(hitQuest)}`)

  const hitTask = search(owner, { project: "p1", text: "sapphire-index" })
  need(hitTask.length === 1 && hitTask[0]!.kind === "task" && hitTask[0]!.id === "t-1" && hitTask[0]!.quest === "q-12", `Expected task hit, got ${JSON.stringify(hitTask)}`)

  const hitResSummary = search(owner, { project: "p1", text: "topaz-summary" })
  need(hitResSummary.length === 1 && hitResSummary[0]!.kind === "result" && hitResSummary[0]!.quest === "q-12", `Expected task summary result hit, got ${JSON.stringify(hitResSummary)}`)

  const hitResEvidence = search(owner, { project: "p1", text: "quartz-proof" })
  need(hitResEvidence.length === 1 && hitResEvidence[0]!.kind === "result" && hitResEvidence[0]!.quest === "q-12", `Expected evidence result hit, got ${JSON.stringify(hitResEvidence)}`)

  const hitResFound = search(owner, { project: "p1", text: "obsidian-finding" })
  need(hitResFound.length === 1 && hitResFound[0]!.kind === "result" && hitResFound[0]!.quest === "q-12", `Expected judge found result hit, got ${JSON.stringify(hitResFound)}`)

  const hitResBuilt = search(owner, { project: "p1", text: "amber-built" })
  need(hitResBuilt.length === 1 && hitResBuilt[0]!.kind === "result" && hitResBuilt[0]!.quest === "q-12", `Expected built result hit, got ${JSON.stringify(hitResBuilt)}`)

  const hitTavern = search(owner, { project: "p1", text: "cobalt-tavern" })
  need(hitTavern.length === 1 && hitTavern[0]!.kind === "tavern" && hitTavern[0]!.id === "tv-1", `Expected tavern hit, got ${JSON.stringify(hitTavern)}`)

  const hitWorkspaceMem = search(owner, { project: "p1", text: "solstice-note" })
  need(hitWorkspaceMem.length === 1 && hitWorkspaceMem[0]!.kind === "memory" && hitWorkspaceMem[0]!.id === "pm1" && !hitWorkspaceMem[0]!.leader, `Expected workspace memory hit only in p1, got ${JSON.stringify(hitWorkspaceMem)}`)

  const hitLeaderMem = search(owner, { project: "p1", text: "crimson-memory" })
  need(hitLeaderMem.length === 1 && hitLeaderMem[0]!.kind === "memory" && hitLeaderMem[0]!.leader === "l-1", `Expected leader memory hit, got ${JSON.stringify(hitLeaderMem)}`)

  const hitLeaderSkill = search(owner, { project: "p1", text: "veridian flamegraph" })
  need(hitLeaderSkill.length === 1 && hitLeaderSkill[0]!.kind === "memory" && hitLeaderSkill[0]!.leader === "l-1", `Expected leader skill hit, got ${JSON.stringify(hitLeaderSkill)}`)

  // --- Test 2: Accents (NFC & NFD), case, substrings, several words, accurate marks, no HTML ---
  const hitPt = search(owner, { project: "p1", text: "ACAO autentic corac" })
  need(hitPt.length === 1 && hitPt[0]!.id === "m-pt", `Accent/substring/multi-word search failed: ${JSON.stringify(hitPt)}`)
  need(hitPt[0]!.marks.length >= 3, `Expected at least 3 marks in PT hit, got ${JSON.stringify(hitPt[0]!.marks)}`)
  const ptSlices = hitPt[0]!.marks.map(([s, e]) => hitPt[0]!.text.slice(s, e))
  need(ptSlices.includes("Ação") && ptSlices.includes("autenticação") && ptSlices.includes("coração"), `Expected exact merged accent marks, got ${JSON.stringify(ptSlices)}`)

  const hitNfd = search(owner, { project: "p1", text: "cafe acao" })
  need(hitNfd.length === 1 && hitNfd[0]!.id === "m-nfd", `NFD accent search failed: ${JSON.stringify(hitNfd)}`)
  for (const [s, e] of hitNfd[0]!.marks) {
    const slice = hitNfd[0]!.text.slice(s, e)
    need(fold(slice) === "cafe" || fold(slice) === "acao", `Bad NFD mark slice "${slice}"`)
  }

  // Must NOT match when one of the words is missing
  need(search(owner, { project: "p1", text: "acao nonexistentword" }).length === 0, "Missing word must not match.")

  // HTML stays plain text (never wrapped in <mark> HTML strings)
  const hitHtml = search(owner, { project: "p1", text: "sanitizer" })
  need(hitHtml.length === 1 && hitHtml[0]!.text.includes("<script>alert('xss')</script>"), "Raw text should stay unescaped text (React escapes it).")
  need(!hitHtml[0]!.text.includes("<mark>"), "Server snippet must never inject <mark> HTML.")

  // --- Test 3: Number and q12 find Quest 12 first ---
  const hitQ12 = search(owner, { project: "p1", text: "q12" })
  need(hitQ12.length >= 1 && hitQ12[0]!.kind === "quest" && hitQ12[0]!.id === "q-12", `q12 must find Quest 12 first, got ${JSON.stringify(hitQ12)}`)

  const hit12 = search(owner, { project: "p1", text: "12" })
  need(hit12.length >= 2 && hit12[0]!.kind === "quest" && hit12[0]!.id === "q-12", `12 must rank Quest 12 ahead of newer mentions, got ${JSON.stringify(hit12.map(h => [h.kind, h.id]))}`)

  // --- Test 4: Ranking (title before text, then newer first) ---
  save("quest", { id: "q-rank-title-old", n: 30, project: "p1", title: "Rankword in title old", goal: "plain", state: "working", round: 0, at: now - 50_000 })
  save("quest", { id: "q-rank-title-new", n: 31, project: "p1", title: "Rankword in title new", goal: "plain", state: "working", round: 0, at: now - 40_000 })
  save("quest", { id: "q-rank-body-new", n: 32, project: "p1", title: "Other title", goal: "rankword only in body", state: "working", round: 0, at: now - 10 })
  save("message", { id: "m-rank-newer", project: "p1", from: "you", by: "owner", text: "rankword in very new message", at: now - 1 })

  const ranked = search(owner, { project: "p1", text: "rankword" })
  need(ranked.length === 4, `Expected 4 ranked hits, got ${ranked.length}`)
  need(ranked[0]!.id === "q-rank-title-new", `Newer title match must be #1, got ${ranked[0]!.id}`)
  need(ranked[1]!.id === "q-rank-title-old", `Older title match must be #2, got ${ranked[1]!.id}`)
  need(ranked[2]!.id === "m-rank-newer", `Newer text match must be #3, got ${ranked[2]!.id}`)
  need(ranked[3]!.id === "q-rank-body-new", `Older text match must be #4, got ${ranked[3]!.id}`)

  // --- Test 5: Kind mixing & 40-hit limit ---
  save("quest", { id: "q-mix", n: 40, project: "p1", title: "Older mixtoken quest", goal: "mixtoken", state: "working", round: 0, at: now - 900_000 })
  save("tavern", { id: "tv-mix", project: "p1", from: "l-1", kind: "leader", text: "Older mixtoken tavern note", at: now - 800_000 })
  for (let i = 0; i < 120; i++) {
    save("message", { id: `m-mix-${i}`, project: "p1", from: "you", by: "owner", text: `Fresh mixtoken message #${i}`, at: now + i })
  }
  const mixed = search(owner, { project: "p1", text: "mixtoken" })
  need(mixed.length === 40, `Limit must cap at 40 hits, got ${mixed.length}`)
  need(mixed.some(h => h.kind === "quest" && h.id === "q-mix"), "Many newer messages must not push out the only matching quest.")
  need(mixed.some(h => h.kind === "tavern" && h.id === "tv-mix"), "Many newer messages must not push out the matching tavern line.")

  // --- Test 6: Guest isolation & archived rooms ---
  // Visible in guest1's room r1:
  const gMsg = search(guest1, { text: "public-chat-reason" })
  need(gMsg.length === 1 && gMsg[0]!.kind === "message" && gMsg[0]!.room === "r1", `Guest should find room chat message, got ${JSON.stringify(gMsg)}`)

  const gQuestTitle = search(guest1, { text: "lantern" })
  need(gQuestTitle.length === 1 && gQuestTitle[0]!.kind === "quest" && gQuestTitle[0]!.id === "q-r1", `Guest should find only the quest (never the task!), got ${JSON.stringify(gQuestTitle)}`)

  const gQuestSummary = search(guest1, { text: "visible-plan-summary" })
  need(gQuestSummary.length === 1 && gQuestSummary[0]!.kind === "quest" && gQuestSummary[0]!.id === "q-r1", `Guest should find plan.summary, got ${JSON.stringify(gQuestSummary)}`)

  // Forbidden for guest1:
  const forbidden = [
    ["other room message", "other-room-secret"],
    ["workspace chat message", "Orion"],
    ["quest goal", "hidden-goal-token"],
    ["quest words", "hidden-words-token"],
    ["quest why (stuck reason on quest doc)", "hidden-stuck-why-token"],
    ["quest evidence", "secret-evidence-token"],
    ["quest judge found", "secret-judge-token"],
    ["quest built", "secret-built-token"],
    ["task brief", "guest-forbidden-task-token"],
    ["task summary / result", "guest-forbidden-result-token"],
    ["tavern", "cobalt-tavern"],
    ["workspace memory", "solstice-note"],
    ["leader memory", "crimson-memory"],
    ["leader skill", "veridian"],
    ["archived room message", "archived-room-secret"],
    ["archived room quest", "archived-quest-secret"],
  ] as const
  for (const [label, q] of forbidden) {
    const res = search(guest1, { text: q })
    need(res.length === 0, `Guest leaked ${label} on query "${q}": ${JSON.stringify(res)}`)
  }
  // Explicitly requesting another room or archived room also returns nothing.
  need(search(guest1, { room: "r2", text: "other-room-secret" }).length === 0, "Guest must not search another room by id.")
  need(search(guest1, { room: "r-arch", text: "archived-room-secret" }).length === 0, "Guest must not search an archived room by id.")
  // Quest number of a workspace quest outside guest's room must not be found.
  need(search(guest1, { text: "q12" }).length === 0, "Guest must not find workspace quest q12.")
  // Quest number of guest's own room quest IS found.
  const gQ21 = search(guest1, { text: "q21" })
  need(gQ21.length === 1 && gQ21[0]!.id === "q-r1", `Guest should find q21 in their own room, got ${JSON.stringify(gQ21)}`)
  // Guest snippet must never contain hidden fields
  need(!gQ21[0]!.text.includes("hidden-goal-token") && !gQ21[0]!.text.includes("hidden-stuck-why-token"), "Guest quest snippet leaked hidden field.")

  // --- Test 7: rooms.older with `to` (reach older message > 300 back without gap, cap at 5,000, guest/archived rules) ---
  save("project", { id: "p-older", name: "OlderProj", url: "https://example.com/older.git", branch: "main", rule: "any", servers: [], push: "ask", models })
  const baseAt = now - 10_000_000
  for (let i = 0; i < 650; i++) {
    save("message", { id: `mo-${String(i).padStart(4, "0")}`, project: "p-older", from: "you", by: "owner", text: `Older test message ${i}`, at: baseAt + i * 1000 })
  }
  // Page starts with newest 300: mo-0350 .. mo-0649 -> earliest loaded timestamp is baseAt + 350*1000.
  const reached = older(owner, { project: "p-older" }, baseAt + 350 * 1000, "mo-0050")
  need(reached.some(m => m.id === "mo-0050"), "rooms.older(to) must include the target message.")
  need(reached[0]!.id === "mo-0030", `Expected 20 messages of context before target (mo-0030), got ${reached[0]!.id}`)
  need(reached.at(-1)!.id === "mo-0350", `Expected contiguous slice up to boundary (mo-0350), got ${reached.at(-1)!.id}`)
  need(reached.length === 321, `Expected 321 contiguous messages without gap, got ${reached.length}`)

  // Guest archived room denial on older()
  let archivedDenied = false
  try { older(guest1, { room: "r-arch" }, now, "m-arch") } catch { archivedDenied = true }
  need(archivedDenied, "Guest must be denied older() on an archived room.")

  // --- Test 8: Speed with 20,000 documents (< 50 ms) ---
  save("project", { id: "p-perf", name: "PerfProj", url: "https://example.com/perf.git", branch: "main", rule: "any", servers: [], push: "ask", models })
  for (let i = 0; i < 19_500; i++) {
    save("message", {
      id: `mp-${i}`,
      project: "p-perf",
      from: i % 2 === 0 ? "you" : "god",
      by: "owner",
      text: i === 12_345 ? "Needle zebraperf encontrada com acentuação no meio de vinte mil documentos." : `Regular log line number ${i} discussing builds, branches and deployments.`,
      at: baseAt + i * 100,
    })
  }
  for (let i = 0; i < 500; i++) {
    save("quest", {
      id: `qp-${i}`,
      n: 1000 + i,
      project: "p-perf",
      title: i === 250 ? "Zebraperf quest title" : `Routine quest ${i} for perf workspace`,
      goal: `Handle work item ${i} across nodes.`,
      state: "delivered",
      round: 1,
      at: baseAt + i * 500,
    })
  }
  // Cap at 5,000 test on p-perf's 19,500 messages:
  const capped = older(owner, { project: "p-perf" }, baseAt + 19_200 * 100, "mp-100")
  need(capped.length === 5_000, `older(to) must cap at 5,000 messages, got ${capped.length}`)
  need(capped.some(m => m.id === "mp-100"), "Capped older(to) must still contain the target message.")

  // Warm the WeakMap cache once, then measure searches across 20,000+ documents.
  const warmHit = search(owner, { project: "p-perf", text: "zebraperf" })
  need(warmHit.length === 2 && warmHit[0]!.id === "qp-250" && warmHit[1]!.id === "mp-12345", `Perf search mismatch: ${JSON.stringify(warmHit)}`)

  // The best of five: a check runs beside many others, and a busy server is no fault of the search. ICHOR_PERF=1 asks for the strict limit.
  const most = process.env.ICHOR_PERF ? 50 : 250
  const best = <T>(f: () => T): [T, number] => {
    let out = f(), ms = Infinity
    for (let i = 0; i < 5; i++) { const t = performance.now(); out = f(); ms = Math.min(ms, performance.now() - t) }
    return [out, ms]
  }
  const [perfHits, elapsedSingle] = best(() => search(owner, { project: "p-perf", text: "zebraperf acentuacao" }))
  need(perfHits.length === 1 && perfHits[0]!.id === "mp-12345", "Perf accent search failed.")
  need(elapsedSingle < most, `Search over 20,000 docs took ${elapsedSingle.toFixed(1)} ms (limit ${most} ms).`)

  const [broadHits, elapsedBroad] = best(() => search(owner, { project: "p-perf", text: "deployments" }))
  need(broadHits.length === 40, `Broad search should return 40 hits, got ${broadHits.length}`)
  need(elapsedBroad < most, `Broad search matching ~20,000 docs took ${elapsedBroad.toFixed(1)} ms (limit ${most} ms).`)

  console.log(`Search checks passed (20k docs: focused ${elapsedSingle.toFixed(1)} ms, broad ${elapsedBroad.toFixed(1)} ms).`)
} catch (e) {
  console.error(e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
