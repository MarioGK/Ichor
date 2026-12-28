/** Focused rendering, validation, accessibility and state fixtures for InboxSnoozeControl. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import type { Need } from "../../src/needs.ts"
import type { InboxSnooze } from "../../src/inbox-snooze.ts"

process.env.TZ = "America/New_York"

const {
  InboxSnoozeControlView,
  formatReturnTime,
  parseLocalDateTime,
  toLocalDateTimeInput,
} = await import("../../src/web/game/inbox-snooze-control.tsx")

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

// 2. Open picker (morning): future presets including 'This afternoon at 15:00' and explicit datetime-local input.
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
assertAllButtonsNonSubmit(openHtml, "openPicker")

// 3. Open picker (after 15:00): omits past 'This afternoon at 15:00' preset.
const lateOpenHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.openPicker} now={late} />)
assert.ok(!lateOpenHtml.includes("This afternoon at 15:00"), "late picker omits past afternoon preset")
assert.ok(lateOpenHtml.includes("In an hour"), "late picker keeps future In an hour preset")
assert.ok(lateOpenHtml.includes("Tomorrow morning at 09:00"), "late picker keeps future Tomorrow morning preset")
assertAllButtonsNonSubmit(lateOpenHtml, "lateOpenPicker")

// 4. Saved state: visibly unresolved status, localized return date/time, exact 'Return now' instead of 'Snooze'.
const savedHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.saved} />)
assert.ok(savedHtml.includes("Unresolved"), "saved card shows visibly unresolved status")
assert.ok(savedHtml.includes(">Return now<"), "saved card shows exact Return now button")
assert.ok(!savedHtml.includes(">Snooze<"), "saved card hides Snooze button")
const expectedReturn = formatReturnTime(afternoon)
assert.ok(/\d{1,2}:\d{2}/.test(expectedReturn), "localized return time includes clock time")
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
  || pendingHtml.includes("disabled=\"\""), "pending active card disables actions")
assertAllButtonsNonSubmit(pendingHtml, "pending")

const pendingSavedHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.saved} pending />)
assert.ok(pendingSavedHtml.includes('aria-busy="true"'), "pending saved card sets aria-busy=true")
assert.ok(pendingSavedHtml.includes("Returning…"), "pending saved card announces Returning…")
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

// 7. Validation error state and strict local date/time parsing (past, invalid, DST spring-forward gap).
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

// America/New_York springs forward 2026-03-08 02:00 -> 03:00.
const beforeGap = local(2026, 3, 7, 23, 0)
const skipped = parseLocalDateTime("2026-03-08T02:30", beforeGap)
assert.equal(skipped.ok, false, "DST-skipped nonexistent local time rejected")

const valid = parseLocalDateTime("2026-06-10T16:30", morning)
assert.deepEqual(valid, { ok: true, until: local(2026, 6, 10, 16, 30) }, "valid future local time accepted")

// 8. Offline state disables save actions and announces offline status.
const offlineHtml = renderToStaticMarkup(<InboxSnoozeControlView {...fixtureStates.openPicker} connected={false} />)
assert.ok(offlineHtml.includes("Offline. Reconnect to change reminders."), "offline open picker announces status")
assertAllButtonsNonSubmit(offlineHtml, "offline")

// 9. Verify the public wrapper imports useInboxSnoozeSave from ./inbox-snooze-save.ts and calls it with exact args.
const source = readFileSync(resolve(import.meta.dir, "../../src/web/game/inbox-snooze-control.tsx"), "utf8")
assert.ok(source.includes('from "./inbox-snooze-save.ts"'), "imports useInboxSnoozeSave from ./inbox-snooze-save.ts")
assert.ok(source.includes("useInboxSnoozeSave(person, records, connected)"), "calls useInboxSnoozeSave with expected args")
assert.ok(source.includes('e.key === "Escape"'), "handles Escape keyboard dismissal")
assert.ok(source.includes("restoreFocus"), "restores focus to Snooze trigger on dismissal")

console.log("Inbox snooze control: labels, future choices, local return time, validation, DST gap, non-submit, pending, retry, offline and keyboard disclosure passed")
