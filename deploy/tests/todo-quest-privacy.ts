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
async function mustThrow(fn: () => unknown, wantMsg: string, what: string) {
  let caught: unknown
  try { await fn() } catch (e) { caught = e }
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
  const todos = await import("../legacy-todos.ts")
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
  const neutral = "Something was added"
  const PUBLIC_TITLE = "Refresh shared status banner"
  const PUBLIC_GOAL = "Update the shared status banner copy for all workspace members."

  const assertHiddenFromMember = async (q: Quest, markers: readonly string[], label: string) => {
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
      await mustThrow(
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
  const { mQuest } = await assertHiddenFromMember(wakeQuest, [ORIG_MARKER, TODO_MARKER], "wake quest")
  eq(mQuest.title, PUBLIC_TITLE, "member keeps public title")
  eq(mQuest.goal, PUBLIC_GOAL, "member keeps public goal")
  eq(mQuest.words?.[0], neutral, "uncertain wake source words are neutral")
  const liveJoined = liveFrames.join("\n")
  need(liveJoined.includes(PUBLIC_TITLE), "live member feed received the public quest")
  need(!liveJoined.includes(ORIG_MARKER) && !liveJoined.includes(TODO_MARKER),
    `live member feed leaked private marker: ${liveJoined}`)
  need(searchMod.search(guestMe, { project: pShared.id, text: PUBLIC_TITLE }).some(h => h.id === wakeQuest.id),
    "member search still finds wake quest by public title")
  need(searchMod.search(guestMe, { project: pShared.id, text: "shared status banner copy" }).some(h => h.id === wakeQuest.id),
    "member search still finds wake quest by public goal")
  const okPublicCite = await shared.resolveCites(guestMe, [{ quest: wakeQuest.id, part: "asked", text: PUBLIC_GOAL }], pShared.id)
  need(okPublicCite?.length === 1, "member can still cite the public goal")

  // Removing the to-do (as after 7-day cleanup) must not re-expose private words.
  store.remove("todo", td.id)
  await assertHiddenFromMember(store.get("quest", wakeQuest.id)!, [ORIG_MARKER, TODO_MARKER], "wake quest after todo removed")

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
  const { mQuest: mLegacy } = await assertHiddenFromMember(legacyQuest, [LEGACY_ORIG, LEGACY_TODO], "previously stored wake quest")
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
  const { mQuest: mMixed } = await assertHiddenFromMember(qMixedShift, [MIXED_ORIG, MIXED_TODO], "mixed source shifted indexes")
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
  const okPubWordsCite = await shared.resolveCites(guestMe, [{ quest: qPublic.id, part: "asked", text: PUBLIC_WORDS_MARKER }], pShared.id)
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
  const { mQuest: mJoined } = await assertHiddenFromMember(joinedTarget, [ORIG_MARKER, TODO_MARKER], "joined target quest")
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
  const { mQuest: mAlt } = await assertHiddenFromMember(qAltBetter, [ALT_ORIG, ALT_TODO], "alternate better reconstruction")
  eq(mAlt.better?.length, 1, "alternate better preserves entry count")
  eq(mAlt.better?.[0]?.by, undefined, "alternate better strips unshared God writer")
  eq(mAlt.better?.[0]?.text, "Public improvement summary", "alternate better keeps public summary")
  eq(mAlt.better?.[0]?.words, neutral, "alternate better neutralizes private source words")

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
  const { mQuest: mSteered } = await assertHiddenFromMember(steeredQuest, [STEER_ORIG, STEER_TODO], "wake-steered quest")
  need(mSteered.goal.includes("Include unread badge count in the panel."), "member sees public steering summary")
  const steerLiveJoined = steerLiveFrames.join("\n")
  need(steerLiveJoined.includes("Include unread badge count in the panel."), "live feed delivered public steering update")
  need(!steerLiveJoined.includes(STEER_ORIG) && !steerLiveJoined.includes(STEER_TODO),
    `live steering feed leaked private marker: ${steerLiveJoined}`)

  // --- 6. Wake steer WITHOUT explicit steer text (live fallback + existing stored copies + non-open follow-up + public control) ---
  // 6a. Live wake answer with notes:[{id,became:"steer",quest:N}] and NO steer entry (defaults to do:"add", text:"").
  const IMPLICIT_ORIG = "IMPLICIT_STEER_ORIG_MARKER_111"
  const IMPLICIT_TODO = "IMPLICIT_STEER_TODO_MARKER_222"
  const mImplicitPub = god.wish(store.get("project", pShared.id)!, {
    text: "Show workspace alerts in chronological order.",
    by: owner.id,
    at: T0 + 9_000,
  })
  const qImplicitTarget = quests.post(store.get("project", pShared.id)!, {
    title: "Shared alert feed",
    goal: "Show workspace alerts in chronological order.",
    words: [mImplicitPub.text],
    by: owner.id,
    notes: [mImplicitPub.id],
  })
  const mImplicitOrig = god.wish(store.get("project", pShared.id)!, {
    text: `Private implicit steer context ${IMPLICIT_ORIG}.`,
    by: owner.id,
    re: { message: ruleCard.id, project: pShared.id, from: "god", text: ruleCard.text },
    at: T0 + 9_100,
  })
  god.apply(store.get("project", pShared.id)!, [mImplicitOrig], {
    reply: "Noted for implicit steer.",
    asks: false,
    notes: [{ id: mImplicitOrig.id.slice(-6), became: "answer" }],
    todo: [{ text: `Private implicit steer todo ${IMPLICIT_TODO}`, when: "now" }],
  }, mkRun(T0 + 9_100), T0 + 9_100)

  const implicitLiveFrames: string[] = []
  const implicitConn = shared.connect(guestMe, text => implicitLiveFrames.push(text), () => {}, "")
  const implicitWakes = todos.todosDue(T0 + 9_200).filter(m => m.project === pShared.id)
  eq(implicitWakes.length, 1, "todosDue created implicit steering wake")
  const implicitWake = implicitWakes[0]!
  god.apply(store.get("project", pShared.id)!, [implicitWake], {
    reply: "Added to the alert feed quest.",
    asks: false,
    notes: [{ id: implicitWake.id.slice(-6), became: "steer", quest: qImplicitTarget.n }],
  }, mkRun(T0 + 9_300), T0 + 9_300)
  implicitConn.off()

  const implicitSteered = store.get("quest", qImplicitTarget.id)!
  need((implicitSteered.words ?? []).join("\n").includes(IMPLICIT_ORIG)
    && (implicitSteered.words ?? []).join("\n").includes(IMPLICIT_TODO),
    "owner implicit-steered quest retains both private markers")
  need(searchMod.search(ownerMe, { project: pShared.id, text: IMPLICIT_ORIG }).some(h => h.id === implicitSteered.id)
    && searchMod.search(ownerMe, { project: pShared.id, text: IMPLICIT_TODO }).some(h => h.id === implicitSteered.id),
    "owner search finds implicit-steered quest by both private markers")
  const { mQuest: mImplicit } = await assertHiddenFromMember(implicitSteered, [IMPLICIT_ORIG, IMPLICIT_TODO], "implicit wake steer without steer text")
  eq(mImplicit.title, "Shared alert feed", "member keeps public title on implicit wake steer")
  eq(mImplicit.goal, "Show workspace alerts in chronological order.", "member keeps original public wish on implicit wake steer")
  const implicitLiveJoined = implicitLiveFrames.join("\n")
  need(!implicitLiveJoined.includes(IMPLICIT_ORIG) && !implicitLiveJoined.includes(IMPLICIT_TODO),
    `live implicit steering feed leaked private marker: ${implicitLiveJoined}`)
  need(searchMod.search(guestMe, { project: pShared.id, text: "chronological order" }).some(h => h.id === implicitSteered.id),
    "member search still finds implicit-steered quest by public wish")
  const implicitNear = same.nearLines(store.get("project", pShared.id)!, [{ text: "Shared alert feed", by: guest.id }], T0 + 9_350).join("\n")
  need(!implicitNear.includes(IMPLICIT_ORIG) && !implicitNear.includes(IMPLICIT_TODO),
    `member nearLines leaked implicit steer marker: ${implicitNear}`)

  // 6b. Existing stored fallback copies where improve() previously copied x.text into better.text and composed goal.
  const STORED_FB_ORIG = "STORED_FALLBACK_ORIG_MARKER_333"
  const STORED_FB_TODO = "STORED_FALLBACK_TODO_MARKER_444"
  const storedFbWords = `Stored orig ${STORED_FB_ORIG}\nStored todo ${STORED_FB_TODO}`
  const mStoredFbWake = store.save("message", {
    id: "m-stored-fallback-wake",
    project: pShared.id,
    from: "you",
    text: `To-do [fb1]: ${STORED_FB_TODO}`,
    todo: { id: "td-stored-fb-gone", why: "now" },
    note: "done",
    became: { kind: "steer", quest: "q-stored-fallback-mixed" },
    quest: "q-stored-fallback-mixed",
    at: T0 + 9_400,
  })
  const qStoredFbMixed = store.save("quest", {
    id: "q-stored-fallback-mixed",
    n: nextN(),
    project: pShared.id,
    title: "Billing summary card",
    wish: "Display the monthly workspace summary card.",
    goal: `Improved. These newer words win over everything below that says otherwise:\n- ${storedFbWords}\n- Show currency symbol\n\nDisplay the monthly workspace summary card.`,
    better: [
      { at: T0 + 9_350, text: "Show currency symbol", words: "Please show the currency symbol", by: guest.id },
      { at: T0 + 9_400, text: storedFbWords, words: storedFbWords },
    ],
    words: ["Display the monthly workspace summary card.", "Please show the currency symbol", storedFbWords],
    notes: [mPublic.id],
    events: [
      { at: T0 + 9_300, what: "posted" },
      { at: T0 + 9_400, what: "added", why: storedFbWords },
    ],
    state: "planning",
    round: 1,
    at: T0 + 9_300,
  })
  void mStoredFbWake
  need(JSON.stringify(shared.view(ownerMe, "quest", qStoredFbMixed)).includes(STORED_FB_ORIG)
    && JSON.stringify(shared.view(ownerMe, "quest", qStoredFbMixed)).includes(STORED_FB_TODO),
    "owner retains stored fallback markers")
  const { mQuest: mStoredFbMixed } = await assertHiddenFromMember(qStoredFbMixed, [STORED_FB_ORIG, STORED_FB_TODO], "existing stored fallback copy with prior public better")
  need(mStoredFbMixed.goal.includes("Display the monthly workspace summary card.") && mStoredFbMixed.goal.includes("Show currency symbol"),
    `member must retain public wish and prior public improvement: ${mStoredFbMixed.goal}`)
  eq(mStoredFbMixed.better?.[1]?.text, neutral, "only the private entry is neutral")
  eq(mStoredFbMixed.better?.[0]?.text, "Show currency symbol", "member keeps prior public better summary")
  const storedFbNear = same.nearLines(store.get("project", pShared.id)!, [{ text: "Billing summary card", by: guest.id }], T0 + 9_450).join("\n")
  need(!storedFbNear.includes(STORED_FB_ORIG) && !storedFbNear.includes(STORED_FB_TODO),
    `member nearLines leaked stored fallback marker: ${storedFbNear}`)

  // Existing stored fallback copy with ONLY the private fallback better entry -> goal restores clean public wish.
  const STORED_ONLY_ORIG = "STORED_ONLY_ORIG_MARKER_555"
  const STORED_ONLY_TODO = "STORED_ONLY_TODO_MARKER_666"
  const storedOnlyWords = `Only orig ${STORED_ONLY_ORIG}\nOnly todo ${STORED_ONLY_TODO}`
  store.save("message", {
    id: "m-stored-only-wake",
    project: pShared.id,
    from: "you",
    text: `To-do [fb2]: ${STORED_ONLY_TODO}`,
    todo: { id: "td-stored-only-gone", why: "now" },
    note: "done",
    became: { kind: "steer", quest: "q-stored-fallback-only" },
    quest: "q-stored-fallback-only",
    at: T0 + 9_500,
  })
  const qStoredFbOnly = store.save("quest", {
    id: "q-stored-fallback-only",
    n: nextN(),
    project: pShared.id,
    title: "Weekly digest card",
    wish: "Display the weekly digest card.",
    goal: `Improved. These newer words win over everything below that says otherwise:\n- ${storedOnlyWords}\n\nDisplay the weekly digest card.`,
    better: [{ at: T0 + 9_500, text: storedOnlyWords, words: storedOnlyWords }],
    words: ["Display the weekly digest card.", storedOnlyWords],
    notes: [mPublic.id],
    state: "planning",
    round: 1,
    at: T0 + 9_450,
  })
  const { mQuest: mStoredFbOnly } = await assertHiddenFromMember(qStoredFbOnly, [STORED_ONLY_ORIG, STORED_ONLY_TODO], "existing stored single fallback copy")
  eq(mStoredFbOnly.goal, "Display the weekly digest card.", "member restores clean public wish when only fallback better existed")
  eq(mStoredFbOnly.better?.[0]?.text, neutral, "single uncertain entry stays neutral")
  eq(mStoredFbOnly.wish, qStoredFbOnly.wish, "the original public wish stays")

  // 6c. Non-open quest steered by wake without explicit steer text (both new live follow-up and existing stored copy).
  const LIVE_FU_ORIG = "LIVE_FOLLOWUP_ORIG_MARKER_777"
  const LIVE_FU_TODO = "LIVE_FOLLOWUP_TODO_MARKER_888"
  const qDelivered = store.save("quest", {
    id: "q-delivered-target",
    n: nextN(),
    project: pShared.id,
    title: "Shared changelog",
    goal: "Show the latest release notes.",
    words: ["Show the latest release notes."],
    notes: [mPublic.id],
    state: "delivered",
    round: 1,
    at: T0 + 9_550,
    ended: T0 + 9_560,
  })
  const mLiveFuOrig = god.wish(store.get("project", pShared.id)!, {
    text: `Private follow-up context ${LIVE_FU_ORIG}.`,
    by: owner.id,
    re: { message: ruleCard.id, project: pShared.id, from: "god", text: ruleCard.text },
    at: T0 + 9_600,
  })
  god.apply(store.get("project", pShared.id)!, [mLiveFuOrig], {
    reply: "Noted for delivered quest.",
    asks: false,
    notes: [{ id: mLiveFuOrig.id.slice(-6), became: "answer" }],
    todo: [{ text: `Private follow-up todo ${LIVE_FU_TODO}`, when: "now" }],
  }, mkRun(T0 + 9_600), T0 + 9_600)
  const fuWakes = todos.todosDue(T0 + 9_700).filter(m => m.project === pShared.id)
  eq(fuWakes.length, 1, "todosDue created follow-up steering wake")
  const fuWake = fuWakes[0]!
  god.apply(store.get("project", pShared.id)!, [fuWake], {
    reply: "Opened follow-up quest.",
    asks: false,
    notes: [{ id: fuWake.id.slice(-6), became: "steer", quest: qDelivered.n }],
  }, mkRun(T0 + 9_800), T0 + 9_800)
  const fuQuest = store.all("quest").find(q => q.project === pShared.id && q.id !== qDelivered.id && q.title === "Shared changelog")!
  need(fuQuest, "implicit wake steer on delivered quest created follow-up quest")
  need((fuQuest.words ?? []).join("\n").includes(LIVE_FU_ORIG) && (fuQuest.words ?? []).join("\n").includes(LIVE_FU_TODO),
    "owner retains both markers on follow-up quest")
  const { mQuest: mFu } = await assertHiddenFromMember(fuQuest, [LIVE_FU_ORIG, LIVE_FU_TODO], "new follow-up wake steer without steer text")
  const reference = `Builds on quest ${qDelivered.n} ("Shared changelog"), which was delivered.`
  eq(mFu.goal, reference, "the private instruction stays hidden on a repository delivery")
  const answered = { ...fuQuest, goal: fuQuest.goal.replace("which was delivered.", "which was answered.") }
  eq(shared.view(guestMe, "quest", answered)?.goal, reference.replace("was delivered", "was answered"),
    "report follow-ups retain only the public reference")

  // Existing stored non-open follow-up fallback copy (created before repair).
  const STORED_FU_ORIG = "STORED_FU_ORIG_MARKER_991"
  const STORED_FU_TODO = "STORED_FU_TODO_MARKER_992"
  const storedFuWords = `Stored fu orig ${STORED_FU_ORIG}\nStored fu todo ${STORED_FU_TODO}`
  const mStoredFuWake = store.save("message", {
    id: "m-stored-fu-wake",
    project: pShared.id,
    from: "you",
    text: `To-do [fu]: ${STORED_FU_TODO}`,
    todo: { id: "td-stored-fu-gone", why: "now" },
    note: "done",
    became: { kind: "steer", quest: "q-stored-fu-fallback" },
    quest: "q-stored-fu-fallback",
    at: T0 + 9_900,
  })
  const qStoredFu = store.save("quest", {
    id: "q-stored-fu-fallback",
    n: nextN(),
    project: pShared.id,
    title: "Shared changelog",
    goal: `Builds on quest ${qDelivered.n} ("Shared changelog"), which is live. What is wanted now:\n${storedFuWords}`,
    words: [storedFuWords],
    state: "planning",
    round: 1,
    at: T0 + 9_910,
  })
  void mStoredFuWake
  const { mQuest: mStoredFu } = await assertHiddenFromMember(qStoredFu, [STORED_FU_ORIG, STORED_FU_TODO], "existing stored follow-up fallback copy")
  eq(mStoredFu.goal, `Builds on quest ${qDelivered.n} ("Shared changelog"), which is live.`, "member strips copied private tail from stored follow-up goal")

  // 6c-ii. Existing stored follow-up to a quest with double quotes in its title (no subsequent edit),
  //        AND after applying an ordinary public improvement that moves the follow-up goal into `wish` and sets `better`.
  const QUOTED_FU_ORIG = "OrchidFollow_QUOTED_993"
  const QUOTED_FU_TODO = "TulipFollow_QUOTED_994"
  const quotedFuWords = `Private quoted orig ${QUOTED_FU_ORIG}\nPrivate quoted todo ${QUOTED_FU_TODO}`
  const qDeliveredQuoted = store.save("quest", {
    id: "q-delivered-quoted",
    n: nextN(),
    project: pShared.id,
    title: 'Add "Save" button',
    goal: 'Add a visible "Save" button to the toolbar.',
    words: ['Add a visible "Save" button to the toolbar.'],
    notes: [mPublic.id],
    state: "delivered",
    round: 1,
    at: T0 + 9_920,
    ended: T0 + 9_930,
  })
  store.save("message", {
    id: "m-stored-quoted-fu-wake",
    project: pShared.id,
    from: "you",
    text: `To-do [qfu]: ${QUOTED_FU_TODO}`,
    todo: { id: "td-stored-qfu-gone", why: "now" },
    note: "done",
    became: { kind: "steer", quest: "q-stored-quoted-fu" },
    quest: "q-stored-quoted-fu",
    at: T0 + 9_940,
  })
  const quotedFuCleanRef = `Builds on quest ${qDeliveredQuoted.n} ("Add "Save" button"), which is live.`
  const qStoredQuotedFu = store.save("quest", {
    id: "q-stored-quoted-fu",
    n: nextN(),
    project: pShared.id,
    title: 'Add "Save" button',
    goal: `${quotedFuCleanRef} What is wanted now:\n${quotedFuWords}`,
    words: [quotedFuWords],
    state: "planning",
    round: 1,
    at: T0 + 9_950,
  })
  // Before any subsequent edit: quoted title must still match and hide both markers.
  need(JSON.stringify(shared.view(ownerMe, "quest", qStoredQuotedFu)).includes(QUOTED_FU_ORIG)
    && JSON.stringify(shared.view(ownerMe, "quest", qStoredQuotedFu)).includes(QUOTED_FU_TODO),
    "owner retains both markers on stored quoted-title follow-up")
  const { mQuest: mQuotedFuBefore } = await assertHiddenFromMember(qStoredQuotedFu, [QUOTED_FU_ORIG, QUOTED_FU_TODO], "stored follow-up with quoted title")
  eq(mQuotedFuBefore.goal, quotedFuCleanRef, "member strips private tail even when original title has double quotes")

  // Now apply an ordinary public steer on HEAD -> populates `better` and moves old follow-up goal into `wish`.
  const mPubAfterFu = god.wish(store.get("project", pShared.id)!, {
    text: "Add a public date column.",
    by: guest.id,
    at: T0 + 9_960,
  })
  const quotedLiveFrames: string[] = []
  const quotedConn = shared.connect(guestMe, text => quotedLiveFrames.push(text), () => {}, "")
  god.apply(store.get("project", pShared.id)!, [mPubAfterFu], {
    reply: "Added the public date column to the quest.",
    asks: false,
    notes: [{ id: mPubAfterFu.id.slice(-6), became: "steer", quest: qStoredQuotedFu.n }],
    steer: [{ quest: qStoredQuotedFu.n, do: "add", text: "Add a public date column." }],
  }, mkRun(T0 + 9_960), T0 + 9_960)
  quotedConn.off()

  const qQuotedAfterPublic = store.get("quest", qStoredQuotedFu.id)!
  need(qQuotedAfterPublic.better?.length === 1 && !!qQuotedAfterPublic.wish, "public steer populated better and wish on stored follow-up")
  need(JSON.stringify(shared.view(ownerMe, "quest", qQuotedAfterPublic)).includes(QUOTED_FU_ORIG)
    && JSON.stringify(shared.view(ownerMe, "quest", qQuotedAfterPublic)).includes(QUOTED_FU_TODO),
    "owner retains both markers after public steer on stored follow-up")
  const { mQuest: mQuotedFuAfter } = await assertHiddenFromMember(qQuotedAfterPublic, [QUOTED_FU_ORIG, QUOTED_FU_TODO], "stored follow-up after ordinary public steer")
  need(mQuotedFuAfter.goal.includes("Add a public date column.") && mQuotedFuAfter.goal.includes(quotedFuCleanRef),
    `member retains public improvement and sanitized follow-up wish in goal: ${mQuotedFuAfter.goal}`)
  eq(mQuotedFuAfter.wish, quotedFuCleanRef, "member sanitizes stored follow-up wish when better is present")
  eq(mQuotedFuAfter.better?.[0]?.text, "Add a public date column.", "member keeps ordinary public better summary")
  const quotedLiveJoined = quotedLiveFrames.join("\n")
  need(quotedLiveJoined.includes("Add a public date column."), "live feed delivered ordinary public steer on stored follow-up")
  need(!quotedLiveJoined.includes(QUOTED_FU_ORIG) && !quotedLiveJoined.includes(QUOTED_FU_TODO),
    `live feed leaked stored follow-up markers after public steer: ${quotedLiveJoined}`)
  need(searchMod.search(guestMe, { project: pShared.id, text: "Add a public date column." }).some(h => h.id === qQuotedAfterPublic.id),
    "member search finds improved stored follow-up by public steer text")
  const okQuotedPubCite = await shared.resolveCites(guestMe, [{ quest: qQuotedAfterPublic.id, part: "asked", text: "Add a public date column." }], pShared.id)
  need(okQuotedPubCite?.length === 1, "member can cite the public steer on the stored follow-up")
  const quotedNear = same.nearLines(store.get("project", pShared.id)!, [{ text: 'Add "Save" button', by: guest.id }], T0 + 9_970).join("\n")

  need(!quotedNear.includes(QUOTED_FU_ORIG) && !quotedNear.includes(QUOTED_FU_TODO),
    `member nearLines leaked stored follow-up markers after public steer: ${quotedNear}`)

  // Capture the authenticated socket feed before the first save, including patches superseded by later saves.
  const target = quests.post(pShared, { title: "Toolbar layout", goal: "Group the toolbar actions.", by: guest.id })
  const auth = await import("../../src/auth.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  const hash = auth.sha(auth.token())
  sessions.set(hash, { hash, user: guest.id, email: guest.email, via: "ts", until: Date.now() + 60_000 })
  const signedIn = auth.live(hash)
  need(signedIn && !signedIn.owner && signedIn.id === guest.id, "join feed requires a signed-in member")
  const frames: string[] = []
  const socket = shared.connect(signedIn, text => frames.push(text), () => {}, "")
  need(same.joinInto(qQuotedAfterPublic, target, q => quests.act(q, "stop")), "join the improved quoted follow-up")
  socket.off()
  const markers = [QUOTED_FU_ORIG, QUOTED_FU_TODO]
  const edit = "Add a public date column."
  for (const [i, frame] of frames.entries()) {
    for (const marker of markers) need(!frame.includes(marker), `join frame ${i} leaked ${marker}: ${frame}`)
  }
  need(frames.some(frame => frame.includes(target.id) && frame.includes(edit)), "member received the joined public edit")
  const joined = store.get("quest", target.id)!
  const ownerJoin = shared.view(ownerMe, "quest", joined)!
  need(ownerJoin.goal.includes(qQuotedAfterPublic.goal) && ownerJoin.better?.some(b => b.words.includes(quotedFuWords)),
    "owner keeps the full joined goal and original private words")
  const { mQuest: visibleJoin } = await assertHiddenFromMember(joined, markers, "joined quoted follow-up")
  need(visibleJoin.goal.includes(target.goal) && visibleJoin.goal.includes(quotedFuCleanRef)
    && visibleJoin.better?.some(b => b.text.includes(edit)), "member keeps both public goals and the edit")
  need(searchMod.search(guestMe, { project: pShared.id, text: edit }).some(h => h.id === target.id), "member finds joined edit")
  const joinedCite = await shared.resolveCites(guestMe, [{ quest: target.id, part: "asked", text: edit }], pShared.id)
  eq(joinedCite?.length, 1, "member can cite the joined edit")

  // --- 7a. Separating a joined private quest via Again (apart): historical added events stay hidden across every live update and reconnect ---
  const assertAgainApartClean = async (sourceId: string, destId: string, privateMarkers: readonly string[], label: string) => {
    const apartFrames: string[] = []
    const apartSocket = shared.connect(signedIn, text => apartFrames.push(text), () => {}, "")
    quests.act(store.get("quest", sourceId)!, "again")
    apartSocket.off()
    need(apartFrames.length >= 2, `${label}: expected live frames during Again/apart, got ${apartFrames.length}`)
    for (const [i, frame] of apartFrames.entries()) {
      for (const marker of privateMarkers) {
        need(!frame.includes(marker), `${label}: live update frame ${i} leaked ${marker}: ${frame}`)
      }
    }
    // Reconnect snapshot must also contain neither marker in either quest.
    const reconn = shared.connect(signedIn, () => {}, () => {}, null)
    const reconnJson = JSON.stringify(reconn.start)
    reconn.off()
    for (const marker of privateMarkers) {
      need(!reconnJson.includes(marker), `${label}: reconnect snapshot leaked ${marker}`)
    }
    const destAfter = store.get("quest", destId)!
    const srcAfter = store.get("quest", sourceId)!
    eq(srcAfter.joined, undefined, `${label}: reopened source cleared joined`)
    need(srcAfter.state !== "stopped", `${label}: reopened source is active again`)
    await assertHiddenFromMember(destAfter, privateMarkers, `${label} destination after apart`)
    await assertHiddenFromMember(srcAfter, privateMarkers, `${label} source after apart`)
    for (const marker of privateMarkers) {
      await mustThrow(
        () => shared.resolveCites(signedIn, [{ quest: destId, part: "timeline", text: marker }], pShared.id),
        shared.BAD_CITE,
        `${label}: member timeline cite must reject ${marker}`,
      )
    }
    // Owner retains historical activity event on destination and original context on source.
    need((destAfter.events ?? []).some(e => e.what === "added" && privateMarkers.some(m => e.why?.includes(m))),
      `${label}: owner retains historical added event on destination`)
    const ownerSrcWords = (srcAfter.words ?? []).join("\n")
    for (const marker of privateMarkers) need(ownerSrcWords.includes(marker), `${label}: owner source retains ${marker}`)
  }

  // Case 1: Stored quoted-title follow-up (`qQuotedAfterPublic`) separated from `target`.
  await assertAgainApartClean(qQuotedAfterPublic.id, target.id, markers, "apart stored quoted follow-up")
  eq(shared.view(signedIn, "quest", store.get("quest", target.id)!)?.goal, "Group the toolbar actions.",
    "separated destination restores its clean public goal")

  // Case 2: Direct wake quest (`wakeQuest` joined into `qJoinTarget` in section 5a) separated via Again.
  await assertAgainApartClean(wakeQuest.id, qJoinTarget.id, [ORIG_MARKER, TODO_MARKER], "apart direct wake quest")
  eq(shared.view(signedIn, "quest", store.get("quest", qJoinTarget.id)!)?.goal, "Polish the shared status area.",
    "separated direct wake destination restores its clean public goal")

  // A direct improve call alone has no message. Supply the same link as a public steer on main.
  function publicEdit(q: Quest, text: string) {
    return store.save("message", { id: store.newId(), project: q.project, from: "you", by: guest.id, text,
      at: T0, note: "done", became: { kind: "steer", quest: q.id } })
  }
  // --- 7b. Retention boundary: 20+ public improvements evict `better` join provenance while `words` (30) and `events` (400) retain private text ---
  const RET_ORIG = "RETENTION_ORIG_MARKER_811"
  const RET_TODO = "RETENTION_TODO_MARKER_812"
  const mRetOrig = god.wish(store.get("project", pShared.id)!, {
    text: `Private retention context ${RET_ORIG}.`,
    by: owner.id,
    re: { message: ruleCard.id, project: pShared.id, from: "god", text: ruleCard.text },
    at: T0 + 9_975,
  })
  god.apply(store.get("project", pShared.id)!, [mRetOrig], {
    reply: "Noted for retention test.",
    asks: false,
    notes: [{ id: mRetOrig.id.slice(-6), became: "answer" }],
    todo: [{ text: `Private retention todo ${RET_TODO}`, when: "now" }],
  }, mkRun(T0 + 9_975), T0 + 9_975)
  const retWakes = todos.todosDue(T0 + 9_978).filter(m => m.project === pShared.id)
  eq(retWakes.length, 1, "todosDue created retention test wake")
  const retWake = retWakes[0]!
  god.apply(store.get("project", pShared.id)!, [retWake], {
    reply: "Started retention wake quest.",
    asks: false,
    notes: [{ id: retWake.id.slice(-6), became: "quest" }],
    quests: [{ title: "Audit log retention helper", goal: "Keep audit log filters consistent.", notes: [retWake.id.slice(-6)] }],
  }, mkRun(T0 + 9_980), T0 + 9_980)
  const qRetWake = store.all("quest").find(q => q.project === pShared.id && q.title === "Audit log retention helper")!
  need(qRetWake, "retention wake quest created")
  const qRetDest = quests.post(store.get("project", pShared.id)!, {
    title: "Audit log table",
    goal: "Render workspace audit log entries.",
    words: ["Render workspace audit log entries."],
    by: guest.id,
  })
  need(same.joinInto(qRetWake, qRetDest, q => quests.act(q, "stop")), "join retention wake quest into ordinary destination")

  const retLiveFrames: string[] = []
  const retSocket = shared.connect(signedIn, text => retLiveFrames.push(text), () => {}, "")
  for (let i = 1; i <= 20; i++) {
    const label = `Public audit refinement #${i}`
    same.improve(store.get("quest", qRetDest.id)!, { text: label, change: label, by: guest.id, notes: [publicEdit(qRetDest, label).id] })
    if (i === 19 || i === 20) {
      const cur = store.get("quest", qRetDest.id)!
      const ownerJoined = (cur.words ?? []).join("\n")
      need(ownerJoined.includes(RET_ORIG) && ownerJoined.includes(RET_TODO),
        `owner retains copied private words at edit ${i}`)
      if (i === 20) {
        eq(cur.better?.length, 20, "better capped at 20 improvements")
        need(!cur.better?.some(b => b.from === qRetWake.id), "join entry rolled off better at edit 20")
      }
      const { mQuest: mRet } = await assertHiddenFromMember(cur, [RET_ORIG, RET_TODO], `retention boundary edit ${i}`)
      eq(mRet.words?.[0], neutral, "uncertain joined source words are neutral")
      need(mRet.goal.includes(label) && mRet.goal.includes("Render workspace audit log entries."),
        `member keeps public edits and wish at edit ${i}`)
      need(searchMod.search(signedIn, { project: pShared.id, text: label }).some(h => h.id === qRetDest.id),
        `member search finds public edit ${i}`)
    }
  }
  // Even reopening the joined wake quest AFTER edit 20 (when `mine` is already gone from `better`) must keep `qRetDest` private.
  quests.act(store.get("quest", qRetWake.id)!, "again")
  retSocket.off()
  for (const [i, frame] of retLiveFrames.entries()) {
    need(!frame.includes(RET_ORIG) && !frame.includes(RET_TODO), `retention live frame ${i} leaked private marker: ${frame}`)
  }
  const retAfterAgain = store.get("quest", qRetDest.id)!
  eq(store.get("quest", qRetWake.id)!.joined, undefined, "retention wake quest reopened after edit 20")
  await assertHiddenFromMember(retAfterAgain, [RET_ORIG, RET_TODO], "retention destination after edit 20 + Again")
  need(searchMod.search(ownerMe, { project: pShared.id, text: RET_ORIG }).some(h => h.id === retAfterAgain.id),
    "owner search still finds retention destination by private marker")

  // Historical pre-fix stored join where 20 public edits already evicted `better[].from` and `joinedFrom` was never stored.
  const HIST_RET_ORIG = "HIST_RETENTION_ORIG_813"
  const HIST_RET_TODO = "HIST_RETENTION_TODO_814"
  const histRetWords = `Historical joined orig ${HIST_RET_ORIG}\nHistorical joined todo ${HIST_RET_TODO}`
  const mHistRetWake = store.save("message", {
    id: "m-hist-ret-wake",
    project: pShared.id,
    from: "you",
    text: `To-do [hret]: ${HIST_RET_TODO}`,
    todo: { id: "td-hist-ret-gone", why: "now" },
    note: "done",
    became: { kind: "quest", quest: "q-hist-ret-src" },
    quest: "q-hist-ret-src",
    at: T0 + 9_985,
  })
  const histDestN = nextN()
  const histSrcN = histDestN + 1
  store.save("quest", {
    id: "q-hist-ret-src",
    n: histSrcN,
    project: pShared.id,
    title: "Historical joined wake quest",
    goal: "Public historical wake goal.",
    words: [histRetWords],
    notes: [mHistRetWake.id],
    joined: histDestN,
    state: "stopped",
    round: 1,
    at: T0 + 9_986,
    ended: T0 + 9_987,
  })
  const histBetter = Array.from({ length: 20 }, (_, idx) => ({
    at: T0 + 9_988 + idx,
    text: `Historical public edit #${idx + 1}`,
    words: `Historical public edit #${idx + 1}`,
    by: guest.id,
  }))
  const qHistRetDest = store.save("quest", {
    id: "q-hist-ret-dest",
    n: histDestN,
    project: pShared.id,
    title: "Historical audit destination",
    wish: "Keep historical audit entries clear.",
    goal: `Improved. These newer words win over everything below that says otherwise:\n${[...histBetter].reverse().map(b => `- ${b.text}`).join("\n")}\n\nKeep historical audit entries clear.`,
    better: histBetter,
    words: ["Keep historical audit entries clear.", histRetWords, ...histBetter.map(b => b.words)],
    events: [
      { at: T0 + 9_985, what: "posted" },
      { at: T0 + 9_987, what: "added", why: histRetWords },
    ],
    state: "planning",
    round: 1,
    at: T0 + 9_985,
  })
  for (const b of histBetter) publicEdit(qHistRetDest, b.words)
  need(JSON.stringify(shared.view(ownerMe, "quest", qHistRetDest)).includes(HIST_RET_ORIG)
    && JSON.stringify(shared.view(ownerMe, "quest", qHistRetDest)).includes(HIST_RET_TODO),
    "owner retains historical joined markers after better rollover")
  const { mQuest: mHistRet } = await assertHiddenFromMember(qHistRetDest, [HIST_RET_ORIG, HIST_RET_TODO], "historical stored join past 20-edit boundary")
  eq(mHistRet.words?.[0], neutral, "uncertain historical join source words are neutral")
  need(mHistRet.goal.includes("Historical public edit #20") && mHistRet.goal.includes("Keep historical audit entries clear."),
    "historical stored join keeps public edits and wish for members")

  // --- 8. Pre-upgrade origin/main edge cases: already-separated joins, rollover+apart, 30-edit follow-up, member reply, and keepHour rest quest ---
  // 8a. Already-separated persisted join from origin/main (no `joined`, no `joinedFrom`, empty `better`, historical `added` event left on dest).
  const PRE_APART_ORIG = "PRE_APART_ORIG_911"
  const PRE_APART_TODO = "PRE_APART_TODO_912"
  const preApartWords = `Pre-apart orig ${PRE_APART_ORIG}\nPre-apart todo ${PRE_APART_TODO}`
  const mPreApartWake = store.save("message", {
    id: "m-pre-apart-wake",
    project: pShared.id,
    from: "you",
    text: `To-do [preap]: ${PRE_APART_TODO}`,
    todo: { id: "td-pre-apart-gone", why: "now" },
    note: "done",
    became: { kind: "quest", quest: "q-pre-apart-src" },
    quest: "q-pre-apart-src",
    at: T0 + 9_990,
  })
  store.save("quest", {
    id: "q-pre-apart-src",
    n: nextN(),
    project: pShared.id,
    title: "Previously separated wake quest",
    goal: "Public wake description.",
    words: [preApartWords],
    notes: [mPreApartWake.id],
    state: "planning",
    round: 1,
    at: T0 + 9_990,
  })
  const qPreApartDest = store.save("quest", {
    id: "q-pre-apart-dest",
    n: nextN(),
    project: pShared.id,
    title: "Pre-apart ordinary destination",
    wish: "Keep the dashboard cards aligned.",
    goal: "Keep the dashboard cards aligned.",
    better: [],
    words: ["Keep the dashboard cards aligned."],
    events: [
      { at: T0 + 9_990, what: "posted" },
      { at: T0 + 9_991, what: "added", why: preApartWords },
    ],
    state: "planning",
    round: 1,
    at: T0 + 9_990,
  })
  const preApartConn = shared.connect(signedIn, () => {}, () => {}, null)
  const preApartSnap = JSON.stringify(preApartConn.start)
  preApartConn.off()
  need(!preApartSnap.includes(PRE_APART_ORIG) && !preApartSnap.includes(PRE_APART_TODO),
    "pre-upgrade separated join snapshot must not leak historical added event")
  await assertHiddenFromMember(qPreApartDest, [PRE_APART_ORIG, PRE_APART_TODO], "pre-upgrade already-separated destination")
  for (const marker of [PRE_APART_ORIG, PRE_APART_TODO]) {
    await mustThrow(
      () => shared.resolveCites(signedIn, [{ quest: qPreApartDest.id, part: "timeline", text: marker }], pShared.id),
      shared.BAD_CITE,
      `pre-upgrade separated destination timeline cite must reject ${marker}`,
    )
  }

  // 8b. Pre-upgrade origin/main join + 20 public improvements + old `apart` (source.joined cleared, better rolled over, no joinedFrom, words + events still hold private markers).
  const ROLL_APART_ORIG = "ROLL_APART_ORIG_913"
  const ROLL_APART_TODO = "ROLL_APART_TODO_914"
  const rollApartWords = `Rollover apart orig ${ROLL_APART_ORIG}\nRollover apart todo ${ROLL_APART_TODO}`
  const mRollApartWake = store.save("message", {
    id: "m-roll-apart-wake",
    project: pShared.id,
    from: "you",
    text: `To-do [rollap]: ${ROLL_APART_TODO}`,
    todo: { id: "td-roll-apart-gone", why: "now" },
    note: "done",
    became: { kind: "quest", quest: "q-roll-apart-src" },
    quest: "q-roll-apart-src",
    at: T0 + 9_992,
  })
  store.save("quest", {
    id: "q-roll-apart-src",
    n: nextN(),
    project: pShared.id,
    title: "Rollover separated wake quest",
    goal: "Public rollover wake goal.",
    words: [rollApartWords],
    notes: [mRollApartWake.id],
    state: "planning",
    round: 1,
    at: T0 + 9_992,
  })
  const rollApartBetter = Array.from({ length: 20 }, (_, idx) => ({
    at: T0 + 9_993 + idx,
    text: `Rollover public improvement #${idx + 1}`,
    words: `Rollover public improvement #${idx + 1}`,
    by: guest.id,
  }))
  const qRollApartDest = store.save("quest", {
    id: "q-roll-apart-dest",
    n: nextN(),
    project: pShared.id,
    title: "Rollover separated destination",
    wish: "Keep export layout clean.",
    goal: `Improved. These newer words win over everything below that says otherwise:\n${[...rollApartBetter].reverse().map(b => `- ${b.text}`).join("\n")}\n\nKeep export layout clean.`,
    better: rollApartBetter,
    words: ["Keep export layout clean.", rollApartWords, ...rollApartBetter.map(b => b.words)],
    events: [
      { at: T0 + 9_992, what: "posted" },
      { at: T0 + 9_993, what: "added", why: rollApartWords },
    ],
    state: "planning",
    round: 1,
    at: T0 + 9_992,
  })
  for (const b of rollApartBetter) publicEdit(qRollApartDest, b.words)
  need(JSON.stringify(shared.view(ownerMe, "quest", qRollApartDest)).includes(ROLL_APART_ORIG)
    && JSON.stringify(shared.view(ownerMe, "quest", qRollApartDest)).includes(ROLL_APART_TODO),
    "owner retains words on rollover+separated destination")
  const { mQuest: mRollApart } = await assertHiddenFromMember(qRollApartDest, [ROLL_APART_ORIG, ROLL_APART_TODO], "pre-upgrade rollover + separation destination")
  eq(mRollApart.words?.[0], neutral, "uncertain separated join source words are neutral")
  need(mRollApart.goal.includes("Rollover public improvement #20") && mRollApart.goal.includes("Keep export layout clean."),
    "rollover + separated destination keeps public improvements and wish")

  // 8c. Stored origin/main implicit wake follow-up across 30+ public edits (original words dropped at edit 30).
  const THIRTY_ORIG = "THIRTY_EDIT_ORIG_915"
  const THIRTY_TODO = "THIRTY_EDIT_TODO_916"
  const thirtyWords = `Thirty edit orig ${THIRTY_ORIG}\nThirty edit todo ${THIRTY_TODO}`
  const thirtyCleanRef = `Builds on quest ${qDeliveredQuoted.n} ("Add "Save" button"), which is live.`
  store.save("message", {
    id: "m-thirty-fu-wake",
    project: pShared.id,
    from: "you",
    text: `To-do [30fu]: Thirty edit todo ${THIRTY_TODO}`,
    todo: { id: "td-thirty-fu-gone", why: "now" },
    note: "done",
    became: { kind: "steer", quest: "q-thirty-fu" },
    quest: "q-thirty-fu",
    at: T0 + 9_994,
  })
  const qThirtyFu = store.save("quest", {
    id: "q-thirty-fu",
    n: nextN(),
    project: pShared.id,
    title: 'Add "Save" button',
    goal: `${thirtyCleanRef} What is wanted now:\n${thirtyWords}`,
    words: [thirtyWords],
    state: "planning",
    round: 1,
    at: T0 + 9_994,
  })
  const thirtyFrames: string[] = []
  const thirtySocket = shared.connect(signedIn, text => thirtyFrames.push(text), () => {}, "")
  for (let i = 1; i <= 31; i++) {
    const pubEdit = `Thirty-boundary public tweak #${i}`
    same.improve(store.get("quest", qThirtyFu.id)!, { text: pubEdit, change: pubEdit, by: guest.id, notes: [publicEdit(qThirtyFu, pubEdit).id] })
  }
  thirtySocket.off()
  for (const [i, frame] of thirtyFrames.entries()) {
    need(!frame.includes(THIRTY_ORIG) && !frame.includes(THIRTY_TODO), `30-edit live frame ${i} leaked private marker: ${frame}`)
  }
  const qThirtyAfter = store.get("quest", qThirtyFu.id)!
  eq(qThirtyAfter.words?.length, 30, "words capped at 30 entries after 31 public edits")
  need(!(qThirtyAfter.words ?? []).some(w => w.includes(THIRTY_ORIG)), "original wake words rolled off q.words at edit 30+")
  need(JSON.stringify(shared.view(ownerMe, "quest", qThirtyAfter)).includes(THIRTY_ORIG)
    && JSON.stringify(shared.view(ownerMe, "quest", qThirtyAfter)).includes(THIRTY_TODO),
    "owner retains original follow-up wish markers after 30+ edits")
  const { mQuest: mThirty } = await assertHiddenFromMember(qThirtyAfter, [THIRTY_ORIG, THIRTY_TODO], "stored follow-up past 30-word limit")
  eq(mThirty.wish, thirtyCleanRef, "member wish stays sanitized after 30+ edits")
  need(mThirty.goal.includes("Thirty-boundary public tweak #31") && mThirty.goal.includes(thirtyCleanRef),
    `member goal keeps public edits and clean follow-up ref after 30+ edits: ${mThirty.goal}`)
  const thirtyReconn = shared.connect(signedIn, () => {}, () => {}, null)
  const thirtyReconnJson = JSON.stringify(thirtyReconn.start)
  thirtyReconn.off()
  need(!thirtyReconnJson.includes(THIRTY_ORIG) && !thirtyReconnJson.includes(THIRTY_TODO),
    "reconnect snapshot after 30+ edits must not leak follow-up markers")

  // 8d. Member replying to a stored wake follow-up and requesting a separate CSV quest must not copy hidden markers via replyOrigin.
  const REPLY_ORIG = "REPLY_ORIGIN_ORIG_917"
  const REPLY_TODO = "REPLY_ORIGIN_TODO_918"
  const replyFuWords = `Reply orig ${REPLY_ORIG}\nReply todo ${REPLY_TODO}`
  const replyFuCleanRef = `Builds on quest ${qDeliveredQuoted.n} ("Add "Save" button"), which is live.`
  store.save("message", {
    id: "m-reply-fu-wake",
    project: pShared.id,
    from: "you",
    text: `To-do [rfu]: ${REPLY_TODO}`,
    todo: { id: "td-reply-fu-gone", why: "now" },
    note: "done",
    became: { kind: "steer", quest: "q-reply-fu" },
    quest: "q-reply-fu",
    at: T0 + 9_995,
  })
  const qReplyFu = store.save("quest", {
    id: "q-reply-fu",
    n: nextN(),
    project: pShared.id,
    title: 'Add "Save" button',
    goal: `${replyFuCleanRef} What is wanted now:\n${replyFuWords}`,
    words: [replyFuWords],
    state: "planning",
    round: 1,
    at: T0 + 9_995,
  })
  const memberReplyRe = shared.resolveReply(signedIn, { quest: qReplyFu.id }, pShared.id)!
  const mMemberCsv = god.wish(store.get("project", pShared.id)!, {
    text: "Please also add a separate CSV export option.",
    by: guest.id,
    re: memberReplyRe,
    at: T0 + 9_996,
  })
  const memberPromptNotes = god.formatNotes(store.get("project", pShared.id)!, [mMemberCsv]).join("\n")
  need(!memberPromptNotes.includes(REPLY_ORIG) && !memberPromptNotes.includes(REPLY_TODO),
    `member formatNotes replyOrigin leaked private markers: ${memberPromptNotes}`)
  const replyLiveFrames: string[] = []
  const replySocket = shared.connect(signedIn, text => replyLiveFrames.push(text), () => {}, "")
  god.apply(store.get("project", pShared.id)!, [mMemberCsv], {
    reply: "Created a separate CSV export quest.",
    asks: false,
    notes: [{ id: mMemberCsv.id.slice(-6), became: "quest" }],
    quests: [{ title: "CSV export option", goal: "Add a separate CSV export option.", notes: [mMemberCsv.id.slice(-6)] }],
  }, mkRun(T0 + 9_996), T0 + 9_996)
  replySocket.off()
  for (const [i, frame] of replyLiveFrames.entries()) {
    need(!frame.includes(REPLY_ORIG) && !frame.includes(REPLY_TODO), `member reply new quest frame ${i} leaked private marker: ${frame}`)
  }
  const qCsv = store.all("quest").find(q => q.project === pShared.id && q.title === "CSV export option")!
  need(qCsv, "separate CSV quest created from member reply")
  need((qCsv.words ?? []).join("\n").includes("separate CSV export option") && (qCsv.words ?? []).join("\n").includes(replyFuCleanRef),
    `separate CSV quest keeps public reply context: ${JSON.stringify(qCsv.words)}`)
  const { mQuest: mCsv } = await assertHiddenFromMember(qCsv, [REPLY_ORIG, REPLY_TODO], "separate CSV quest from member reply")
  need((mCsv.words ?? []).join("\n").includes("separate CSV export option"), "member still sees ordinary CSV quest words")
  const replyReconn = shared.connect(signedIn, () => {}, () => {}, null)
  const replyReconnJson = JSON.stringify(replyReconn.start)
  replyReconn.off()
  need(!replyReconnJson.includes(REPLY_ORIG) && !replyReconnJson.includes(REPLY_TODO),
    "reconnect snapshot after member reply quest must not leak markers")

  // 8e. Automatic keepHour split (`nextQuest`) on a stored wake follow-up embeds raw parent goal: member sees public deferred work without markers.
  const REST_ORIG = "KEEP_HOUR_REST_ORIG_919"
  const REST_TODO = "KEEP_HOUR_REST_TODO_920"
  const restFuWords = `KeepHour orig ${REST_ORIG}\nKeepHour todo ${REST_TODO}`
  const restFuCleanRef = `Builds on quest ${qDeliveredQuoted.n} ("Add "Save" button"), which is live.`
  store.save("message", {
    id: "m-rest-fu-wake",
    project: pShared.id,
    from: "you",
    text: `To-do [khr]: ${REST_TODO}`,
    todo: { id: "td-rest-fu-gone", why: "now" },
    note: "done",
    became: { kind: "steer", quest: "q-rest-fu" },
    quest: "q-rest-fu",
    at: T0 + 9_997,
  })
  const qRestParent = store.save("quest", {
    id: "q-rest-fu",
    n: nextN(),
    project: pShared.id,
    title: 'Add "Save" button',
    goal: `${restFuCleanRef} What is wanted now:\n${restFuWords}`,
    words: [restFuWords],
    state: "working",
    round: 1,
    at: Date.now() - 50 * 60_000,
    clock: { from: Date.now() - 50 * 60_000 },
  })
  store.save("task", {
    id: "t-rest-done",
    quest: qRestParent.id,
    n: 1,
    title: "Render toolbar button",
    brief: "Add the button component.",
    role: "builder",
    after: [],
    state: "done",
    tries: 1,
  })
  store.save("task", {
    id: "t-rest-open",
    quest: qRestParent.id,
    n: 2,
    title: "Wire keyboard shortcut",
    brief: "Bind Ctrl+S to trigger save.",
    role: "builder",
    after: [1],
    state: "waiting",
    tries: 0,
  })
  const restFrames: string[] = []
  const restSocket = shared.connect(signedIn, text => restFrames.push(text), () => {}, "")
  quests.autoCut.on = true
  const cutRan = quests.keepHour(store.get("project", pShared.id)!, store.get("quest", qRestParent.id)!)
  quests.autoCut.on = false
  restSocket.off()
  need(cutRan, "keepHour at 50 minutes must create Rest of quest child")
  for (const [i, frame] of restFrames.entries()) {
    need(!frame.includes(REST_ORIG) && !frame.includes(REST_TODO), `keepHour rest live frame ${i} leaked private marker: ${frame}`)
  }
  const restChildN = store.get("quest", qRestParent.id)!.rest?.quest
  need(restChildN !== undefined, "parent quest recorded rest child number")
  const qRestChild = store.all("quest").find(q => q.project === pShared.id && q.n === restChildN)!
  need(qRestChild, "Rest of quest child exists in store")
  need(JSON.stringify(shared.view(ownerMe, "quest", qRestChild)).includes(REST_ORIG)
    && JSON.stringify(shared.view(ownerMe, "quest", qRestChild)).includes(REST_TODO),
    "owner retains full parent context on Rest of quest child")
  const { mQuest: mRestChild } = await assertHiddenFromMember(qRestChild, [REST_ORIG, REST_TODO], "keepHour Rest of quest child")
  need(mRestChild.goal.includes("Wire keyboard shortcut: Bind Ctrl+S to trigger save.") && mRestChild.goal.includes(restFuCleanRef),
    `member keeps public deferred work and sanitized parent goal: ${mRestChild.goal}`)
  need(searchMod.search(signedIn, { project: pShared.id, text: "Wire keyboard shortcut" }).some(h => h.id === qRestChild.id),
    "member search finds Rest of quest child by public deferred work")
  const okRestCite = await shared.resolveCites(signedIn, [{ quest: qRestChild.id, part: "asked", text: "Wire keyboard shortcut: Bind Ctrl+S to trigger save." }], pShared.id)
  eq(okRestCite?.length, 1, "member can cite public deferred work on Rest of quest child")
  const restReconn = shared.connect(signedIn, () => {}, () => {}, null)
  const restReconnJson = JSON.stringify(restReconn.start)
  restReconn.off()
  need(!restReconnJson.includes(REST_ORIG) && !restReconnJson.includes(REST_TODO),
    "reconnect snapshot after keepHour split must not leak parent markers")

  // --- 9. Persisted pre-upgrade reply quotes, double-sided rollover after separation, and explicit vs implicit follow-up across edit 29-31 ---
  // 9a. Pre-upgrade origin/main member reply to a stored implicit wake follow-up (persisted raw [In reply to quest ...] in words & steered events).
  const PINK_ORIG = "OrchidPink_921"
  const PINK_TODO = "TulipPink_922"
  const pinkWords = `Private pink orig ${PINK_ORIG}\nPrivate pink todo ${PINK_TODO}`
  const pinkCleanRef = `Builds on quest ${qDeliveredQuoted.n} ("Add "Save" button"), which is live.`
  const mPinkOrig = store.save("message", {
    id: "m-pink-orig",
    project: pShared.id,
    from: "you",
    by: owner.id,
    text: `Private pink orig ${PINK_ORIG}`,
    re: { message: ruleCard.id, project: pShared.id, from: "god", text: ruleCard.text },
    note: "done",
    at: T0 + 9_997_1,
  })
  const tdPink = store.save("todo", {
    id: "td-pink",
    project: pShared.id,
    text: `Private pink todo ${PINK_TODO}`,
    by: "god",
    state: "done",
    from: mPinkOrig.id,
    order: 1,
    at: T0 + 9_997_1,
    changed: T0 + 9_997_2,
    ended: T0 + 9_997_2,
  })
  store.save("message", {
    id: "m-pink-fu-wake",
    project: pShared.id,
    from: "you",
    text: `To-do [pink]: Private pink todo ${PINK_TODO}`,
    todo: { id: tdPink.id, why: "now" },
    note: "done",
    became: { kind: "steer", quest: "q-pink-fu" },
    quest: "q-pink-fu",
    at: T0 + 9_997_2,
  })
  const qPinkFu = store.save("quest", {
    id: "q-pink-fu",
    n: nextN(),
    project: pShared.id,
    title: 'Add "Save" button',
    goal: `${pinkCleanRef} What is wanted now:\n${pinkWords}`,
    words: [pinkWords],
    state: "planning",
    round: 1,
    at: T0 + 9_997_2,
  })
  const mPinkReply = store.save("message", {
    id: "m-pink-member-reply",
    project: pShared.id,
    from: "you",
    by: guest.id,
    text: "Please also build a standalone CSV export.",
    re: { quest: qPinkFu.id, project: pShared.id, from: "quest", text: qPinkFu.title },
    note: "done",
    became: { kind: "quest", quest: "q-pink-csv" },
    quest: "q-pink-csv",
    at: T0 + 9_997_3,
  })
  const rawPinkQuote = `[In reply to quest ${qPinkFu.n} "${qPinkFu.title}": ${qPinkFu.title}\n${qPinkFu.goal}]`
  const qPinkCsv = store.save("quest", {
    id: "q-pink-csv",
    n: nextN(),
    project: pShared.id,
    title: "Standalone CSV export",
    goal: "Build a standalone CSV export for workspace tables.",
    words: [`Please also build a standalone CSV export.\n${rawPinkQuote}`],
    notes: [mPinkReply.id],
    events: [
      { at: T0 + 9_997_3, what: "posted" },
      { at: T0 + 9_997_4, what: "added", why: `Please also build a standalone CSV export.\n${rawPinkQuote}`.slice(0, 300) },
    ],
    by: guest.id,
    state: "planning",
    round: 1,
    at: T0 + 9_997_3,
  })
  need(JSON.stringify(shared.view(ownerMe, "quest", qPinkCsv)).includes(PINK_ORIG)
    && JSON.stringify(shared.view(ownerMe, "quest", qPinkCsv)).includes(PINK_TODO),
    "owner retains stored historical reply words on qPinkCsv")
  const { mQuest: mPinkCsv } = await assertHiddenFromMember(qPinkCsv, [PINK_ORIG, PINK_TODO], "persisted pre-upgrade member reply CSV quest")
  need((mPinkCsv.words ?? []).join("\n").includes("Please also build a standalone CSV export.")
    && (mPinkCsv.words ?? []).join("\n").includes(pinkCleanRef),
    `member keeps own CSV words and sanitized historical reply quote: ${JSON.stringify(mPinkCsv.words)}`)
  need(searchMod.search(signedIn, { project: pShared.id, text: "standalone CSV export" }).some(h => h.id === qPinkCsv.id),
    "member search finds persisted reply CSV quest by public words")
  const okPinkPubCite = await shared.resolveCites(signedIn, [{ quest: qPinkCsv.id, part: "asked", text: "Please also build a standalone CSV export." }], pShared.id)
  eq(okPinkPubCite?.length, 1, "member can cite own public text on persisted reply CSV quest")
  const pinkReconn = shared.connect(signedIn, () => {}, () => {}, null)
  const pinkReconnJson = JSON.stringify(pinkReconn.start)
  pinkReconn.off()
  need(!pinkReconnJson.includes(PINK_ORIG) && !pinkReconnJson.includes(PINK_TODO),
    "live snapshot must not leak markers from persisted pre-upgrade reply quote")

  // 9b. Pre-upgrade origin/main join -> 20 public improvements on destination -> old apart -> 31 public improvements on reopened source (rollover on BOTH sides).
  const GOLD_ORIG = "OrchidGold_923"
  const GOLD_TODO = "TulipGold_924"
  const mGoldOrig = god.wish(store.get("project", pShared.id)!, {
    text: `Private gold context ${GOLD_ORIG}.`,
    by: owner.id,
    re: { message: ruleCard.id, project: pShared.id, from: "god", text: ruleCard.text },
    at: T0 + 9_997_5,
  })
  god.apply(store.get("project", pShared.id)!, [mGoldOrig], {
    reply: "Noted for double rollover test.",
    asks: false,
    notes: [{ id: mGoldOrig.id.slice(-6), became: "answer" }],
    todo: [{ text: `Private gold task ${GOLD_TODO}`, when: "now" }],
  }, mkRun(T0 + 9_997_5), T0 + 9_997_5)
  const goldWakes = todos.todosDue(T0 + 9_997_6).filter(m => m.project === pShared.id)
  eq(goldWakes.length, 1, "todosDue created gold wake")
  const goldWake = goldWakes[0]!
  god.apply(store.get("project", pShared.id)!, [goldWake], {
    reply: "Created gold wake quest.",
    asks: false,
    notes: [{ id: goldWake.id.slice(-6), became: "quest" }],
    quests: [{ title: "Gold wake helper", goal: "Keep gold filter presets synced.", notes: [goldWake.id.slice(-6)] }],
  }, mkRun(T0 + 9_997_7), T0 + 9_997_7)
  const qGoldSrc = store.all("quest").find(q => q.project === pShared.id && q.title === "Gold wake helper")!
  need(qGoldSrc && (qGoldSrc.words ?? []).join("\n").includes(GOLD_ORIG) && (qGoldSrc.words ?? []).join("\n").includes(GOLD_TODO),
    "gold wake quest created with both private markers")
  const goldCopiedWords = (qGoldSrc.words ?? []).join("\n\n")
  const goldDestBetter = Array.from({ length: 20 }, (_, idx) => ({
    at: T0 + 9_997_8 + idx,
    text: `Gold dest public improvement #${idx + 1}`,
    words: `Gold dest public improvement #${idx + 1}`,
    by: guest.id,
  }))
  const qGoldDest = store.save("quest", {
    id: "q-gold-dest",
    n: nextN(),
    project: pShared.id,
    title: "Gold filter presets",
    wish: "Keep filter presets tidy.",
    goal: `Improved. These newer words win over everything below that says otherwise:\n${[...goldDestBetter].reverse().map(b => `- ${b.text}`).join("\n")}\n\nKeep filter presets tidy.`,
    better: goldDestBetter,
    words: ["Keep filter presets tidy.", goldCopiedWords, ...goldDestBetter.map(b => b.words)],
    events: [
      { at: T0 + 9_997_7, what: "posted" },
      { at: T0 + 9_997_8, what: "added", why: goldCopiedWords.slice(0, 300) },
    ],
    state: "planning",
    round: 1,
    at: T0 + 9_997_7,
  })
  for (const b of goldDestBetter) publicEdit(qGoldDest, b.words)
  // Simulate 31 distinct public improvements on the reopened source, evicting the original private words from qGoldSrc.words.
  for (let i = 1; i <= 31; i++) {
    const srcEdit = `Gold source public improvement #${i}`
    same.improve(store.get("quest", qGoldSrc.id)!, { text: srcEdit, change: srcEdit, by: guest.id })
  }
  const qGoldSrcRolled = store.get("quest", qGoldSrc.id)!
  eq(qGoldSrcRolled.words?.length, 30, "reopened gold source words rolled over at 30")
  need(!(qGoldSrcRolled.words ?? []).join("\n").includes(GOLD_ORIG) && !(qGoldSrcRolled.words ?? []).join("\n").includes(GOLD_TODO),
    "reopened gold source no longer holds original wake words in q.words")
  eq(qGoldDest.joinedFrom, undefined, "pre-upgrade gold destination has no joinedFrom")
  need(JSON.stringify(shared.view(ownerMe, "quest", qGoldDest)).includes(GOLD_ORIG)
    && JSON.stringify(shared.view(ownerMe, "quest", qGoldDest)).includes(GOLD_TODO),
    "owner retains both gold markers on pre-upgrade destination")
  const { mQuest: mGoldDest } = await assertHiddenFromMember(qGoldDest, [GOLD_ORIG, GOLD_TODO], "double-sided rollover separated join destination")
  eq(mGoldDest.words?.[0], neutral, "uncertain double rollover source words are neutral")
  need(mGoldDest.goal.includes("Gold dest public improvement #20") && mGoldDest.goal.includes("Keep filter presets tidy."),
    "double-sided rollover destination keeps public improvements and wish")
  for (const marker of [GOLD_ORIG, GOLD_TODO]) {
    await mustThrow(
      () => shared.resolveCites(signedIn, [{ quest: qGoldDest.id, part: "timeline", text: marker }], pShared.id),
      shared.BAD_CITE,
      `double-sided rollover destination timeline cite must reject ${marker}`,
    )
  }
  const goldReconn = shared.connect(signedIn, () => {}, () => {}, null)
  const goldReconnJson = JSON.stringify(goldReconn.start)
  goldReconn.off()
  need(!goldReconnJson.includes(GOLD_ORIG) && !goldReconnJson.includes(GOLD_TODO),
    "live snapshot after double-sided rollover must not leak gold markers")
  // Even after the completed todo is pruned by cleanup (KEEP_ENDED_MS), the closed wake message still protects qGoldDest.
  if (goldWake.todo?.id) store.remove("todo", goldWake.todo.id)
  await assertHiddenFromMember(qGoldDest, [GOLD_ORIG, GOLD_TODO], "double-sided rollover destination after todo pruning")

  // 9c. Explicit public follow-up description from a private wake must stay visible across edits 28, 29, 30, 31, while implicit origin/main follow-ups stay hidden.
  const EXPLICIT_ORIG = "EXPLICIT_FU_ORIG_925"
  const EXPLICIT_TODO = "EXPLICIT_FU_TODO_926"
  const EXPLICIT_PUBLIC = "Include public accessibility labels."
  const mExpOrig = god.wish(store.get("project", pShared.id)!, {
    text: `Private accessibility note ${EXPLICIT_ORIG}.`,
    by: owner.id,
    re: { message: ruleCard.id, project: pShared.id, from: "god", text: ruleCard.text },
    at: T0 + 9_998_1,
  })
  god.apply(store.get("project", pShared.id)!, [mExpOrig], {
    reply: "Noted accessibility reminder.",
    asks: false,
    notes: [{ id: mExpOrig.id.slice(-6), became: "answer" }],
    todo: [{ text: `Private accessibility todo ${EXPLICIT_TODO}`, when: "now" }],
  }, mkRun(T0 + 9_998_1), T0 + 9_998_1)
  const expWakes = todos.todosDue(T0 + 9_998_2).filter(m => m.project === pShared.id)
  eq(expWakes.length, 1, "todosDue created explicit follow-up wake")
  const expWake = expWakes[0]!
  god.apply(store.get("project", pShared.id)!, [expWake], {
    reply: "Created follow-up with explicit public accessibility instruction.",
    asks: false,
    notes: [{ id: expWake.id.slice(-6), became: "steer", quest: qDeliveredQuoted.n }],
    steer: [{ quest: qDeliveredQuoted.n, do: "add", text: EXPLICIT_PUBLIC }],
  }, mkRun(T0 + 9_998_3), T0 + 9_998_3)
  const qExpFu = store.all("quest").find(q => q.project === pShared.id && q.goal.includes(EXPLICIT_PUBLIC))!
  need(qExpFu, "explicit public wake follow-up quest created")
  const expFrames: string[] = []
  const expSocket = shared.connect(signedIn, text => expFrames.push(text), () => {}, "")
  for (let i = 1; i <= 31; i++) {
    const pubEdit = `Explicit-boundary public tweak #${i}`
    same.improve(store.get("quest", qExpFu.id)!, { text: pubEdit, change: pubEdit, by: guest.id })
    if (i === 28 || i === 29 || i === 30 || i === 31) {
      const cur = store.get("quest", qExpFu.id)!
      need(JSON.stringify(shared.view(ownerMe, "quest", cur)).includes(EXPLICIT_PUBLIC),
        `owner retains explicit public instruction at edit ${i}`)
      const { mQuest: mExp } = await assertHiddenFromMember(cur, [EXPLICIT_ORIG, EXPLICIT_TODO], `explicit wake follow-up at edit ${i}`)
      need(mExp.goal.includes(EXPLICIT_PUBLIC) && mExp.wish?.includes(EXPLICIT_PUBLIC),
        `member must retain explicit public follow-up instruction at edit ${i}: wish=${mExp.wish} goal=${mExp.goal}`)
      need(searchMod.search(signedIn, { project: pShared.id, text: EXPLICIT_PUBLIC }).some(h => h.id === cur.id),
        `member search finds explicit follow-up instruction at edit ${i}`)
      const okExpCite = await shared.resolveCites(signedIn, [{ quest: cur.id, part: "asked", text: EXPLICIT_PUBLIC }], pShared.id)
      eq(okExpCite?.length, 1, `member can cite explicit follow-up instruction at edit ${i}`)
    }
  }
  expSocket.off()
  for (const [i, frame] of expFrames.entries()) {
    need(!frame.includes(EXPLICIT_ORIG) && !frame.includes(EXPLICIT_TODO), `explicit follow-up live frame ${i} leaked private marker: ${frame}`)
  }

  // Paired real-store implicit origin/main follow-up (with intact mOrig + td + mWake) checked at edits 28, 29, 30, 31.
  const IMP_ORIG = "IMPLICIT_BOUNDARY_ORIG_927"
  const IMP_TODO = "IMPLICIT_BOUNDARY_TODO_928"
  const impWords = `Private implicit orig ${IMP_ORIG}\nPrivate implicit todo ${IMP_TODO}`
  const mImpOrig = store.save("message", {
    id: "m-imp-bound-orig",
    project: pShared.id,
    from: "you",
    by: owner.id,
    text: `Private implicit orig ${IMP_ORIG}`,
    re: { message: ruleCard.id, project: pShared.id, from: "god", text: ruleCard.text },
    note: "done",
    at: T0 + 9_998_5,
  })
  const tdImp = store.save("todo", {
    id: "td-imp-bound",
    project: pShared.id,
    text: `Private implicit todo ${IMP_TODO}`,
    by: "god",
    state: "done",
    from: mImpOrig.id,
    order: 2,
    at: T0 + 9_998_5,
    changed: T0 + 9_998_6,
    ended: T0 + 9_998_6,
  })
  store.save("message", {
    id: "m-imp-bound-wake",
    project: pShared.id,
    from: "you",
    text: `To-do [impb]: Private implicit todo ${IMP_TODO}`,
    todo: { id: tdImp.id, why: "now" },
    note: "done",
    became: { kind: "steer", quest: "q-imp-bound-fu" },
    quest: "q-imp-bound-fu",
    at: T0 + 9_998_6,
  })
  const qImpFu = store.save("quest", {
    id: "q-imp-bound-fu",
    n: nextN(),
    project: pShared.id,
    title: 'Add "Save" button',
    goal: `${thirtyCleanRef} What is wanted now:\n${impWords}`,
    words: [impWords],
    state: "planning",
    round: 1,
    at: T0 + 9_998_6,
  })
  for (let i = 1; i <= 31; i++) {
    const pubEdit = `Implicit-boundary public tweak #${i}`
    same.improve(store.get("quest", qImpFu.id)!, { text: pubEdit, change: pubEdit, by: guest.id })
    if (i === 28 || i === 29 || i === 30 || i === 31) {
      const cur = store.get("quest", qImpFu.id)!
      need(JSON.stringify(shared.view(ownerMe, "quest", cur)).includes(IMP_ORIG)
        && JSON.stringify(shared.view(ownerMe, "quest", cur)).includes(IMP_TODO),
        `owner retains implicit follow-up markers at edit ${i}`)
      const { mQuest: mImp } = await assertHiddenFromMember(cur, [IMP_ORIG, IMP_TODO], `implicit wake follow-up at edit ${i}`)
      eq(mImp.wish, thirtyCleanRef, `member keeps clean implicit follow-up wish at edit ${i}`)
    }
  }

  // 6d. Positive control: ordinary public steer without explicit steer text still shows its text to members.
  const PUB_IMPLICIT_MARKER = "PUBLIC_IMPLICIT_STEER_999"
  const mPubImplicitSteer = god.wish(store.get("project", pShared.id)!, {
    text: `Also sort items alphabetically (${PUB_IMPLICIT_MARKER}).`,
    by: owner.id,
    at: T0 + 10_000,
  })
  god.apply(store.get("project", pShared.id)!, [mPubImplicitSteer], {
    reply: "Updated export table quest.",
    asks: false,
    notes: [{ id: mPubImplicitSteer.id.slice(-6), became: "steer", quest: qPublic.n }],
  }, mkRun(T0 + 10_000), T0 + 10_000)
  const mPubSteered = member.member(member.seen(guestMe), "quest", store.get("quest", qPublic.id)!) as Quest | undefined
  need(mPubSteered && mPubSteered.goal.includes(PUB_IMPLICIT_MARKER) && mPubSteered.better?.some(b => b.text.includes(PUB_IMPLICIT_MARKER) && b.words.includes(PUB_IMPLICIT_MARKER)),
    `ordinary public implicit steer must stay visible to members: ${JSON.stringify(mPubSteered)}`)

  // Old "same" against a stopped quest copied the wake itself, not questWords.
  const stopped = quests.post(pShared, { title: "Public calendar", goal: "Show the calendar." })
  quests.act(stopped, "stop")
  const repeat = store.save("message", {
    id: "m-repeat-wake", project: pShared.id, from: "you", at: T0 + 110_000,
    text: 'To-do [repeat]: TulipRepeat MapleRepeat\nWhy now: due now.\nFrom message: "CedarRepeat"',
    todo: { id: "td-repeat-gone", why: "now" }, note: "done",
    became: { kind: "quest", quest: "q-repeat" }, quest: "q-repeat",
  })
  const repeatQuest = store.save("quest", {
    id: "q-repeat", project: pShared.id, n: nextN(), at: repeat.at, state: "planning", round: 1,
    title: repeat.text.replace(/\s+/g, " ").slice(0, 80),
    goal: `${repeat.text}\n\nQuest ${stopped.n} ("${stopped.title}") wanted this and was stopped.`,
    notes: [repeat.id], words: ["CedarRepeat\nMapleRepeat"],
  })
  const repeatMarkers = ["TulipRepeat", "MapleRepeat", "CedarRepeat"]
  const { mQuest: visibleRepeat } = await assertHiddenFromMember(repeatQuest, repeatMarkers, "historical same fallback")
  const address = await import("../../src/address.ts")
  const path = address.words(`w/${pShared.id}/quest/${repeatQuest.id}`, [pShared], [visibleRepeat])
  need(path && !/maplerepeat|cedarrepeat/i.test(path), "member quest address omits wake title")
  const repeatEdit = same.improve(repeatQuest, { text: "Show public holidays.", by: guest.id, notes: [publicEdit(repeatQuest, "Show public holidays.").id] })
  const { mQuest: editedRepeat } = await assertHiddenFromMember(repeatEdit, repeatMarkers, "edited same fallback")
  need(editedRepeat.goal.includes("Show public holidays.") && editedRepeat.wish?.includes(`Quest ${stopped.n}`),
    "public improvement and stopped quest reference survive")
  need(repeatEdit.title.includes("MapleRepeat") && repeatEdit.wish?.includes("CedarRepeat"), "owner retains fallback context")

  const checkUpgrade = async (q: Quest, hidden: string[], updates: string[], label: string) => {
    const { mQuest } = await assertHiddenFromMember(q, hidden, label)
    const live = shared.connect(signedIn, () => {}, () => {}, null)
    const snapshot = JSON.stringify(live.start)
    live.off()
    const url = address.words(`w/${pShared.id}/quest/${q.id}`, [pShared], [mQuest])
    need(url && updates.some(frame => frame.includes(q.id)), `${label}: member received the quest and address`)
    const reply = shared.resolveReply(signedIn, { quest: q.id }, pShared.id)!
    const prompt = same.nearLines(pShared, [{ text: "Check", by: guest.id, about: q.id }]).join("\n")
    for (const marker of hidden) {
      need(!url.toLowerCase().includes(marker.toLowerCase()), `${label}: address leaked ${marker}`)
      need(!snapshot.includes(marker) && !prompt.includes(marker) && !reply.text.includes(marker), `${label}: snapshot or prompt leaked ${marker}`)
      for (const [i, frame] of updates.entries()) need(!frame.includes(marker), `${label}: frame ${i} leaked ${marker}`)
      await mustThrow(() => shared.resolveCites(signedIn, [{ quest: q.id, part: "timeline", text: marker }], pShared.id),
        shared.BAD_CITE, `${label}: timeline cannot cite ${marker}`)
    }
    return mQuest
  }

  // Upgrade the main fallback above, stop it, and send two more private wakes.
  const repeats: string[] = []
  const repeatFeed = shared.connect(signedIn, text => repeats.push(text), () => {}, "")
  const oldReply = store.save("message", {
    id: "old-repeat-reply", project: pShared.id, from: "you", by: guest.id, at: repeat.at, text: "Check this.",
    re: { from: "quest", quest: repeatQuest.id, text: repeatQuest.title },
    cites: [{ from: "quest", quest: repeatQuest.id, part: "asked", where: repeatQuest.title, text: repeatQuest.goal }],
  })
  const memberNotes = god.formatNotes(pShared, [oldReply]).join("\n")
  need(!memberNotes.includes("TulipRepeat"), "stored reply and citation stay out of the member prompt")
  quests.act(repeatEdit, "stop")
  await checkUpgrade(store.get("quest", repeatEdit.id)!, repeatMarkers, repeats, "stopped main fallback")
  let repeatAt = repeat.at
  const wakeAgain = async (parent: Quest, became: "same" | "steer") => {
    repeatAt += 100
    const at = repeatAt
    const orig = god.wish(pShared, { text: `OrchidAgain ${at}`, by: owner.id, at,
      re: { message: ruleCard.id, project: pShared.id, from: "god", text: ruleCard.text } })
    god.apply(pShared, [orig], { reply: "Added.", asks: false, notes: [{ id: orig.id.slice(-6), became: "answer" }],
      todo: [{ text: `TulipAgain ${at}`, when: "now" }] }, mkRun(at), at)
    const wake = todos.todosDue(at + 1).find(m => m.todo && store.get("todo", m.todo.id)?.from === orig.id)
    need(wake, "another private wake is due")
    const instruction = "Include public accessibility labels."
    god.apply(pShared, [wake], { reply: "Started.", asks: false,
      notes: [{ id: wake.id.slice(-6), became, quest: parent.n }],
      ...(became === "steer" && { steer: [{ quest: parent.n, do: "add", text: instruction }] }),
    }, mkRun(at + 2), at + 2)
    const child = store.all("quest").find(q => q.notes?.includes(wake.id))
    if (became === "same") {
      need(!child, "stopped-parent same fallback must not post a quest for a todo wake")
      const savedWake = store.get("message", wake.id)
      need(savedWake?.note === "done" && savedWake.became?.kind === "dropped", "todo wake closed safely")
      const savedTodo = wake.todo ? store.get("todo", wake.todo.id) : undefined
      need(savedTodo?.state === "open" && !savedTodo.due, "failed match leaves work open without rearming")
      return undefined
    }
    need(child && child.id !== parent.id && child.goal.includes(String(parent.n)), "new quest names the stopped parent")
    need(!child.title.includes("TulipRepeat") && !child.goal.includes("TulipRepeat"), "no inherited private title is stored")
    const view = await checkUpgrade(child, [...repeatMarkers, "OrchidAgain", "TulipAgain"], repeats, became)
    need(view.goal.includes(instruction), "new explicit instruction stays public")
    return child
  }
  const steerChild = (await wakeAgain(repeatEdit, "steer"))!
  quests.act(steerChild, "stop")
  await wakeAgain(steerChild, "steer")
  await wakeAgain(repeatEdit, "same")
  for (const kind of ["steer", "same"] as const) {
    // A previous version already saved the raw parent title in both generations.
    let parent = repeatEdit
    for (let generation = 1; generation <= 2; generation++) {
      const saved = store.save("quest", { ...steerChild, id: `stored-${kind}-${generation}`, n: nextN(),
        title: kind === "same" ? `Follow-up to quest ${parent.n}: ${parent.title}`.slice(0, 120) : parent.title,
        goal: kind === "same" ? `Quest ${parent.n} ("${parent.title}") was stopped.`
          : `Builds on quest ${parent.n} ("${parent.title}"), which was stopped. What is wanted now:\nInclude labels.`,
      })
      await checkUpgrade(saved, repeatMarkers, repeats, `stored ${kind} generation ${generation}`)
      parent = saved
    }
  }
  repeatFeed.off()

  // Both a newly steered quest and a main-era quest keep every known public word.
  const current = store.get("quest", qPublic.id)!
  const oldNote = store.save("message", { id: "old-public", project: pShared.id, from: "you", at: T0, text: "Show AmberVisible here." })
  const ordinary = store.save("quest", {
    id: "old-ordinary", n: nextN(), project: pShared.id, state: "planning", at: T0, round: 1,
    title: "Visible columns", goal: "Show a column picker.", notes: [oldNote.id], words: [oldNote.text],
    events: [{ at: T0, what: "added", why: oldNote.text }],
  })
  for (const q of [ordinary, current]) {
    const visible = shared.view(signedIn, "quest", q)!
    for (const key of ["title", "goal", "words", "wish", "events"] as const) {
      eq(JSON.stringify(visible[key]), JSON.stringify(q[key]), `public ${q.id} keeps ${key}`)
    }
    eq(visible.better?.[0]?.text, q.better?.[0]?.text, "public improvement stays visible")
    eq(visible.better?.[0]?.words, q.better?.[0]?.words, "public improvement words stay visible")
  }
  const removed: string[] = []
  const removalFeed = shared.connect(signedIn, text => removed.push(text), () => {}, "")
  store.remove("message", oldNote.id)
  removalFeed.off()
  need(removed.some(frame => frame.includes(ordinary.id) && frame.includes(neutral)), "live quest loses the cleaned source")
  const { mQuest: missing } = await assertHiddenFromMember(ordinary, ["AmberVisible"], "ordinary missing message")
  eq(missing.title, ordinary.title, "missing source keeps public title")
  eq(missing.goal, ordinary.goal, "missing source keeps public goal")
  eq(missing.words?.[0], neutral, "missing source neutralizes words")
  eq(missing.events?.[0]?.why, neutral, "missing source neutralizes event")

  // Old Again removed all join links but left the truncated added event behind.
  const marchCard = store.save("message", { ...ruleCard, id: "march-card", text: "Private rule for March." })
  for (const size of [100, 275, 299, 300, 510, 524]) {
    const launchAt = T0 + 120_000 + size
    const updates: string[] = []
    const feed = shared.connect(signedIn, text => updates.push(text), () => {}, "")
    const original = size === 524 ? "Confidential CedarLaunch " + "private planning details ".repeat(20)
      : "Check OrchidMarch ".padEnd(size, "x")
    const marker = size === 524 ? "CedarLaunch" : "OrchidMarch"
    const launch = god.wish(pShared, {
      text: original, by: owner.id, at: launchAt,
      re: { message: marchCard.id, project: pShared.id, from: "god", text: marchCard.text },
    })
    god.apply(store.get("project", pShared.id)!, [launch], {
      reply: "Added.", asks: false, notes: [{ id: launch.id.slice(-6), became: "answer" }],
      todo: [{ text: `MapleLaunch ${size}`, when: "now" }],
    }, mkRun(launchAt), launchAt)
    const launchWake = todos.todosDue(launchAt + 1).find(m => m.todo && store.get("todo", m.todo.id)?.from === launch.id)
    need(launchWake?.todo, "long private message created a wake")
    god.apply(store.get("project", pShared.id)!, [launchWake], {
      reply: "Started.", asks: false, notes: [{ id: launchWake.id.slice(-6), became: "quest" }],
      quests: [{ title: `Launch checklist ${size}`, goal: "Publish the checklist.", notes: [launchWake.id.slice(-6)] }],
    }, mkRun(launchAt + 2), launchAt + 2)
    const launchSource = store.all("quest").find(q => q.notes?.includes(launchWake.id))!
    const launchDest = quests.post(pShared, { title: "Release notes", goal: "Publish release notes.", notes: [mPublic.id], words: [mPublic.text] })
    need(same.joinInto(launchSource, launchDest, q => quests.act(q, "stop")), "join long wake")
    quests.act(store.get("quest", launchSource.id)!, "again")
    const separated = store.save("quest", { ...store.get("quest", launchDest.id)!, joinedFrom: undefined })
    const added = separated.events?.find(e => e.what === "added")
    eq(added?.why, launchSource.words![0]!.slice(0, 300), "owner retains truncated original and quote")
    if (size === 275) need(added?.why?.endsWith("[In reply to God: Privat"), "event ends inside the rule quote")
    for (let i = 1; i <= 31; i++) same.improve(store.get("quest", launchSource.id)!, { text: `Public checklist edit ${i}`, by: guest.id })
    need(!store.get("quest", launchSource.id)!.words?.join("").includes(marker), "source words rolled over")
    todos.setOwnerTodo({ id: launchWake.todo.id, state: "done" }, launchAt + 3)
    todos.todosDue(launchAt + 9 * 86_400_000)
    eq(store.get("todo", launchWake.todo.id), undefined, "normal cleanup removed the completed to-do")
    await checkUpgrade(separated, [marker, "MapleLaunch"], updates, `pruned separated join ${size}`)
    const afterCleanup = god.wish(pShared, { text: "Add a date.", by: guest.id })
    same.improve(separated, { text: afterCleanup.text, by: guest.id, notes: [afterCleanup.id] })
    feed.off()
    const visibleDest = await checkUpgrade(store.get("quest", separated.id)!, [marker, "MapleLaunch"], updates, `edited separated join ${size}`)
    need(visibleDest.goal.includes(launchDest.goal) && visibleDest.goal.includes(afterCleanup.text), "public edit survives separation")
    const event = visibleDest.events?.find(e => e.what === "added")
    eq(event?.why, neutral, "unlinked added event has a neutral reason")
    eq(event?.at, added?.at, "unlinked added event keeps its time")
  }

  // Main stored the improvement without better.notes. Only the message points back to the quest.
  const blue = store.save("message", { id: "blue-old", project: pShared.id, from: "you", by: guest.id,
    at: T0, text: "Show VisibleBlueOld.", became: { kind: "quest", quest: "invoice-old" } })
  const purple = store.save("message", { ...blue, id: "purple-old", text: "Add PublicPurpleOld.",
    became: { kind: "steer", quest: "invoice-old" } })
  const invoice = store.save("quest", {
    id: "invoice-old", n: nextN(), project: pShared.id, at: T0, state: "planning", round: 1,
    title: "Monthly invoices", wish: "Show monthly totals.",
    goal: "Improved. These newer words win over everything below that says otherwise:\n- Include tax.\n\nShow monthly totals.",
    words: [blue.text, purple.text], notes: [blue.id],
    better: [{ at: T0, text: "Include tax.", words: purple.text, by: guest.id }],
    events: [{ at: T0, what: "added", why: purple.text, who: guest.id }],
  })
  const publicOnMain = async (q: Quest, pieces: string[]) => {
    const view = shared.view(signedIn, "quest", q)!
    for (const text of pieces) {
      need(JSON.stringify(view).includes(text), `member keeps ${text}`)
      need(searchMod.search(signedIn, { project: q.project, text }).some(h => h.id === q.id), `search finds ${text}`)
      const cite = await shared.resolveCites(signedIn, [{ quest: q.id, part: "asked", text }], q.project)
      eq(cite?.length, 1, `member can cite ${text}`)
    }
    return view
  }
  const oldView = await publicOnMain(invoice, [blue.text, purple.text, "Include tax."])
  eq(oldView.goal, invoice.goal, "main goal survives upgrade")
  eq(oldView.better?.[0]?.words, purple.text, "main improvement words survive upgrade")
  eq(oldView.events?.[0]?.why, purple.text, "main event survives upgrade")
  store.remove("message", purple.id)
  const partial = await publicOnMain(invoice, [blue.text, "Include tax."])
  eq(partial.words?.[1], neutral, "only the missing note loses its words")
  eq(partial.events?.[0]?.why, neutral, "missing note cannot vouch for an event")

  const updates: string[] = []
  const feed = shared.connect(signedIn, frame => updates.push(frame), () => {}, "")
  function freshWake(at: number) {
    const orig = god.wish(pShared, { text: `OrchidBanner ${at}`, by: owner.id, at,
      re: { message: ruleCard.id, project: pShared.id, from: "god", text: ruleCard.text } })
    god.apply(pShared, [orig], { reply: "Added.", asks: false, notes: [{ id: orig.id.slice(-6), became: "answer" }],
      todo: [{ text: `TulipBanner ${at}`, when: "now" }] }, mkRun(at), at)
    const wake = todos.todosDue(at + 1).find(m => m.todo && store.get("todo", m.todo.id)?.from === orig.id)
    need(wake, "private reminder woke up")
    return wake
  }
  function wakeWork(at: number, title: string, goal: string) {
    const wake = freshWake(at)
    god.apply(pShared, [wake], { reply: "Started.", asks: false, notes: [{ id: wake.id.slice(-6), became: "quest" }],
      quests: [{ title, goal, notes: [wake.id.slice(-6)] }] }, mkRun(at + 2), at + 2)
    const made = store.all("quest").find(q => q.notes?.includes(wake.id))
    need(made, `created ${title}`)
    return made
  }
  const exported = wakeWork(T0 + 200_000, "Export invoices", "Export invoices as PDF for all customers.")
  const savedExport = store.save("quest", { ...exported, id: "export-old", n: nextN(), notes: undefined })
  for (const q of [exported, savedExport]) {
    const view = await publicOnMain(q, ["Export invoices", "Export invoices as PDF for all customers."])
    eq(view.title, "Export invoices", "the title is only a prefix")
    eq(address.words(`w/${pShared.id}/quest/${q.id}`, [pShared], [view]), `/lantern/${q.n}`, "quest address omits the public title")
    await checkUpgrade(q, ["OrchidBanner", "TulipBanner"], updates, q.id)
  }
  const notices = "Show maintenance notices on the dashboard."
  const banner = wakeWork(T0 + 201_000, "Status banner", notices)
  const outage = freshWake(T0 + 202_000)
  const dates = "Include public outage dates."
  god.apply(pShared, [outage], { reply: "Updated.", asks: false,
    notes: [{ id: outage.id.slice(-6), became: "steer", quest: banner.n }],
    steer: [{ quest: banner.n, do: "add", text: dates }] }, mkRun(T0 + 202_002), T0 + 202_002)
  const source = store.get("quest", banner.id)!
  await publicOnMain(source, [notices, dates])
  const report = quests.post(pShared, { title: "Report", goal: "Show monthly totals." })
  need(same.joinInto(source, report, q => quests.act(q, "stop")), "join status banner into report")
  feed.off()
  const destination = store.get("quest", report.id)!
  need(destination.goal.includes(source.goal) && destination.goal.includes(report.goal), "owner retains both full goals")
  eq(store.get("quest", source.id)?.state, "stopped", "joined source stopped")
  await publicOnMain(destination, [notices, dates, report.goal])
  await checkUpgrade(destination, ["OrchidBanner", "TulipBanner"], updates, "status banner join")

  // Use an otherwise idle workspace so leftTick can collect both delivered quests.
  const idle = store.save("project", { ...pShared, id: "idle", name: "Calendar", url: "https://example.invalid/calendar.git" })
  store.savePeople(idle.id, [guest.id], [])
  const at = Date.now()
  const later = (text: string) => [{ n: 1, text, weight: "later" as const, rounds: [1], open: true }]
  const raw = repeat.text.replace("MapleRepeat", "OrchidRepeat")
  const copied = store.save("quest", { ...repeatQuest, id: "idle-repeat", n: nextN(), project: idle.id,
    title: raw.replace(/\s+/g, " ").slice(0, 80), goal: `${raw}\n\nQuest ${stopped.n} ("${stopped.title}") wanted this and was stopped.`,
    notes: undefined, state: "delivered", ended: at, findings: later("Align the holiday picker.") })
  const other = store.save("quest", { id: "idle-second", n: nextN(), project: idle.id, at, state: "delivered", ended: at,
    round: 1, title: "Calendar layout", goal: "Show weekdays.", findings: later("Keep the month heading readable.") })
  const { makeLeft } = await import("../../src/engine/cut.ts")
  const { collect } = await import("../../src/leftovers.ts")
  const leftFrames: string[] = []
  const leftFeed = shared.connect(signedIn, frame => leftFrames.push(frame), () => {}, "")
  const collected = collect(store.all("quest").filter(q => q.project === idle.id))
  need(collected.length === 2, "collect found both delivered quests")
  makeLeft(idle, collected)
  const combined = store.all("quest").find(q => q.n === store.get("quest", copied.id)?.laterQuest)
  need(combined && combined.n === store.get("quest", other.id)?.laterQuest, "makeLeft combined both quests")
  need(combined.goal.includes(`quest ${copied.n}:\n`) && combined.goal.includes(other.title), "only the copied title is omitted")
  const historical = store.save("quest", { ...combined, id: "combined-old", n: nextN(),
    goal: combined.goal.replace(`quest ${copied.n}:`, `quest ${copied.n} ("${copied.title}"):`),
    events: [{ at, what: "posted", why: `From ${copied.title}` }] })
  leftFeed.off()
  for (const q of [historical, combined]) {
    const visible = await publicOnMain(q, ["Align the holiday picker.", "Keep the month heading readable."])
    need(leftFrames.some(frame => frame.includes(q.id)), "combined quest appeared in the live feed")
    if (q === historical) eq(visible.events?.[0]?.why, "From Follow-up quest", "copied title replaced in stored event")
    for (const marker of ["TulipRepeat", "OrchidRepeat"]) {
      need(!JSON.stringify(visible).includes(marker) && leftFrames.every(frame => !frame.includes(marker)), "no copied title in any frame")
      eq(searchMod.search(signedIn, { project: idle.id, text: marker }).length, 0, "combined private title absent from search")
      await mustThrow(() => shared.resolveCites(signedIn, [{ quest: q.id, part: "asked", text: marker }], idle.id),
        shared.BAD_CITE, "cannot cite combined private title")
    }
  }

  // Finding #20: identical public title and goal on a wake quest (fresh and upgraded) must stay visible.
  const identicalUpdates: string[] = []
  const identicalFeed = shared.connect(signedIn, frame => identicalUpdates.push(frame), () => {}, "")
  const darkTheme = wakeWork(T0 + 210_000, "Enable dark theme", "Enable dark theme")
  const darkThemeOld = store.save("quest", { ...darkTheme, id: "dark-theme-old", n: nextN(), notes: undefined })
  for (const q of [darkTheme, darkThemeOld]) {
    const view = await publicOnMain(q, ["Enable dark theme"])
    eq(view.title, "Enable dark theme", "identical public title preserved")
    eq(view.goal, "Enable dark theme", "identical public goal preserved")
    eq(address.words(`w/${pShared.id}/quest/${q.id}`, [pShared], [view]), `/lantern/${q.n}`, "quest address omits the identical public title")
    await checkUpgrade(q, ["OrchidBanner", "TulipBanner"], identicalUpdates, q.id)
  }
  // Negative control for #20: non-wake ownerOnlyMessage fallback with title === goal stays hidden (present and pruned).
  const privSameText = "Private fallback OrchidSame20"
  const mPrivSame = store.save("message", {
    id: "m-priv-same-20", project: pShared.id, from: "you", by: owner.id, text: privSameText,
    re: { message: ruleCard.id, project: pShared.id, from: "god", text: ruleCard.text },
    note: "done", at: T0 + 211_000,
  })
  const qPrivSame = store.save("quest", {
    id: "q-priv-same-20", n: nextN(), project: pShared.id, at: T0 + 211_001, state: "planning", round: 1,
    title: privSameText, goal: privSameText, words: [privSameText], notes: [mPrivSame.id],
  })
  const qPrivSameView = await assertHiddenFromMember(qPrivSame, ["OrchidSame20"], "non-wake identical fallback (message present)")
  eq(qPrivSameView.mQuest.title, "Follow-up quest", "non-wake identical fallback title hidden")
  eq(qPrivSameView.mQuest.goal, "Follow-up from an owner note.", "non-wake identical fallback goal hidden")
  store.remove("message", mPrivSame.id)
  const qPrivSamePruned = await assertHiddenFromMember(qPrivSame, ["OrchidSame20"], "non-wake identical fallback (message pruned)")
  eq(qPrivSamePruned.mQuest.title, "Follow-up quest", "pruned non-wake identical fallback title hidden")
  eq(qPrivSamePruned.mQuest.goal, "Follow-up from an owner note.", "pruned non-wake identical fallback goal hidden")

  // Finding #21: historical explicit follow-up steer from a private wake keeps "What is wanted now" instruction; implicit stays hidden.
  const HIST_EXP_ORIG = "HistExpOrig21"
  const HIST_EXP_TODO = "HistExpTodo21"
  const histExpText = "Include public accessibility labels."
  const histExpWords = `Private hist orig ${HIST_EXP_ORIG}\nPrivate hist todo ${HIST_EXP_TODO}`
  const mHistExpOrig = store.save("message", {
    id: "m-hist-exp-orig-21", project: pShared.id, from: "you", by: owner.id,
    text: `Private hist orig ${HIST_EXP_ORIG}`, note: "done", at: T0 + 212_000,
    re: { message: ruleCard.id, project: pShared.id, from: "god", text: ruleCard.text },
  })
  const tdHistExp = store.save("todo", {
    id: "td-hist-exp-21", by: "god", order: 1, project: pShared.id, text: `Private hist todo ${HIST_EXP_TODO}`,
    from: mHistExpOrig.id, state: "done", at: T0 + 212_000, changed: T0 + 212_000, ended: T0 + 212_001,
  })
  store.save("message", {
    id: "m-hist-exp-wake-21", project: pShared.id, from: "you",
    text: `To-do [he21]: Private hist todo ${HIST_EXP_TODO}`,
    todo: { id: tdHistExp.id, why: "now" }, note: "done",
    became: { kind: "steer", quest: "q-hist-exp-21" }, quest: "q-hist-exp-21", at: T0 + 212_002,
  })
  const histBaseRef = `Builds on quest ${qDelivered.n} ("Shared changelog"), which is live.`
  const qHistExp = store.save("quest", {
    id: "q-hist-exp-21", n: nextN(), project: pShared.id, at: T0 + 212_003, state: "planning", round: 1,
    title: "Shared changelog",
    goal: `${histBaseRef} What is wanted now:\n${histExpText}`,
    words: [histExpWords],
  })
  need(JSON.stringify(shared.view(ownerMe, "quest", qHistExp)).includes(HIST_EXP_ORIG)
    && JSON.stringify(shared.view(ownerMe, "quest", qHistExp)).includes(HIST_EXP_TODO),
    "owner retains private markers on historical explicit follow-up")
  const histExpView = await publicOnMain(qHistExp, [histExpText])
  need(histExpView.goal.includes(histExpText), "historical explicit follow-up instruction preserved in goal")
  await assertHiddenFromMember(qHistExp, [HIST_EXP_ORIG, HIST_EXP_TODO], "historical explicit follow-up hides private markers")

  const qHistImp = store.save("quest", {
    id: "q-hist-imp-21", n: nextN(), project: pShared.id, at: T0 + 212_004, state: "planning", round: 1,
    title: "Shared changelog",
    goal: `${histBaseRef} What is wanted now:\n${histExpWords}`,
    words: [histExpWords],
  })
  store.save("message", {
    id: "m-hist-imp-wake-21", project: pShared.id, from: "you",
    text: `To-do [hi21]: Private hist todo ${HIST_EXP_TODO}`,
    todo: { id: tdHistExp.id, why: "now" }, note: "done",
    became: { kind: "steer", quest: "q-hist-imp-21" }, quest: "q-hist-imp-21", at: T0 + 212_004,
  })
  const histImpView = await assertHiddenFromMember(qHistImp, [HIST_EXP_ORIG, HIST_EXP_TODO], "historical implicit follow-up hides private tail")
  eq(histImpView.mQuest.goal, histBaseRef, "historical implicit follow-up drops private What is wanted now tail")

  // Negative controls for #21: rolled-over words or instruction matching private todo/orig text stays hidden.
  const qHistExpRolled = store.save("quest", {
    ...qHistExp, id: "q-hist-exp-rolled-21", n: nextN(), wordsCut: 1,
    words: Array.from({ length: 30 }, (_, i) => `Public rollover edit #${i + 1}`),
  })
  const rolledView = shared.view(signedIn, "quest", qHistExpRolled)!
  eq(rolledView.goal, histBaseRef, "rolled-over historical What is wanted now stays hidden")
  const qHistExpSameAsTodo = store.save("quest", {
    ...qHistExp, id: "q-hist-exp-todo-21", n: nextN(),
    goal: `${histBaseRef} What is wanted now:\n${tdHistExp.text}`,
  })
  store.save("message", {
    id: "m-hist-exp-todo-wake-21", project: pShared.id, from: "you",
    text: `To-do [ht21]: ${tdHistExp.text}`,
    todo: { id: tdHistExp.id, why: "now" }, note: "done",
    became: { kind: "steer", quest: "q-hist-exp-todo-21" }, quest: "q-hist-exp-todo-21", at: T0 + 212_005,
  })
  const todoMatchView = await assertHiddenFromMember(qHistExpSameAsTodo, [HIST_EXP_TODO], "historical follow-up matching todo.text stays hidden")
  eq(todoMatchView.mQuest.goal, histBaseRef, "historical follow-up matching todo.text drops tail")

  // Finding #23: allowed direct guest change action in asking state (fresh and upgraded) stays visible.
  const CHANGE_TEXT = "Show the payment date."
  const qAskingFresh = store.save("quest", {
    id: "q-asking-fresh-23", n: nextN(), project: pShared.id, at: T0 + 213_000, state: "asking", round: 1,
    title: "Payment summary", goal: "Show invoice payments.", words: ["Show invoice payments."], by: guest.id,
    events: [{ at: T0 + 213_000, what: "posted" }],
  })
  quests.act(qAskingFresh, "change", CHANGE_TEXT, guest.id)
  const freshChanged = store.get("quest", qAskingFresh.id)!
  const freshChangedView = await publicOnMain(freshChanged, [CHANGE_TEXT])
  need(freshChangedView.events?.some(e => e.what === "added" && e.why === CHANGE_TEXT), "fresh direct change event stays visible")
  need(!freshChangedView.events?.some(e => "direct" in e), "internal direct marker stripped from member view")

  const qAskingOld = store.save("quest", {
    id: "q-asking-old-23", n: nextN(), project: pShared.id, at: T0 + 213_001, state: "asking", round: 1,
    title: "Payment summary", goal: "Show invoice payments.", words: ["Show invoice payments.", CHANGE_TEXT], by: guest.id,
    events: [{ at: T0 + 213_001, what: "posted" }, { at: T0 + 213_002, what: "added", why: CHANGE_TEXT, who: guest.id }],
  })
  const oldChangedView = await publicOnMain(qAskingOld, [CHANGE_TEXT])
  need(oldChangedView.events?.some(e => e.what === "added" && e.why === CHANGE_TEXT), "upgraded direct change event stays visible")

  // Negative controls for #23: joined quests or events without matching words stay neutral without direct flag.
  const qAskingJoined = store.save("quest", {
    ...qAskingOld, id: "q-asking-joined-23", n: nextN(), joinedFrom: ["q-other-23"],
  })
  const joinedChangedView = shared.view(signedIn, "quest", qAskingJoined)!
  eq(joinedChangedView.events?.find(e => e.what === "added")?.why, neutral, "legacy guest event on joined quest stays neutral")
  const qAskingNoWord = store.save("quest", {
    ...qAskingOld, id: "q-asking-noword-23", n: nextN(), words: ["Show invoice payments."],
  })
  const noWordChangedView = shared.view(signedIn, "quest", qAskingNoWord)!
  eq(noWordChangedView.events?.find(e => e.what === "added")?.why, neutral, "legacy guest event without matching word stays neutral")

  identicalFeed.off()

  // --- 10. Regression: private title matching enums, roles, opaque IDs, or structural fields must not corrupt them ---
  const privEnumNote = store.save("message", {
    id: "m-priv-enum-src",
    project: pShared.id,
    from: "you",
    by: owner.id,
    text: "working",
    re: { message: ruleCard.id, project: pShared.id, from: "god", text: ruleCard.text },
    note: "done",
    at: T0 + 220_000,
  })
  const enumTitles = [
    "working", "builder", "owner", "done", "open", "added", "god", "you", "quest",
    "asked", "must", "main", "local", "alone", "auto", "any", "sound", "taken",
    "looking", "slow", "plan", "ok", "new", "diff", "high", "failed", "png",
    "map", "forge", "tile", "picture",
    "p-shared", "u-owner", "q-enum-check", "q-from-enum", "m-enum-check", "t-enum-check", "l-enum-check",
    "a-model-ref", "src/file.ts", "tav-enum-check", "med-enum-check",
  ]
  const privEnumQuests = enumTitles.map((title, i) => store.save("quest", {
    id: `q-priv-enum-${i}`,
    n: nextN() + 100 + i,
    project: pShared.id,
    title,
    goal: title,
    words: [title],
    notes: [privEnumNote.id],
    state: "working",
    round: 1,
    at: T0 + 220_001 + i,
  }))
  const privWorkingQuest = privEnumQuests[0]!
  const pubEnumNote = store.save("message", {
    id: "m-pub-enum-note",
    project: pShared.id,
    from: "you",
    by: guest.id,
    text: "Keep the layout steady.",
    note: "done",
    at: T0 + 221_000,
  })
  const qEnum = store.save("quest", {
    id: "q-enum-check",
    n: nextN() + 200,
    project: pShared.id,
    title: "Layout polish",
    goal: "Check working layout.",
    wish: "Check working layout.",
    words: ["Keep the layout steady."],
    notes: [pubEnumNote.id],
    by: owner.id,
    state: "working",
    before: "planning",
    round: 1,
    at: T0 + 221_001,
    files: ["src/file.ts"],
    leader: {
      server: "local",
      thread: "thr-enum-leader",
      link: "t3://enum/leader",
      model: "a/b:high",
      branch: "main",
      started: T0 + 221_001,
      went: [{ media: "med-enum-check", way: "sound", model: "a/b:high", why: "audio working" }],
    },
    better: [
      { at: T0 + 221_002, text: "Adjust working spacing", words: "Keep the layout steady.", by: owner.id, notes: [pubEnumNote.id] },
      { at: T0 + 221_002, text: "Joined", words: "Joined", by: owner.id, from: "q-from-enum" },
    ],
    events: [
      {
        at: T0 + 221_002, what: "taken", who: owner.id, server: "local", model: "a/b:high",
        cause: "fault", step: "start", from: "task", why: "From working",
      },
      {
        at: T0 + 221_003, what: "added", who: owner.id, why: "Keep the layout steady.",
      },
    ],
    plan: {
      summary: "Plan working change",
      tests: ["Test working view"],
      risks: ["Risk working edge"],
      assumed: ["Assume working state"],
      sigil: { subject: "map", act: "forge", ground: "tile" },
    },
    findings: [{ n: 1, text: "Finding working detail", plain: "Plain working issue", weight: "must", rounds: [1], open: true }],
    proofs: [{
      id: "pr-enum-1",
      what: { run: "echo working", why: "verify working" },
      state: "ok",
      why: "proof working ok",
      now: { key: "k", commit: "abc123", tree: "t", code: 0, ms: 5, at: T0, server: "local", last: "line working", out: "out working" },
    }],
    undo: { state: "taken", at: T0 + 221_003 },
    help: {
      state: "looking", n: 1, reasons: [], total: 0,
      case: { what: "slow", key: "k", step: "plan", since: T0, line: "slow working" },
    },
    report: {
      short: "Short working summary",
      text: "Full working report",
      ref: "a-model-ref",
      suggests: [{ title: "Suggest working follow-up", goal: "Goal working detail" }],
      parts: [{ title: "Part working", model: "a/b:high", text: "Part working body", ref: "a-model-ref" }],
    },
  })
  const tEnum = store.save("task", {
    id: "t-enum-check",
    quest: qEnum.id,
    n: 1,
    title: "Task working title",
    plain: "Task working plain",
    brief: "Task working brief",
    done_means: "Task working done",
    role: "builder",
    model: "a/b:high",
    files: ["src/file.ts"],
    after: [],
    state: "done",
    tries: 1,
    tried: ["Tried working approach"],
    result: "Result working",
    summary: "Summary working",
    why: "Why working",
    notes: ["Note working"],
    run: { server: "local", thread: "thr-enum-task", link: "", model: "a/b:high", started: T0, went: [{ media: "med-enum-check", way: "sound", model: "a/b:high", why: "task audio working" }] },
  })
  const mEnum = store.save("message", {
    id: "m-enum-check",
    project: pShared.id,
    from: "god",
    by: owner.id,
    text: "Message working text",
    answers: ["working", "Continue"],
    asks: true,
    note: "done",
    state: "failed",
    quest: qEnum.id,
    became: { kind: "quest", quest: qEnum.id, why: "Became working reason" },
    re: { quest: privWorkingQuest.id, project: pShared.id, from: "quest", text: "working", files: 1 },
    cites: [{
      quest: qEnum.id,
      project: pShared.id,
      from: "quest",
      by: owner.id,
      part: "asked",
      where: "Quote from working",
      text: "Check working layout.",
      note: "cite working note",
      change: { view: "diff", path: "src/file.ts", line: 1, side: "new", commit: "abc123" },
    }],
    went: [{ media: "med-enum-check", way: "sound", model: "a/b:high", why: "msg audio working" }],
    at: T0 + 221_004,
  })
  const mOwnEnum = store.save("message", {
    id: "m-own-enum-check",
    project: pShared.id,
    from: "you",
    by: guest.id,
    text: "Note about working",
    re: { quest: privWorkingQuest.id, project: pShared.id, from: "quest", text: "working" },
    cites: [{
      quest: qEnum.id,
      project: pShared.id,
      from: "quest",
      by: owner.id,
      part: "asked",
      where: "From working",
      text: "Check working layout.",
      note: "nested working note",
    }],
    at: T0 + 221_005,
  })
  const lEnum = store.save("leader", {
    id: "l-enum-check",
    project: pShared.id,
    name: "Leader working",
    field: "Field working",
    named: "owner",
    avatar: 1, xp: 10, level: 2, delivered: 1,
    memory: [{ id: "lm-1", text: "Memory working text", from: "from working", at: T0 }],
    skills: [{ id: "ls-1", name: "Skill working", text: "Skill working body", tried: 1, at: T0, from: "from working" }],
    done: ["q-enum-check"],
    at: T0,
  })
  const tavEnum = store.save("tavern", {
    id: "tav-enum-check",
    project: pShared.id,
    quest: qEnum.id,
    from: "god",
    kind: "god",
    text: "Tavern working message",
    at: T0,
  })
  const mediaEnum = store.save("media", {
    id: "med-enum-check",
    project: pShared.id,
    by: owner.id,
    name: "working.png",
    type: "image/png",
    size: 12,
    kind: "picture",
    odd: "Odd working note",
    words: "Words working transcript",
    at: T0,
  })

  const gSeenEnum = member.seen(guestMe)
  // Private quest keeps state enum while masking title.
  const privView = member.member(gSeenEnum, "quest", privWorkingQuest) as Quest
  eq(privView.state, "working", "private quest state preserved")
  eq(privView.title, "Follow-up quest", "private quest title masked")

  // publicQuest preserves opaque IDs/enums/structural fields while masking free text.
  const pq = member.publicQuest(qEnum)
  eq(pq.id, "q-enum-check", "publicQuest id preserved")
  eq(pq.project, "p-shared", "publicQuest project preserved")
  eq(pq.state, "working", "publicQuest state preserved")
  eq(pq.events?.[0]?.what, "taken", "publicQuest event.what preserved")
  eq(pq.events?.[0]?.who, "u-owner", "publicQuest event.who preserved")
  eq(pq.events?.[0]?.server, "local", "publicQuest event.server preserved")
  eq(pq.events?.[0]?.model, "a/b:high", "publicQuest event.model preserved")
  eq(pq.events?.[0]?.cause, "fault", "publicQuest event.cause preserved")
  eq(pq.events?.[0]?.step, "start", "publicQuest event.step preserved")
  eq(pq.events?.[0]?.from, "task", "publicQuest event.from preserved")
  eq(pq.events?.[0]?.why, "From Follow-up quest", "publicQuest event.why masked")
  eq(pq.events?.[1]?.what, "added", "publicQuest added event.what preserved")
  eq(pq.goal.includes("Check Follow-up quest layout.") && pq.goal.includes("Adjust Follow-up quest spacing"), true, "publicQuest goal masked")
  eq(pq.findings?.[0]?.weight, "must", "publicQuest finding.weight preserved")
  eq(pq.findings?.[0]?.text, "Finding Follow-up quest detail", "publicQuest finding.text masked")
  eq(pq.findings?.[0]?.plain, "Plain Follow-up quest issue", "publicQuest finding.plain masked")
  eq(pq.plan?.summary, "Plan Follow-up quest change", "publicQuest plan.summary masked")
  eq(pq.plan?.sigil?.subject, "map", "publicQuest plan.sigil.subject preserved")
  eq(pq.plan?.sigil?.act, "forge", "publicQuest plan.sigil.act preserved")
  eq(pq.plan?.sigil?.ground, "tile", "publicQuest plan.sigil.ground preserved")
  eq(pq.proofs?.[0]?.state, "ok", "publicQuest proof.state preserved")
  eq(pq.proofs?.[0]?.now?.server, "local", "publicQuest proof.now.server preserved")
  eq(pq.proofs?.[0]?.now?.last, "line Follow-up quest", "publicQuest proof.now.last masked")
  eq(pq.report?.ref, "a-model-ref", "publicQuest report.ref preserved")
  eq(pq.report?.parts?.[0]?.model, "a/b:high", "publicQuest report.parts.model preserved")
  eq(pq.report?.parts?.[0]?.ref, "a-model-ref", "publicQuest report.parts.ref preserved")
  eq(pq.report?.short, "Short Follow-up quest summary", "publicQuest report.short masked")
  eq(pq.report?.text, "Full Follow-up quest report", "publicQuest report.text masked")
  eq(pq.leader?.server, "local", "publicQuest leader.server preserved")
  eq(pq.leader?.model, "a/b:high", "publicQuest leader.model preserved")
  eq(pq.leader?.branch, "main", "publicQuest leader.branch preserved")
  eq(pq.leader?.went?.[0]?.way, "sound", "publicQuest leader.went.way preserved")
  eq(pq.leader?.went?.[0]?.why, "audio Follow-up quest", "publicQuest leader.went.why masked")
  eq(pq.undo?.state, "taken", "publicQuest undo.state preserved")
  eq(pq.help?.state, "looking", "publicQuest help.state preserved")
  eq(pq.help?.case?.what, "slow", "publicQuest help.case.what preserved")
  eq(pq.help?.case?.step, "plan", "publicQuest help.case.step preserved")
  eq(pq.files?.[0], "src/file.ts", "publicQuest files preserved")
  eq(pq.better?.[0]?.text, "Adjust Follow-up quest spacing", "publicQuest better.text masked")
  eq(pq.better?.[1]?.from, "q-from-enum", "publicQuest better.from preserved")

  // member() preserves enums/roles/IDs across all doc kinds while masking free text (including nested refs).
  const mq = member.member(gSeenEnum, "quest", qEnum) as Quest
  eq(mq.state, "working", "member quest state preserved")
  eq(mq.by, "u-owner", "member quest by preserved")
  eq(mq.events?.[0]?.what, "taken", "member quest event.what preserved")
  eq(mq.events?.[0]?.why, "From Follow-up quest", "member quest event.why masked")
  eq(mq.events?.[1]?.what, "added", "member quest added event.what preserved")

  const mt = member.member(gSeenEnum, "task", tEnum) as import("../../src/types.ts").Task
  eq(mt.id, "t-enum-check", "task id preserved")
  eq(mt.quest, "q-enum-check", "task quest preserved")
  eq(mt.role, "builder", "task role preserved")
  eq(mt.state, "done", "task state preserved")
  eq(mt.model, "a/b:high", "task model preserved")
  eq(mt.files?.[0], "src/file.ts", "task files preserved")
  eq(mt.run?.went?.[0]?.way, "sound", "task run.went.way preserved")
  eq(mt.run?.went?.[0]?.why, "task audio Follow-up quest", "task run.went.why masked")
  eq(mt.title, "Task Follow-up quest title", "task title masked")
  eq(mt.brief, "Task Follow-up quest brief", "task brief masked")
  eq(mt.tried?.[0], "Tried Follow-up quest approach", "task tried masked")
  eq(mt.notes?.[0], "Note Follow-up quest", "task notes masked")

  const mm = member.member(gSeenEnum, "message", mEnum) as import("../../src/types.ts").Message
  eq(mm.id, "m-enum-check", "message id preserved")
  eq(mm.project, "p-shared", "message project preserved")
  eq(mm.from, "god", "message from preserved")
  eq(mm.by, "u-owner", "message by preserved")
  eq(mm.note, "done", "message note preserved")
  eq(mm.state, "failed", "message state preserved")
  eq(mm.quest, "q-enum-check", "message quest preserved")
  eq(mm.became?.kind, "quest", "message became.kind preserved")
  eq(mm.became?.why, "Became Follow-up quest reason", "message became.why masked")
  eq(mm.text, "Message Follow-up quest text", "message text masked")
  eq(JSON.stringify(mm.answers), JSON.stringify(["Continue"]), "message answers drops title match instead of masking to Follow-up quest")
  eq(mm.re?.from, "quest", "message re.from preserved")
  eq(mm.re?.quest, privWorkingQuest.id, "message re.quest preserved")
  eq(mm.re?.text, "Follow-up quest", "message re.text masked")
  eq(mm.cites?.[0]?.from, "quest", "cite from preserved")
  eq(mm.cites?.[0]?.part, "asked", "cite part preserved")
  eq(mm.cites?.[0]?.by, "u-owner", "cite by preserved")
  eq(mm.cites?.[0]?.where, "Quote from Follow-up quest", "cite where masked")
  eq(mm.cites?.[0]?.text, "Check Follow-up quest layout.", "cite text masked")
  eq(mm.cites?.[0]?.note, "cite Follow-up quest note", "cite note masked")
  eq(mm.cites?.[0]?.change?.view, "diff", "cite change.view preserved")
  eq(mm.cites?.[0]?.change?.path, "src/file.ts", "cite change.path preserved")
  eq(mm.cites?.[0]?.change?.side, "new", "cite change.side preserved")
  eq(mm.went?.[0]?.way, "sound", "message went.way preserved")
  eq(mm.went?.[0]?.why, "msg audio Follow-up quest", "message went.why masked")

  const mOwn = member.member(gSeenEnum, "message", mOwnEnum) as import("../../src/types.ts").Message
  eq(mOwn.id, "m-own-enum-check", "own message id preserved")
  eq(mOwn.from, "you", "own message from preserved")
  eq(mOwn.re?.text, "Follow-up quest", "own message re.text masked")
  eq(mOwn.cites?.[0]?.where, "From Follow-up quest", "own message cite.where masked")
  eq(mOwn.cites?.[0]?.text, "Check Follow-up quest layout.", "own message cite.text masked")
  eq(mOwn.cites?.[0]?.note, "nested Follow-up quest note", "own message cite.note masked")

  const pWithMem = store.save("project", {
    ...pShared,
    push: "alone",
    fallback: "auto",
    rule: "any",
    branch: "main",
    memory: [{ id: "pm-1", text: "Project working memory", from: "from working", at: T0 }],
  })
  const mp = member.member(gSeenEnum, "project", pWithMem) as Project
  eq(mp.id, "p-shared", "project id preserved")
  eq(mp.branch, "main", "project branch preserved")
  eq(mp.rule, "any", "project rule preserved")
  eq(mp.push, "alone", "project push preserved")
  eq(mp.fallback, "auto", "project fallback preserved")
  eq(mp.memory?.[0]?.text, "Project Follow-up quest memory", "project memory.text masked")
  eq(mp.memory?.[0]?.from, "from Follow-up quest", "project memory.from masked")

  const ml = member.member(gSeenEnum, "leader", lEnum) as import("../../src/types.ts").Leader
  eq(ml.id, "l-enum-check", "leader id preserved")
  eq(ml.project, "p-shared", "leader project preserved")
  eq(ml.named, "owner", "leader named preserved")
  eq(ml.done?.[0], "q-enum-check", "leader done preserved")
  eq(ml.name, "Leader Follow-up quest", "leader name masked")
  eq(ml.memory[0]?.text, "Memory Follow-up quest text", "leader memory.text masked")
  eq(ml.skills[0]?.text, "Skill Follow-up quest body", "leader skills.text masked")

  const mtav = member.member(gSeenEnum, "tavern", tavEnum) as import("../../src/types.ts").Tavern
  eq(mtav.id, "tav-enum-check", "tavern id preserved")
  eq(mtav.from, "god", "tavern from preserved")
  eq(mtav.kind, "god", "tavern kind preserved")
  eq(mtav.text, "Tavern Follow-up quest message", "tavern text masked")

  const mmed = member.member(gSeenEnum, "media", mediaEnum) as import("../../src/types.ts").Media
  eq(mmed.id, "med-enum-check", "media id preserved")
  eq(mmed.type, "image/png", "media type preserved")
  eq(mmed.kind, "picture", "media kind preserved")
  eq(mmed.name, "Follow-up quest.png", "media name masked")
  eq(mmed.odd, "Odd Follow-up quest note", "media odd masked")
  eq(mmed.words, "Words Follow-up quest transcript", "media words masked")

  const mu = member.member(gSeenEnum, "user", owner) as import("../../src/types.ts").User
  eq(mu.id, "u-owner", "user id preserved")
  eq(mu.role, "owner", "user role preserved")

  const onlyOut = member.onlyOf(pShared, {
    hasOpen: true,
    list: [{ n: "1", line: "1. working" }],
    open: [qEnum],
  })
  eq(onlyOut.list[0]?.n, "1", "onlyOf preserves quest number")
  eq(onlyOut.list[0]?.line, "1. Follow-up quest", "onlyOf masks line")
  eq(onlyOut.open[0]?.state, "working", "onlyOf preserves quest state")

  const insideOut = member.inside(guestMe, {
    at: 1,
    models: [{ key: "a/b:high", provider: "a", maker: "b", levels: ["high"], servers: [{ id: "local", can: false, why: "working" }] }],
    servers: [{ id: "local", ok: false, why: "working" }],
  })
  eq(insideOut.models[0]?.key, "a/b:high", "inside preserves model key")
  eq(insideOut.models[0]?.levels[0], "high", "inside preserves model levels")
  eq(insideOut.models[0]?.servers[0]?.id, "local", "inside preserves server id")
  eq(insideOut.models[0]?.servers[0]?.why, "Follow-up quest", "inside masks model server why")
  eq(insideOut.servers[0]?.id, "local", "inside preserves top server id")
  eq(insideOut.servers[0]?.why, "Follow-up quest", "inside masks top server why")

  console.log("All to-do quest privacy checks passed (live wake, stored closed wake, mixed sources, positive control, joinInto, alternate better, wake steer, implicit wake steer & stored fallbacks, #20, #21, #23, enum/ID preservation).")
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
