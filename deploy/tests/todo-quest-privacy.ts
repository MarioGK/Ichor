/**
 * Regression test: private owner message and to-do text from a wake must never leak
 * into member-visible quest projections, snapshots, live updates, search, or citations,
 * including already-stored quests after the wake has closed, mixed sources, joined quests,
 * wake steers, and the alternate `better` reconstruction path in `member()`.
 */
import { mkdtempSync, rmSync } from "node:fs"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}
function eq<T>(got: T, want: T, what: string) {
  if (got !== want) throw new Error(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`)
}
function mustThrow(fn: () => unknown, wantMsg: string, what: string) {
  let caught: unknown
  try { fn() } catch (e) { caught = e }
  need(caught instanceof Error, `${what}: expected error`)
  eq(caught.message, wantMsg, what)
}

const tmp = mkdtempSync("/tmp/ichor-todo-quest-privacy-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

let code = 0
try {
  const god = await import("../../src/god.ts")
  const store = await import("../../src/store.ts")
  const shared = await import("../../src/shared.ts")
  const member = await import("../../src/member.ts")
  const todos = await import("../../src/todos.ts")
  const searchMod = await import("../../src/search.ts")
  const same = await import("../../src/same.ts")
  const quests = await import("../../src/quests.ts")
  const { setHabit } = await import("../../src/habits.ts")
  type Project = import("../../src/types.ts").Project
  type Quest = import("../../src/types.ts").Quest
  type Run = import("../../src/types.ts").Run

  const T0 = Date.UTC(2026, 6, 1, 12, 0, 0)
  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }
  const owner = store.save("user", { id: "u-owner", name: "Alex", email: "alex@test.invalid", role: "owner", at: 1 })
  const guest = store.save("user", { id: "u-guest", name: "Sam", email: "sam@test.invalid", role: "guest", at: 2 })
  const pShared: Project = store.save("project", {
    id: "p-shared", name: "Lantern", url: "https://example.invalid/lantern.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
  })
  const pOther: Project = store.save("project", {
    id: "p-other", name: "Quarry", url: "https://example.invalid/quarry.git", branch: "main",
    rule: "any", servers: [], push: "ask", models,
  })
  store.savePeople(pShared.id, [guest.id], [])
  setHabit({ project: pShared.id, text: "Daily check", tz: "UTC", when: { days: [1], at: "08:00" }, on: false }, owner.id, T0)

  const ownerMe = { id: owner.id, owner: true, session: "s-owner" }
  const guestMe = { id: guest.id, owner: false, session: "s-guest" }
  const mkRun = (started: number): Run => ({
    server: "local", thread: `thr-${started}`, link: `t3://test/${started}`, model: models.god, started,
  })

  const ORIG_MARKER = "ORIG_PRIVATE_MARKER_714"
  const TODO_MARKER = "TODO_PRIVATE_MARKER_829"
  const PUBLIC_TITLE = "Refresh shared status banner"
  const PUBLIC_GOAL = "Update the shared status banner copy for all workspace members."

  const assertHiddenFromMember = (q: Quest, markers: readonly string[], label: string) => {
    const gSeen = member.seen(guestMe)
    const mQuest = member.member(gSeen, "quest", q) as Quest | undefined
    const vQuest = shared.view(guestMe, "quest", q)
    const gDocs = shared.docsFor(guestMe)
    need(mQuest && vQuest, `${label}: member must still see the shared quest`)
    const mJson = JSON.stringify(mQuest)
    const vJson = JSON.stringify(vQuest)
    const docsJson = JSON.stringify(gDocs)
    for (const marker of markers) {
      need(!mJson.includes(marker), `${label}: member() leaked ${marker}: ${mJson}`)
      need(!vJson.includes(marker), `${label}: shared.view() leaked ${marker}: ${vJson}`)
      need(!docsJson.includes(marker), `${label}: shared.docsFor() leaked ${marker}`)
      eq(searchMod.search(guestMe, { project: pShared.id, text: marker }).length, 0, `${label}: member search leaked ${marker}`)
      mustThrow(
        () => shared.resolveCites(guestMe, [{ quest: q.id, part: "asked", text: marker }], pShared.id),
        shared.BAD_CITE,
        `${label}: member cite validation must reject ${marker}`,
      )
    }
    return { mQuest, vQuest, gDocs }
  }

  // --- 1. Real todosDue + god.apply wake -> public shared quest + live feed capture ---
  const ruleCard = store.save("message", {
    id: "m-owner-rule-card",
    project: pShared.id,
    from: "god",
    text: "Keep workspace notes concise.",
    at: T0 - 5_000,
    suggest: {
      kind: "rule",
      key: "rule-concise",
      why: "Owner-only rule card",
      state: "open",
      place: "god/INSTRUCTIONS.md",
      old: "old",
      text: "new",
    },
  })
  const mOrig = god.wish(pShared, {
    text: `Private owner context ${ORIG_MARKER} before sharing.`,
    by: owner.id,
    re: { message: ruleCard.id, project: pShared.id, from: "god", text: ruleCard.text },
    at: T0,
  })
  need(member.ownerOnlyMessage(mOrig), "original owner message replying to rule card must be owner-only")

  const left1 = god.apply(store.get("project", pShared.id)!, [mOrig], {
    reply: "Added to your private list.",
    asks: false,
    notes: [{ id: mOrig.id.slice(-6), became: "answer" }],
    todo: [{ text: `Private follow-up ${TODO_MARKER}`, when: "now" }],
  }, mkRun(T0), T0)
  eq(left1.length, 0, "owner message must close")

  const td = store.all("todo").find(t => t.project === pShared.id && t.text.includes(TODO_MARKER))!
  need(td && td.from === mOrig.id, "to-do linked to owner-only original message")

  const liveFrames: string[] = []
  const liveConn = shared.connect(guestMe, text => liveFrames.push(text), () => {}, "")

  const wakes = todos.todosDue(T0 + 1_000).filter(m => m.project === pShared.id)
  eq(wakes.length, 1, "todosDue must create one wake message")
  const wakeMsg = wakes[0]!
  eq(wakeMsg.todo?.id, td.id, "wake message links to the to-do")

  const left2 = god.apply(store.get("project", pShared.id)!, [wakeMsg], {
    reply: "Started the public quest.",
    asks: false,
    notes: [{ id: wakeMsg.id.slice(-6), became: "quest" }],
    quests: [{ title: PUBLIC_TITLE, goal: PUBLIC_GOAL, notes: [wakeMsg.id.slice(-6)] }],
  }, mkRun(T0 + 2_000), T0 + 2_000)
  eq(left2.length, 0, "wake note must close")
  liveConn.off()

  const wakeQuest = store.all("quest").find(q => q.project === pShared.id && q.title === PUBLIC_TITLE)!
  need(wakeQuest, "wake turn must create the public quest")

  // Owner retains both private markers in stored quest, owner view, docsFor, and owner search.
  const ownerWords = (wakeQuest.words ?? []).join("\n")
  need(ownerWords.includes(ORIG_MARKER) && ownerWords.includes(TODO_MARKER),
    `owner quest must retain both private markers: ${ownerWords}`)
  const ownerViewJson = JSON.stringify(shared.view(ownerMe, "quest", wakeQuest))
  need(ownerViewJson.includes(ORIG_MARKER) && ownerViewJson.includes(TODO_MARKER),
    "owner shared.view must retain both private markers")
  const ownerDocsJson = JSON.stringify(shared.docsFor(ownerMe))
  need(ownerDocsJson.includes(ORIG_MARKER) && ownerDocsJson.includes(TODO_MARKER),
    "owner docsFor must retain both private markers")
  need(searchMod.search(ownerMe, { project: pShared.id, text: ORIG_MARKER }).some(h => h.id === wakeQuest.id),
    "owner search must find wake quest by original message marker")
  need(searchMod.search(ownerMe, { project: pShared.id, text: TODO_MARKER }).some(h => h.id === wakeQuest.id),
    "owner search must find wake quest by to-do marker")

  // Wake is now closed and no longer due; Message.todo remains on the closed wake note.
  const closedWake = store.get("message", wakeMsg.id)!
  eq(closedWake.note, "done", "wake note is closed")
  eq(closedWake.todo?.id, td.id, "closed wake note keeps Message.todo")
  eq(store.get("todo", td.id)!.due, undefined, "to-do is no longer due")

  // Member views, snapshot, live updates, search, and citation validation hide both markers while keeping public description.
  const { mQuest } = assertHiddenFromMember(wakeQuest, [ORIG_MARKER, TODO_MARKER], "wake quest")
  eq(mQuest.title, PUBLIC_TITLE, "member keeps public title")
  eq(mQuest.goal, PUBLIC_GOAL, "member keeps public goal")
  eq(mQuest.words, undefined, "member quest omits private words")
  const liveJoined = liveFrames.join("\n")
  need(liveJoined.includes(PUBLIC_TITLE), "live member feed received the public quest")
  need(!liveJoined.includes(ORIG_MARKER) && !liveJoined.includes(TODO_MARKER),
    `live member feed leaked private marker: ${liveJoined}`)
  need(searchMod.search(guestMe, { project: pShared.id, text: PUBLIC_TITLE }).some(h => h.id === wakeQuest.id),
    "member search still finds wake quest by public title")
  need(searchMod.search(guestMe, { project: pShared.id, text: "shared status banner copy" }).some(h => h.id === wakeQuest.id),
    "member search still finds wake quest by public goal")
  const okPublicCite = shared.resolveCites(guestMe, [{ quest: wakeQuest.id, part: "asked", text: PUBLIC_GOAL }], pShared.id)
  need(okPublicCite?.length === 1, "member can still cite the public goal")

  // Removing the to-do (as after 7-day cleanup) must not re-expose private words.
  store.remove("todo", td.id)
  assertHiddenFromMember(store.get("quest", wakeQuest.id)!, [ORIG_MARKER, TODO_MARKER], "wake quest after todo removed")

  // --- 2. Previously stored wake quest read after the wake closed (no new write-time fields, no todo doc) ---
  const LEGACY_ORIG = "LEGACY_ORIG_MARKER_301"
  const LEGACY_TODO = "LEGACY_TODO_MARKER_402"
  const legacyWake = store.save("message", {
    id: "m-legacy-closed-wake",
    project: pShared.id,
    from: "you",
    text: `To-do [legacy]: ${LEGACY_TODO}`,
    todo: { id: "td-legacy-removed", why: "time" },
    note: "done",
    became: { kind: "quest", quest: "q-legacy-wake" },
    quest: "q-legacy-wake",
    at: T0 + 3_000,
  })
  const nextN = () => 1 + Math.max(500, ...store.all("quest").map(q => q.n))
  const legacyQuest = store.save("quest", {
    id: "q-legacy-wake",
    n: nextN(),
    project: pShared.id,
    title: "Legacy public banner",
    goal: "Keep the legacy banner readable.",
    words: [`Legacy note ${LEGACY_ORIG}\nLegacy todo ${LEGACY_TODO}`],
    notes: [legacyWake.id],
    state: "planning",
    round: 1,
    at: T0 + 3_500,
  })
  need(JSON.stringify(shared.view(ownerMe, "quest", legacyQuest)).includes(LEGACY_ORIG)
    && JSON.stringify(shared.view(ownerMe, "quest", legacyQuest)).includes(LEGACY_TODO),
    "owner retains markers on previously stored wake quest")
  const { mQuest: mLegacy } = assertHiddenFromMember(legacyQuest, [LEGACY_ORIG, LEGACY_TODO], "previously stored wake quest")
  eq(mLegacy.title, "Legacy public banner", "member keeps legacy public title")
  eq(mLegacy.goal, "Keep the legacy banner readable.", "member keeps legacy public goal")

  // --- 3. Mixed sources where filtered words and note IDs do not share matching indexes ---
  const MIXED_ORIG = "MIXED_ORIG_MARKER_503"
  const MIXED_TODO = "MIXED_TODO_MARKER_604"
  const mEmptyPub = store.save("message", {
    id: "m-mixed-empty-pub",
    project: pShared.id,
    from: "you",
    by: owner.id,
    text: "",
    at: T0 + 4_000,
    note: "done",
  })
  const mMixedWake = store.save("message", {
    id: "m-mixed-closed-wake",
    project: pShared.id,
    from: "you",
    text: `To-do [mixed]: ${MIXED_TODO}`,
    todo: { id: "td-mixed-gone", why: "now" },
    note: "done",
    at: T0 + 4_100,
  })
  // `notes` has length 2 (`[emptyPub, wake]`), while `words` has length 1 (index 0 came from index 1 in `notes`).
  const qMixedShift = store.save("quest", {
    id: "q-mixed-shift",
    n: nextN(),
    project: pShared.id,
    title: "Mixed source quest",
    goal: "Public goal for mixed source quest.",
    words: [`Mixed note ${MIXED_ORIG}\nMixed todo ${MIXED_TODO}`],
    notes: [mEmptyPub.id, mMixedWake.id],
    state: "planning",
    round: 1,
    at: T0 + 4_200,
  })
  const { mQuest: mMixed } = assertHiddenFromMember(qMixedShift, [MIXED_ORIG, MIXED_TODO], "mixed source shifted indexes")
  eq(mMixed.title, "Mixed source quest", "member keeps mixed quest title")
  eq(mMixed.goal, "Public goal for mixed source quest.", "member keeps mixed quest goal")

  // --- 4. Positive control: ordinary shared quest preserves visible source words ---
  const PUBLIC_WORDS_MARKER = "PUBLIC_VISIBLE_SOURCE_901"
  const mPublic = god.wish(store.get("project", pShared.id)!, {
    text: `Please add ${PUBLIC_WORDS_MARKER} to the export table.`,
    by: owner.id,
    at: T0 + 5_000,
  })
  god.apply(store.get("project", pShared.id)!, [mPublic], {
    reply: "Created export table quest.",
    asks: false,
    notes: [{ id: mPublic.id.slice(-6), became: "quest" }],
    quests: [{ title: "Export table column", goal: "Add the requested column to the export table.", notes: [mPublic.id.slice(-6)] }],
  }, mkRun(T0 + 5_000), T0 + 5_000)
  const qPublic = store.all("quest").find(q => q.project === pShared.id && q.title === "Export table column")!
  need(qPublic, "ordinary shared quest created")

  // A closed stuck-quest internal wake (`Message.wake`) targeting an ordinary quest must NOT strip its public words.
  store.save("message", {
    id: `wake-${qPublic.id}-1`,
    project: pShared.id,
    from: "you",
    text: "",
    wake: { quest: qPublic.id, n: 1 },
    note: "done",
    became: { kind: "dropped", quest: qPublic.id, why: "Moved on" },
    quest: qPublic.id,
    at: T0 + 5_500,
  })

  const mPubView = member.member(member.seen(guestMe), "quest", qPublic) as Quest | undefined
  need(mPubView && (mPubView.words ?? []).join("\n").includes(PUBLIC_WORDS_MARKER),
    `ordinary shared quest must keep visible source words: ${JSON.stringify(mPubView)}`)
  need(shared.view(guestMe, "quest", qPublic)?.words?.join("\n").includes(PUBLIC_WORDS_MARKER),
    "shared.view must keep ordinary shared quest words")
  need(searchMod.search(guestMe, { project: pShared.id, text: PUBLIC_WORDS_MARKER }).some(h => h.id === qPublic.id),
    "member search must find ordinary shared quest by its source words")
  const okPubWordsCite = shared.resolveCites(guestMe, [{ quest: qPublic.id, part: "asked", text: PUBLIC_WORDS_MARKER }], pShared.id)
  need(okPubWordsCite?.length === 1, "member can cite ordinary shared quest source words")

  // --- 5. Copied source words in `better` entries: joinInto + alternate better reconstruction + wake steer ---
  // 5a. joinInto(wakeQuest, publicTarget) copies wakeQuest.words into target.words, target.better[].words, and target.events[].why.
  const mJoinPub = god.wish(store.get("project", pShared.id)!, {
    text: "Keep the shared status area tidy.",
    by: owner.id,
    at: T0 + 6_000,
  })
  const qJoinTarget = quests.post(store.get("project", pShared.id)!, {
    title: "Status area polish",
    goal: "Polish the shared status area.",
    words: [mJoinPub.text],
    by: owner.id,
    notes: [mJoinPub.id],
  })
  const joinedOk = same.joinInto(store.get("quest", wakeQuest.id)!, qJoinTarget, q => quests.act(q, "stop"))
  need(joinedOk, "joinInto must join wake quest into open target quest")
  const joinedTarget = store.get("quest", qJoinTarget.id)!
  need((joinedTarget.words ?? []).join("\n").includes(ORIG_MARKER)
    && (joinedTarget.better ?? []).some(b => b.words.includes(TODO_MARKER)),
    "owner joined target retains copied source words")
  const { mQuest: mJoined } = assertHiddenFromMember(joinedTarget, [ORIG_MARKER, TODO_MARKER], "joined target quest")
  need(mJoined.better?.some(b => b.text.includes(PUBLIC_GOAL)), "member keeps public joined description in better.text")

  // 5b. Alternate `better` reconstruction in member() when a `better` entry's `by` is an unshared God.
  const ALT_ORIG = "ALT_BETTER_ORIG_MARKER_705"
  const ALT_TODO = "ALT_BETTER_TODO_MARKER_806"
  const qAltBetter = store.save("quest", {
    id: "q-alt-better",
    n: nextN(),
    project: pShared.id,
    title: "Cross-God better quest",
    goal: "Public goal with alternate better reconstruction.",
    words: [`Alt orig ${ALT_ORIG}\nAlt todo ${ALT_TODO}`],
    notes: [legacyWake.id],
    better: [{
      at: T0 + 7_000,
      text: "Public improvement summary",
      words: `Alt orig ${ALT_ORIG}\nAlt todo ${ALT_TODO}`,
      by: pOther.id,
    }],
    state: "planning",
    round: 1,
    at: T0 + 7_000,
  })
  const { mQuest: mAlt } = assertHiddenFromMember(qAltBetter, [ALT_ORIG, ALT_TODO], "alternate better reconstruction")
  eq(mAlt.better?.length, 1, "alternate better preserves entry count")
  eq(mAlt.better?.[0]?.by, undefined, "alternate better strips unshared God writer")
  eq(mAlt.better?.[0]?.text, "Public improvement summary", "alternate better keeps public summary")
  eq(mAlt.better?.[0]?.words, "", "alternate better clears private source words")

  // 5c. Wake note steering an open shared quest (including live update capture before wake note closes).
  const STEER_ORIG = "STEER_ORIG_MARKER_907"
  const STEER_TODO = "STEER_TODO_MARKER_908"
  const mSteerTargetPub = god.wish(store.get("project", pShared.id)!, {
    text: "Build the shared notification panel.",
    by: owner.id,
    at: T0 + 8_000,
  })
  const qSteerTarget = quests.post(store.get("project", pShared.id)!, {
    title: "Notification panel",
    goal: "Build the shared notification panel.",
    words: [mSteerTargetPub.text],
    by: owner.id,
    notes: [mSteerTargetPub.id],
  })
  const mSteerOrig = god.wish(store.get("project", pShared.id)!, {
    text: `Private steering context ${STEER_ORIG}.`,
    by: owner.id,
    re: { message: ruleCard.id, project: pShared.id, from: "god", text: ruleCard.text },
    at: T0 + 8_100,
  })
  god.apply(store.get("project", pShared.id)!, [mSteerOrig], {
    reply: "Noted for steering.",
    asks: false,
    notes: [{ id: mSteerOrig.id.slice(-6), became: "answer" }],
    todo: [{ text: `Private steering todo ${STEER_TODO}`, when: "now" }],
  }, mkRun(T0 + 8_100), T0 + 8_100)

  const steerLiveFrames: string[] = []
  const steerConn = shared.connect(guestMe, text => steerLiveFrames.push(text), () => {}, "")
  const steerWakes = todos.todosDue(T0 + 8_200).filter(m => m.project === pShared.id)
  eq(steerWakes.length, 1, "todosDue created steering wake")
  const steerWake = steerWakes[0]!
  god.apply(store.get("project", pShared.id)!, [steerWake], {
    reply: "Steered the notification panel quest.",
    asks: false,
    notes: [{ id: steerWake.id.slice(-6), became: "steer", quest: qSteerTarget.n }],
    steer: [{ quest: qSteerTarget.n, do: "add", text: "Include unread badge count in the panel." }],
  }, mkRun(T0 + 8_300), T0 + 8_300)
  steerConn.off()

  const steeredQuest = store.get("quest", qSteerTarget.id)!
  need((steeredQuest.words ?? []).join("\n").includes(STEER_ORIG)
    && (steeredQuest.words ?? []).join("\n").includes(STEER_TODO),
    "owner steered quest retains both private markers")
  const { mQuest: mSteered } = assertHiddenFromMember(steeredQuest, [STEER_ORIG, STEER_TODO], "wake-steered quest")
  need(mSteered.goal.includes("Include unread badge count in the panel."), "member sees public steering summary")
  const steerLiveJoined = steerLiveFrames.join("\n")
  need(steerLiveJoined.includes("Include unread badge count in the panel."), "live feed delivered public steering update")
  need(!steerLiveJoined.includes(STEER_ORIG) && !steerLiveJoined.includes(STEER_TODO),
    `live steering feed leaked private marker: ${steerLiveJoined}`)

  console.log("All to-do quest privacy checks passed (live wake, stored closed wake, mixed sources, positive control, joinInto, alternate better, wake steer).")
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
