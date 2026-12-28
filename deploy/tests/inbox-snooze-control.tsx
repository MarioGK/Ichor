/** Focused rendering, validation, time zone, DST, accessibility and state fixtures for InboxSnoozeControl. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import type { Need } from "../../src/needs.ts"
import type { InboxSnooze } from "../../src/inbox-snooze.ts"
import { project } from "../made-up.ts"
import { InboxView, replyToGod } from "../../src/web/game/inbox.tsx"
import { inboxSnoozeSave } from "../../src/web/game/inbox-snooze-save.ts"

process.env.TZ = "America/New_York"

const local = (y: number, month: number, d: number, h: number, minute = 0) =>
  new Date(y, month - 1, d, h, minute, 0, 0).getTime()

const morning = local(2026, 6, 10, 10, 0)
const afternoon = local(2026, 6, 10, 15, 0)
const late = local(2026, 6, 10, 18, 0)
const need: Need = {
  key: "q1:question:edition-choice",
  kind: "question",
  at: morning - 60_000,
  project: "lantern",
  quest: "q1",
  question: "edition-choice",
  title: "Lantern: Which editions?",
  body: "Which editions?",
  url: "/#inbox/edition-choice",
  answers: [],
}

// Both revisions can render Inbox. Check the actual question before loading the new control directly.
const inbox = renderToStaticMarkup(<InboxView needs={[need]} now={morning} outbox={[]}
  answer={() => true} reply={replyToGod} live={{
    me: { id: "owner-1", role: "owner", name: "Owner", email: "", at: morning },
    state: "open", wrong: "", project: [project], message: [],
    quest: [{
      id: need.quest!, n: 1, project: project.id, title: need.title, goal: need.body,
      state: "working", round: 1, at: need.at,
      questions: [{
        id: need.question!, n: 1, who: "leader", thread: "print", server: "home", at: need.at,
        kind: "asked", about: "other", state: "open", parts: [{ text: need.body, choices: [] }],
      }],
    }],
  }} />)
assert.ok(inbox.includes('data-question="edition-choice"') && inbox.includes("Send answer"),
  "Inbox renders the open question and its answer form")
assert.ok(inbox.includes(">Snooze<"), "Inbox offers Snooze alongside the answer form")

const {
  InboxSnoozeControlView,
  formatReturnTime,
  parseLocalDateTime,
  toLocalDateTimeInput,
} = await import("../../src/web/game/inbox-snooze-control.tsx")

const savedSnooze: InboxSnooze = {
  project: need.project!,
  key: need.key,
  at: need.at,
  trigger: { kind: "time", until: afternoon },
}

const noop = () => {}

/** Deterministic states for independent visual inspection. */
export const fixtureStates = {
  active: {
    need,
    connected: true,
    now: morning,
    pending: false,
    onSave: noop,
  },
  openPicker: {
    need,
    connected: true,
    now: morning,
    pending: false,
    initialOpen: true,
    initialCustom: toLocalDateTimeInput(local(2026, 6, 10, 16, 30)),
    onSave: noop,
  },
  pending: {
    need,
    connected: true,
    now: morning,
    pending: true,
    initialOpen: true,
    onSave: noop,
  },
  failure: {
    need,
    connected: true,
    now: morning,
    pending: false,
    error: "Could not save reminder.",
    initialOpen: true,
    onSave: noop,
  },
  saved: {
    need,
    snooze: savedSnooze,
    connected: true,
    now: morning,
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

// 1. Active closed state: exact 'Snooze' trigger, aria-expanded=false, no 'Return now'.
const activeHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.active} />)
assert.ok(activeHtml.includes(">Snooze<"), "active card renders exact Snooze label")
assert.ok(!activeHtml.includes("Return now"), "active card does not show Return now")
assert.ok(activeHtml.includes('aria-expanded="false"'), "closed disclosure sets aria-expanded=false")
const controlsMatch = /aria-controls="([^"]+)"/.exec(activeHtml)
assert.ok(controlsMatch?.[1], "trigger links to panel id via aria-controls")
assertAllButtonsNonSubmit(activeHtml, "active")

// 2. Open picker (morning): future presets including 'This afternoon at 15:00', privacy copy, and datetime-local input.
const openHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.openPicker} />)
assert.ok(openHtml.includes('aria-expanded="true"'), "open disclosure sets aria-expanded=true")
const openControls = /aria-controls="([^"]+)"/.exec(openHtml)?.[1]
assert.ok(openControls && openHtml.includes(`id="${openControls}"`), "panel id matches aria-controls")
assert.ok(openHtml.includes("This afternoon at 15:00"), "morning picker offers This afternoon preset")
assert.ok(openHtml.includes("In an hour"), "morning picker offers In an hour preset")
assert.ok(openHtml.includes("Tomorrow morning at 09:00"), "morning picker offers Tomorrow morning preset")
assert.ok(openHtml.includes('type="datetime-local"'), "picker includes explicit local date/time input")
assert.ok(openHtml.includes(">Set time<"), "picker includes non-submit Set time action")
assert.ok(openHtml.includes(">Close<"), "picker includes Close control")
assert.ok(openHtml.includes("Private reminder for you. Does not answer or change blocked work."),
  "open picker states privacy and that blockers stay unchanged")
assert.ok(openHtml.includes("Uses your device time zone. Private to you."),
  "open picker hints device time zone and privacy")
assertAllButtonsNonSubmit(openHtml, "openPicker")

// 3. Open picker (after 15:00): omits past 'This afternoon at 15:00' preset.
const lateOpenHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.openPicker} now={late} />)
assert.ok(!lateOpenHtml.includes("This afternoon at 15:00"), "late picker omits past afternoon preset")
assert.ok(lateOpenHtml.includes("In an hour"), "late picker keeps future In an hour preset")
assert.ok(lateOpenHtml.includes("Tomorrow morning at 09:00"), "late picker keeps future Tomorrow morning preset")
assertAllButtonsNonSubmit(lateOpenHtml, "lateOpenPicker")

// 4. Saved state: visibly unresolved status, localized return date/time, privacy copy, exact 'Return now' instead of 'Snooze'.
const savedHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.saved} />)
assert.ok(savedHtml.includes("Unresolved"), "saved card shows visibly unresolved status")
assert.ok(savedHtml.includes(">Return now<"), "saved card renders exact Return now label")
assert.ok(!savedHtml.includes(">Snooze<"), "saved card replaces Snooze with Return now")
assert.ok(savedHtml.includes("Private to you. Blocked work stays unchanged."),
  "saved card states privacy and unchanged blocked work")
const expectedReturn = formatReturnTime(afternoon)
assert.ok(savedHtml.includes(`<time dateTime="${new Date(afternoon).toISOString()}">`)
  || savedHtml.includes(`<time datetime="${new Date(afternoon).toISOString()}">`),
  "saved card renders semantic time element")
assert.ok(savedHtml.includes(expectedReturn), "saved card displays localized return date and time")
assertAllButtonsNonSubmit(savedHtml, "saved")

// 5. Pending states (active saving and saved returning).
const pendingHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.pending} />)
assert.ok(pendingHtml.includes('aria-busy="true"'), "pending active card sets aria-busy=true")
assert.ok(pendingHtml.includes('role="status"') && pendingHtml.includes("Saving…"), "pending active card announces Saving…")
assert.ok(/class="[^"]*ib-snooze-preset[^"]*"[^>]*disabled=""|disabled=""[^>]*class="[^"]*ib-snooze-preset/.test(pendingHtml)
  || pendingHtml.includes('disabled=""'), "pending active card disables actions")
assertAllButtonsNonSubmit(pendingHtml, "pending")

const pendingSavedHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.saved} pending />)
assert.ok(pendingSavedHtml.includes('aria-busy="true"'), "pending saved card sets aria-busy=true")
assert.ok(pendingSavedHtml.includes("Returning…"), "pending saved card announces Returning…")
assert.ok(pendingSavedHtml.includes('disabled=""'), "pending saved card disables Return now while pending")
assertAllButtonsNonSubmit(pendingSavedHtml, "pendingSaved")

// 6. Failure and retry states (active and saved).
const failureHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.failure} />)
assert.ok(failureHtml.includes('role="alert"'), "failure state uses role=alert")
assert.ok(failureHtml.includes("Could not save reminder."), "failure state shows error message")
assert.ok(failureHtml.includes(">Try again<"), "failure state provides Retry control")
assertAllButtonsNonSubmit(failureHtml, "failure")

const savedFailureHtml = renderToStaticMarkup(
  <InboxSnoozeControlView {...fixtureStates.saved} error="Could not return question." />,
)
assert.ok(savedFailureHtml.includes('role="alert"') && savedFailureHtml.includes("Could not return question."),
  "saved failure state shows alert")
assert.ok(savedFailureHtml.includes(">Try again<"), "saved failure state provides Retry control")
assertAllButtonsNonSubmit(savedFailureHtml, "savedFailure")

// 7. Validation error state and strict local date/time parsing (past, invalid, DST spring-forward gap, DST fall-back repeat).
const invalidHtml = renderToStaticMarkup(
  <InboxSnoozeControlView {...fixtureStates.openPicker} initialCustom="2026-02-30T10:00"
    initialValidationError="That local time does not exist. Choose another time." />,
)
assert.ok(invalidHtml.includes('aria-invalid="true"'), "invalid input marks aria-invalid=true")
assert.ok(invalidHtml.includes('role="alert"'), "invalid input announces error via role=alert")
assertAllButtonsNonSubmit(invalidHtml, "invalid")

assert.equal(parseLocalDateTime("", morning).ok, false, "empty string rejected")
assert.equal(parseLocalDateTime("not-a-date", morning).ok, false, "malformed string rejected")
assert.equal(parseLocalDateTime(toLocalDateTimeInput(morning), morning).ok, false, "exact now rejected")
assert.equal(parseLocalDateTime(toLocalDateTimeInput(morning - 60_000), morning).ok, false, "past local time rejected")
assert.equal(parseLocalDateTime("2026-02-30T10:00", morning).ok, false, "impossible calendar date rejected")
assert.equal(parseLocalDateTime("999999-01-01T00:00", morning).ok, false, "out-of-range date rejected")

// America/New_York springs forward 2026-03-08 02:00 -> 03:00 (nonexistent local hour).
const beforeGap = local(2026, 3, 7, 23, 0)
const skipped = parseLocalDateTime("2026-03-08T02:30", beforeGap)
assert.equal(skipped.ok, false, "DST-skipped nonexistent local time rejected")

// America/New_York falls back 2026-11-01 02:00 EDT -> 01:00 EST (01:30 occurs twice).
// Policy: resolve to the first (earlier) occurrence (EDT -04:00 = UTC 05:30).
const beforeFallBack = Date.UTC(2026, 10, 1, 4, 0, 0) // 2026-11-01 00:00 EDT
const firstOccurrence = Date.UTC(2026, 10, 1, 5, 30, 0) // 2026-11-01 01:30 EDT
const betweenOccurrences = Date.UTC(2026, 10, 1, 5, 45, 0) // 2026-11-01 01:45 EDT
const repeated = parseLocalDateTime("2026-11-01T01:30", beforeFallBack)
assert.deepEqual(repeated, { ok: true, until: firstOccurrence },
  "DST fall-back repeated local time resolves to the earlier occurrence")
assert.equal(parseLocalDateTime("2026-11-01T01:30", betweenOccurrences).ok, false,
  "DST fall-back repeated local time is rejected once its earlier occurrence has passed")

// Valid summer (EDT) and winter (EST) local times in America/New_York.
const valid = parseLocalDateTime("2026-06-10T16:30", morning)
assert.deepEqual(valid, { ok: true, until: local(2026, 6, 10, 16, 30) }, "valid future local time accepted")
assert.equal(toLocalDateTimeInput(firstOccurrence), "2026-11-01T01:30", "local input formats EDT fall-back instant")
const winter = parseLocalDateTime("2026-12-15T09:15", morning)
assert.deepEqual(winter, { ok: true, until: Date.UTC(2026, 11, 15, 14, 15, 0) }, "EST winter offset is UTC-5")

// 8. Offline state disables save/return actions and announces offline status.
const offlineHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.openPicker} connected={false} />)
assert.ok(offlineHtml.includes("Offline. Reconnect to change reminders."), "offline open picker announces status")
assert.ok(offlineHtml.includes('disabled=""'), "offline open picker disables save actions")
assertAllButtonsNonSubmit(offlineHtml, "offline")

const offlineSavedHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.saved} connected={false} />)
assert.ok(offlineSavedHtml.includes("Offline. Reconnect to change reminders."), "offline saved card announces status")
assert.ok(offlineSavedHtml.includes('disabled=""'), "offline saved card disables Return now")
assertAllButtonsNonSubmit(offlineSavedHtml, "offlineSaved")

// 9. Early clearing sends nullable inbox.snooze trigger: null through the delivered save controller.
{
  const calls: { order: string; body: unknown }[] = []
  const controller = inboxSnoozeSave(
    "owner-1",
    [savedSnooze],
    true,
    noop,
    async (order, body) => {
      calls.push({ order, body })
      return { ok: true }
    },
    () => noop,
    () => morning,
  )
  controller.save(need, null)
  assert.deepEqual(calls, [{
    order: "inbox.snooze",
    body: { project: need.project, key: need.key, at: need.at, trigger: null },
  }], "early return clears reminder with trigger: null")
  controller.dispose()
}

// 10. Multi-timezone round-trip check across UTC and Asia/Tokyo in isolated processes.
const controlModulePath = resolve(import.meta.dir, "../../src/web/game/inbox-snooze-control.tsx")
for (const [tz, expectedInput] of [
  ["UTC", "2026-07-10T06:30"],
  ["Asia/Tokyo", "2026-07-10T15:30"],
] as const) {
  const probe = Bun.spawnSync([
    process.execPath,
    "-e",
    `
      import assert from "node:assert/strict"
      const mod = await import(${JSON.stringify(controlModulePath)})
      const now = Date.UTC(2026, 6, 10, 0, 0, 0)
      const target = Date.UTC(2026, 6, 10, 6, 30, 0)
      const formatted = mod.toLocalDateTimeInput(target)
      assert.equal(formatted, ${JSON.stringify(expectedInput)})
      const parsed = mod.parseLocalDateTime(formatted, now)
      assert.deepEqual(parsed, { ok: true, until: target })
      assert.ok(mod.formatReturnTime(target).length > 0)
    `,
  ], { env: { ...process.env, TZ: tz }, stdout: "pipe", stderr: "pipe" })
  assert.equal(probe.exitCode, 0, `timezone ${tz} check failed: ${probe.stderr.toString()}`)
}

// 11. Verify the public wrapper imports useInboxSnoozeSave from ./inbox-snooze-save.ts and handles focus/dismissal/revalidation.
const source = readFileSync(resolve(import.meta.dir, "../../src/web/game/inbox-snooze-control.tsx"), "utf8")
assert.ok(source.includes('from "./inbox-snooze-save.ts"'), "imports useInboxSnoozeSave from ./inbox-snooze-save.ts")
assert.ok(source.includes("useInboxSnoozeSave(person, records, connected)"), "calls useInboxSnoozeSave with expected args")
assert.ok(source.includes("getNow={() => Math.max(now, Date.now())}"), "revalidates against current wall time on activation")
assert.ok(source.includes("onClick={() => submit(null)}"), "Return now clears via null")
assert.ok(source.includes('e.key === "Escape"'), "handles Escape keyboard dismissal")
assert.ok(source.includes("restoreFocus"), "restores focus to Snooze trigger on dismissal")

console.log("Inbox snooze control: labels, future choices, privacy copy, local return time, time zones, validation, DST gap/repeat, null clearing, non-submit, pending, retry, offline and keyboard disclosure passed")
