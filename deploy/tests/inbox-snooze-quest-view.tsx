/** Focused component and Inbox integration fixtures for linked-quest Snooze. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import type { ComponentProps } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { InboxSnooze } from "../../src/inbox-snooze.ts"
import type { Need } from "../../src/needs.ts"
import type { Quest, Question, User } from "../../src/types.ts"
import { answerImpact } from "../../src/web/game/inbox-impact.ts"
import { InboxImpact, InboxView, replyToGod } from "../../src/web/game/inbox.tsx"
import { inboxProjects } from "../../src/web/game/inbox-projects.ts"
import {
  getQuestionPartDrafts,
  getStoredPicks,
  questionDraftKey,
  setQuestionPartDrafts,
  setStoredPicks,
} from "../../src/web/game/question.tsx"
import { useLiveStore } from "../../src/web/live.ts"
import { project } from "../made-up.ts"

// At 14:00 local, “In an hour” is deliberately merged with the 15:00 preset.
const NOW = new Date(2026, 5, 15, 9).getTime()

const LONG_TITLE =
  "Coordinate final print press calibration and cover proofing across editions before locking the binding run"

const owner: User = { id: "owner-1", role: "owner", name: "Owner", email: "owner@example.invalid", at: NOW }
const owned = { ...project, projectOwner: true }
const otherProject = { ...project, id: "studio", name: "Studio", projectOwner: true }
const hiddenProject = { ...project, id: "private", name: "Private press", members: [], owners: [] }

const ask: Question = {
  id: "edition-choice",
  n: 1,
  at: NOW - 60_000,
  who: "leader",
  thread: "print",
  server: "home",
  state: "open",
  kind: "asked",
  about: "other",
  parts: [
    { text: "Which editions?", choices: ["Print", "Audio"], multi: true },
    { text: "Which cover?", choices: [] },
  ],
}

const source: Quest = {
  id: "edition",
  n: 1,
  title: "Choose editions",
  goal: "Make a guide",
  round: 1,
  at: ask.at,
  project: owned.id,
  state: "planning",
  leader: { server: "home", thread: "print", started: ask.at, link: "", model: "fixture" },
  questions: [ask],
  answerEligible: true,
} as Quest

const linkedTarget: Quest = {
  id: "press",
  n: 7,
  title: "Prepare print press",
  goal: "Set up the press",
  round: 1,
  at: ask.at,
  project: owned.id,
  state: "working",
}

const longTarget: Quest = {
  id: "press-long",
  n: 18,
  title: LONG_TITLE,
  goal: "Wrap cleanly on phones",
  round: 1,
  at: ask.at,
  project: owned.id,
  state: "working",
}

const duplicateOtherWorkspace: Quest = {
  id: "studio-press",
  n: 7,
  title: "Studio duplicate number",
  goal: "Different workspace same quest number",
  round: 1,
  at: ask.at,
  project: otherProject.id,
  state: "working",
}

const hiddenTarget: Quest = {
  id: "private-press",
  n: 8,
  title: "Confidential press run",
  goal: "Must never leak",
  round: 1,
  at: ask.at,
  project: hiddenProject.id,
  state: "working",
}

const need: Need = {
  key: "edition:question:edition-choice",
  kind: "question",
  at: ask.at,
  project: owned.id,
  quest: source.id,
  question: ask.id,
  title: "Choose editions",
  body: "Which editions?",
  url: "/#inbox/edition-choice",
  answers: [],
}

// Baseline check: verify Inbox renders the question and Snooze before asserting quest-snooze features.
const baselineControlSource = readFileSync(
  resolve(import.meta.dir, "../../src/web/game/inbox-snooze-control.tsx"),
  "utf8",
)
const inboxBaseline = renderToStaticMarkup(
  <InboxView
    needs={[need]}
    now={NOW}
    outbox={[]}
    answer={() => true}
    reply={replyToGod}
    live={{
      me: owner,
      state: "open",
      wrong: "",
      project: [owned],
      message: [],
      quest: [source, linkedTarget],
    }}
  />,
)
assert.ok(
  inboxBaseline.includes('data-question="edition-choice"') && inboxBaseline.includes(">Snooze<"),
  "Inbox renders the open question and Snooze control",
)
assert.ok(
  baselineControlSource.includes("data-snooze-quest") && baselineControlSource.includes("When a linked quest finishes"),
  "InboxSnoozeControl must offer linked quest choices inside Snooze",
)

const { InboxSnoozeControlView } = await import("../../src/web/game/inbox-snooze-control.tsx")

const questSnooze = {
  project: need.project!,
  key: need.key,
  at: need.at,
  trigger: { kind: "quest", questId: linkedTarget.id },
} as unknown as InboxSnooze

const timeSnooze: InboxSnooze = {
  project: need.project!,
  key: need.key,
  at: need.at,
  trigger: { kind: "time", until: NOW + 3_600_000 },
}

const noop = () => {}

/** Reproducible states for independent visual inspection at 360, 390 and 1440 px. */
export const fixtureStates = {
  openWithTargets: {
    need,
    targets: [linkedTarget, longTarget],
    connected: true,
    now: NOW,
    pending: false,
    initialOpen: true,
    onSave: noop,
  },
  openNoTargets: {
    need,
    targets: [],
    connected: true,
    now: NOW,
    pending: false,
    initialOpen: true,
    onSave: noop,
  },
  savedQuestVisible: {
    need,
    snooze: questSnooze,
    targets: [linkedTarget, duplicateOtherWorkspace, hiddenTarget],
    connected: true,
    now: NOW,
    pending: false,
    onSave: noop,
  },
  savedQuestHidden: {
    need,
    snooze: questSnooze,
    targets: [duplicateOtherWorkspace, hiddenTarget],
    connected: true,
    now: NOW,
    pending: false,
    onSave: noop,
  },
  savedQuestOffline: {
    need,
    snooze: questSnooze,
    targets: [linkedTarget],
    connected: false,
    now: NOW,
    pending: false,
    onSave: noop,
  },
  savedTime: {
    need,
    snooze: timeSnooze,
    targets: [linkedTarget],
    connected: true,
    now: NOW,
    pending: false,
    onSave: noop,
  },
}

function assertAllButtonsNonSubmit(html: string, label: string) {
  const buttons = [...html.matchAll(/<button\b[^>]*>/g)].map(m => m[0])
  assert.ok(buttons.length > 0, `${label}: expected at least one button`)
  for (const tag of buttons) {
    assert.ok(/\btype="button"/.test(tag), `${label}: button must be type="button": ${tag}`)
    assert.ok(!/\btype="submit"/.test(tag), `${label}: button must not submit: ${tag}`)
  }
}

// 1. Open picker with eligible targets: shows readable #n + title, long title wraps, preserves time choices.
{
  const html = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.openWithTargets} />)
  assert.ok(html.includes("When a linked quest finishes"), "open picker shows linked quest section")
  assert.ok(html.includes('data-snooze-quest="press"'), "renders stable id attribute for target")
  assert.ok(html.includes("#7") && html.includes("Prepare print press"), "renders readable number and title")
  assert.ok(html.includes("#18") && html.includes(LONG_TITLE), "renders full long title without truncation")
  assert.ok(html.includes("In an hour") && html.includes("Set time"), "preserves time presets and custom time")
  assert.ok(html.includes(">Close<"), "preserves Close button")
  assertAllButtonsNonSubmit(html, "openWithTargets")
}

// 2. Open picker with no eligible targets: omits linked quest section cleanly while keeping time choices.
{
  const emptyHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.openNoTargets} />)
  assert.ok(!emptyHtml.includes("When a linked quest finishes"), "omits linked quest section when targets empty")
  assert.ok(!emptyHtml.includes("data-snooze-quest="), "renders no quest buttons when targets empty")
  assert.ok(emptyHtml.includes("In an hour") && emptyHtml.includes("Set time"), "preserves time controls")
  assertAllButtonsNonSubmit(emptyHtml, "openNoTargets")

  const omittedHtml = renderToStaticMarkup(
    <InboxSnoozeControlView {...fixtureStates.openNoTargets} targets={undefined} />,
  )
  assert.ok(!omittedHtml.includes("When a linked quest finishes"), "omits linked quest section when targets undefined")
}

// 3. Cross-workspace duplicate numbers and hidden targets never appear in picker options.
{
  const html = renderToStaticMarkup(
    <InboxSnoozeControlView
      {...fixtureStates.openWithTargets}
      targets={[linkedTarget, duplicateOtherWorkspace, hiddenTarget]}
    />,
  )
  assert.ok(html.includes('data-snooze-quest="press"'), "keeps same-project target")
  assert.ok(!html.includes("studio-press") && !html.includes("Studio duplicate number"), "excludes other workspace quest")
  assert.ok(!html.includes("private-press") && !html.includes("Confidential press run"), "excludes hidden workspace quest")
}

// 4. Saved quest snooze shows Unresolved, matched title by project + stable id, and Return now.
{
  const html = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.savedQuestVisible} />)
  assert.ok(html.includes('data-snoozed="true"'), "marks snoozed state")
  assert.ok(html.includes('data-snooze-kind="quest"'), "marks quest reminder kind")
  assert.ok(html.includes("Unresolved"), "keeps question visibly Unresolved")
  assert.ok(html.includes("#7") && html.includes("Prepare print press"), "displays matched quest number and title")
  assert.ok(html.includes('data-snooze-target="press"'), "marks matched target id")
  assert.ok(!html.includes("Studio duplicate number"), "does not match duplicate number from another workspace")
  assert.ok(!html.includes("Confidential press run"), "does not leak hidden quest")
  assert.ok(html.includes(">Return now<") && !html.includes(">Snooze<"), "replaces Snooze with Return now")
  assertAllButtonsNonSubmit(html, "savedQuestVisible")
}

// 5. Saved quest snooze whose target disappeared or became inaccessible never leaks a title.
{
  const html = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.savedQuestHidden} />)
  assert.ok(html.includes("Unresolved"), "still visibly Unresolved when target unavailable")
  assert.ok(html.includes("Returns when linked quest finishes"), "uses safe fallback copy")
  assert.ok(!html.includes("Prepare print press"), "never retains unprovided target label")
  assert.ok(!html.includes("Studio duplicate number"), "never matches same quest number from another project")
  assert.ok(!html.includes("Confidential press run"), "never leaks hidden quest label")
  assert.ok(!html.includes("data-snooze-target="), "omits target id attribute when unmatched")
}

// 6. Offline, pending and error states for quest snooze.
{
  const offlineHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.savedQuestOffline} />)
  assert.ok(offlineHtml.includes("Offline. Reconnect to change reminders."), "announces offline state")
  assert.ok(offlineHtml.includes('disabled=""'), "disables Return now when offline")

  const pendingHtml = renderToStaticMarkup(
    <InboxSnoozeControlView {...fixtureStates.openWithTargets} pending />,
  )
  assert.ok(pendingHtml.includes('aria-busy="true"') && pendingHtml.includes("Saving…"), "announces pending save")
  assert.ok(pendingHtml.includes('disabled=""'), "disables linked quest options while pending")

  const errorHtml = renderToStaticMarkup(
    <InboxSnoozeControlView {...fixtureStates.openWithTargets} error="Could not save reminder." />,
  )
  assert.ok(errorHtml.includes('role="alert"') && errorHtml.includes("Could not save reminder."), "shows save alert")
  assert.ok(errorHtml.includes(">Try again<"), "offers Retry")
}

// 7. Time snooze continues to work unchanged alongside linked-quest support.
{
  const html = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.savedTime} />)
  assert.ok(html.includes('data-snooze-kind="time"'), "marks time reminder kind")
  assert.ok(html.includes("Unresolved") && html.includes("<time "), "keeps time display and Unresolved")
  assert.ok(!html.includes("Prepare print press"), "does not display quest label for time snooze")
}

// 8. InboxView integration: InboxImpact stays accurate (3 -> 2) independently of snooze kind and target eligibility, and drafts survive.
{
  const waiting = (n: number, answerEligible: boolean): Quest => ({
    ...source,
    id: "next-" + n,
    n,
    title: `Blocked quest ${n}`,
    questions: [],
    leader: undefined,
    behind: [source.n],
    answerEligible,
  }) as Quest
  const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  const saved = new Map<string, string>()
  const draft = questionDraftKey(ask.id, owner.id)
  const before = useLiveStore.getState()
  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => saved.get(key) ?? null,
        setItem: (key: string, value: string) => saved.set(key, value),
        removeItem: (key: string) => saved.delete(key),
      },
    })
    setQuestionPartDrafts(draft, { 1: "Keep the lighthouse" })
    setStoredPicks(draft, { 0: ["Audio"] })

    for (const count of [3, 2]) {
      const quests = [source, waiting(2, true), waiting(3, count === 3), linkedTarget, duplicateOtherWorkspace, hiddenTarget]
      const baseLive: ComponentProps<typeof InboxView>["live"] = {
        me: { ...owner, inboxSnoozes: [questSnooze] } as User,
        state: "open",
        wrong: "",
        project: [owned, otherProject],
        quest: quests,
        message: [],
      }
      const impactQueue = inboxProjects(baseLive, [need])
      const impact = answerImpact(need, impactQueue, [])
      const expanded = renderToStaticMarkup(<InboxImpact quests={impact} defaultOpen />)
      assert.deepEqual(
        [...expanded.matchAll(/class="ib-impact-link"[^>]*href="([^"]+)"/g)].map(m => m[1]),
        ["#w/lantern/quest/edition", "#w/lantern/quest/next-2", "#w/lantern/quest/next-3"].slice(0, count),
      )

      const snap = { ...before.snap, ...baseLive, seen: true }
      useLiveStore.setState({ ...snap, snap, projectById: new Map(baseLive.project.map(p => [p.id, p])) })
      const html = renderToStaticMarkup(
        <InboxView
          live={baseLive}
          needs={[need]}
          outbox={[]}
          now={NOW}
          impactQueue={impactQueue}
          answer={() => true}
          reply={replyToGod}
        />,
      )
      assert.ok(html.includes(`This answer unblocks ${count} quests`), `impact count ${count} visible while snoozed`)
      assert.ok(html.includes("Keep the lighthouse"), "draft preserved while snoozed")
      assert.ok(!html.includes("Confidential press run"), "hidden quest never leaks in InboxView")
    }
    assert.deepEqual(getQuestionPartDrafts(draft), { 1: "Keep the lighthouse" })
    assert.deepEqual(getStoredPicks(draft), { 0: ["Audio"] })
  } finally {
    setStoredPicks(draft, {})
    setQuestionPartDrafts(draft, {})
    useLiveStore.setState(before)
    if (storage) Object.defineProperty(globalThis, "localStorage", storage)
    else Reflect.deleteProperty(globalThis, "localStorage")
  }
}

// 9. Static wiring checks: Inbox imports questSnoozeTargets, keeps single answerImpact, and never caches target labels.
{
  const inboxSource = readFileSync(resolve(import.meta.dir, "../../src/web/game/inbox.tsx"), "utf8")
  assert.ok(
    inboxSource.includes('from "../../inbox-snooze-targets.ts"'),
    "inbox.tsx imports questSnoozeTargets from src/inbox-snooze-targets.ts",
  )
  assert.ok(
    inboxSource.includes("questSnoozeTargets(currentNeed, queue.accessibleQuests, live.message)"),
    "inbox.tsx computes targets from current eligible need and authorized snapshots",
  )
  assert.equal(
    (inboxSource.match(/answerImpact\(/g) ?? []).length,
    1,
    "inbox.tsx keeps a single answerImpact call independent of snooze target eligibility",
  )
  assert.ok(
    baselineControlSource.includes('{ kind: "quest", questId: q.id }'),
    "linked quest button submits { kind: 'quest', questId: q.id }",
  )
  assert.ok(
    baselineControlSource.includes('e.key === "Escape"') && baselineControlSource.includes("restoreFocus"),
    "preserves Escape dismissal and focus restoration",
  )
}

console.log("Inbox quest snooze view: eligible picker, long labels, empty choices, duplicate numbers, hidden labels, offline/pending/retry, time snooze and 3->2 impact passed")
