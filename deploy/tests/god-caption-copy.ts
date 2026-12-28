/**
 * Pure state-to-copy mapping tests for workspace God chat notifications
 * (Fold into header A and Side flag E).
 */
import assert from "node:assert/strict"
import { godCaptionCopy, type GodCaptionCopyInput } from "../../src/web/game/chat/god-caption-copy.ts"

function caption(overrides: Partial<GodCaptionCopyInput>): GodCaptionCopyInput {
  return {
    id: 1,
    elapsedMs: 0,
    folded: false,
    expanded: false,
    paused: false,
    project: "Lantern",
    questId: "q12",
    questN: 12,
    title: "Restore skill sync",
    state: "Working",
    text: "Detail text",
    moment: "taken",
    ...overrides,
  }
}

// Posted (with and without quest number)
assert.deepEqual(
  godCaptionCopy(caption({ moment: "posted", state: "Queued", leaderId: undefined, leaderName: undefined })),
  { headline: "Quest #12 posted", status: "Posted" },
)
assert.deepEqual(
  godCaptionCopy(caption({ moment: "posted", state: "Queued", questN: undefined })),
  { headline: "Quest posted", status: "Posted" },
)

// Planning vs working
assert.deepEqual(
  godCaptionCopy(caption({ moment: "taken", state: "Planning", leaderName: "Liv" })),
  { headline: "Liv is planning #12", status: "Planning" },
)
assert.deepEqual(
  godCaptionCopy(caption({ moment: "taken", state: "Planning", leaderName: undefined })),
  { headline: "Planning #12", status: "Planning" },
)
assert.deepEqual(
  godCaptionCopy(caption({ moment: "taken", state: "Working", leaderName: "Liv" })),
  { headline: "Liv is building #12", status: "Working" },
)
assert.deepEqual(
  godCaptionCopy(caption({ moment: "taken", state: "Working", leaderName: undefined })),
  { headline: "Working on #12", status: "Working" },
)

// Repairs and Angel findings
assert.deepEqual(
  godCaptionCopy(caption({ moment: "back", state: "Working", leaderName: "Liv" })),
  { headline: "Liv is fixing #12", status: "Repairs" },
)
assert.deepEqual(
  godCaptionCopy(caption({ moment: "wound", state: "Working", leaderName: "Liv" })),
  { headline: "Liv is fixing #12", status: "Repairs" },
)
assert.deepEqual(
  godCaptionCopy(caption({ moment: "wound", state: "Angel review", leaderName: undefined })),
  { headline: "Problem found on #12", status: "Repairs" },
)
assert.deepEqual(
  godCaptionCopy(caption({ moment: "healed", state: "Working" })),
  { headline: "Fixed problem on #12", status: "Fixed" },
)

// Angel review, passed, finishing, going live
assert.deepEqual(
  godCaptionCopy(caption({ moment: "judge", state: "Angel review" })),
  { headline: "Angel is reviewing #12", status: "Angel" },
)
assert.deepEqual(
  godCaptionCopy(caption({ moment: "passed", state: "Passed" })),
  { headline: "Angel passed #12", status: "Passed" },
)
assert.deepEqual(
  godCaptionCopy(caption({ moment: "passed", state: "Finishing" })),
  { headline: "Finishing #12", status: "Finishing" },
)
assert.deepEqual(
  godCaptionCopy(caption({ moment: "passed", state: "Going live" })),
  { headline: "#12 is going live", status: "Going live" },
)

// Questions, permission, plan approval vs release approval (all distinct)
const question = godCaptionCopy(caption({ moment: "asks", state: "Question requested" }))
const permission = godCaptionCopy(caption({ moment: "asks", state: "Permission needed" }))
const plan = godCaptionCopy(caption({ moment: "asks", state: "Plan approval requested", decision: "plan" }))
const release = godCaptionCopy(caption({ moment: "asks", state: "Release approval requested", decision: "release" }))
assert.deepEqual(question, { headline: "Question on #12", status: "Question" })
assert.deepEqual(permission, { headline: "Permission needed for #12", status: "Permission" })
assert.deepEqual(plan, { headline: "Approve plan for #12", status: "Plan" })
assert.deepEqual(release, { headline: "Approve release for #12", status: "Release" })
assert.notEqual(plan.headline, release.headline)
assert.notEqual(plan.status, release.status)
assert.deepEqual(
  godCaptionCopy(caption({ moment: "asks", state: "Waiting", decision: "plan" })),
  { headline: "Approve plan for #12", status: "Plan" },
)
assert.deepEqual(
  godCaptionCopy(caption({ moment: "asks", state: "Waiting", decision: "release" })),
  { headline: "Approve release for #12", status: "Release" },
)

// Reports vs delivered vs confirmed live (all distinct)
const report = godCaptionCopy(caption({ moment: "delivered", state: "Delivered", report: true, confirmedLive: false }))
const delivered = godCaptionCopy(caption({ moment: "delivered", state: "Delivered", report: false, confirmedLive: false }))
const live = godCaptionCopy(caption({ moment: "delivered", state: "Delivered", report: false, confirmedLive: true }))
const liveMoment = godCaptionCopy(caption({ moment: "live", state: "Delivered" }))
assert.deepEqual(report, { headline: "#12 report ready", status: "Report" })
assert.deepEqual(delivered, { headline: "#12 delivered", status: "Delivered" })
assert.deepEqual(live, { headline: "#12 went live", status: "Live" })
assert.deepEqual(liveMoment, { headline: "#12 went live", status: "Live" })
assert.notEqual(report.headline, delivered.headline)
assert.notEqual(delivered.headline, live.headline)
assert.notEqual(report.status, live.status)

// Failure and blocked states
assert.deepEqual(godCaptionCopy(caption({ moment: "stuck", state: "Broken" })), { headline: "#12 hit a failure", status: "Failed" })
assert.deepEqual(godCaptionCopy(caption({ moment: "stuck", state: "Stuck" })), { headline: "#12 is stuck", status: "Stuck" })
assert.deepEqual(godCaptionCopy(caption({ moment: "stuck", state: "Paused" })), { headline: "#12 is paused", status: "Paused" })
assert.deepEqual(godCaptionCopy(caption({ moment: "stuck", state: "Stopped" })), { headline: "#12 stopped", status: "Stopped" })
assert.deepEqual(godCaptionCopy(caption({ moment: "stuck", state: "Waiting" })), { headline: "#12 is waiting", status: "Waiting" })
assert.deepEqual(godCaptionCopy(caption({ moment: "stuck", state: "Looking" })), { headline: "Looking into #12", status: "Looking" })
assert.deepEqual(godCaptionCopy(caption({ moment: "stuck", state: "Joined" })), { headline: "#12 joined", status: "Joined" })
assert.deepEqual(godCaptionCopy(caption({ moment: "stuck", state: "Taken back" })), { headline: "#12 taken back", status: "Taken back" })

// Tasks and veins
assert.deepEqual(godCaptionCopy(caption({ moment: "task", state: "Done" })), { headline: "All parts done on #12", status: "Done" })
assert.deepEqual(godCaptionCopy(caption({ moment: "vein", state: "Done" })), { headline: "Part done on #12", status: "Done" })
assert.deepEqual(godCaptionCopy(caption({ moment: "vein", state: "Waiting" })), { headline: "#12 is waiting", status: "Waiting" })

// Leader level without questId must never fabricate a quest number
const levelWithName = godCaptionCopy(caption({
  moment: "level",
  state: "Level up",
  questId: undefined,
  questN: undefined,
  leaderName: "Liv",
  level: 5,
}))
assert.deepEqual(levelWithName, { headline: "Liv reached level 5", status: "Lv 5" })
assert.ok(!levelWithName.headline.includes("#"))
assert.ok(!levelWithName.status.includes("#"))

// Even if a stale questN were passed on a level event, do not print it.
const levelIgnoresQuestN = godCaptionCopy(caption({
  moment: "level",
  state: "Level up",
  questId: undefined,
  questN: 99,
  leaderName: "Liv",
  level: 6,
}))
assert.deepEqual(levelIgnoresQuestN, { headline: "Liv reached level 6", status: "Lv 6" })
assert.ok(!levelIgnoresQuestN.headline.includes("#99"))

assert.deepEqual(
  godCaptionCopy(caption({ moment: "level", state: "Level up", questId: undefined, questN: undefined, leaderName: undefined, level: 3 })),
  { headline: "Leader reached level 3", status: "Lv 3" },
)
assert.deepEqual(
  godCaptionCopy(caption({ moment: "level", state: "Level up", questId: undefined, questN: undefined, leaderName: "Liv", level: undefined })),
  { headline: "Liv leveled up", status: "Level up" },
)

// Streak
assert.deepEqual(
  godCaptionCopy(caption({ moment: "streak", state: "First-try streak", leaderName: "Liv" })),
  { headline: "Liv hit a first-try streak", status: "Streak" },
)

// No generic pill prefixes like "Working: " or "Queued: "
for (const sample of [
  godCaptionCopy(caption({ moment: "posted", state: "Queued" })),
  godCaptionCopy(caption({ moment: "back", state: "Working", leaderName: "Liv" })),
  godCaptionCopy(caption({ moment: "asks", state: "Plan approval requested", decision: "plan" })),
  godCaptionCopy(caption({ moment: "asks", state: "Release approval requested", decision: "release" })),
  godCaptionCopy(caption({ moment: "delivered", state: "Delivered", confirmedLive: true })),
]) {
  assert.ok(!/^(Queued|Working|Planning|Delivered|Repairs|Live):\s/i.test(sample.headline), `unexpected pill prefix in "${sample.headline}"`)
}

console.log("god-caption-copy: OK")
