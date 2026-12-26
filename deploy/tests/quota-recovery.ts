import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { MemberQuota, OwnerLine } from "../../src/quota-member.ts"
import { QuotaLeft, QuotaRecovery } from "../../src/web/game/quota.tsx"

const now = Date.UTC(2026, 11, 26, 12)
const last: MemberQuota = {
  at: now - 83 * 60_000,
  models: [
    { id: "codex", name: "Codex", now: { left: 0 }, week: { left: 63 } },
    { id: "claude", name: "Claude", week: { left: 42 } },
  ],
}
const refused: OwnerLine = { reads: false, spent: [], last }
const spent = [{ name: "Codex", until: now + 60_000 }]
const wrong = "Wrong password."

function render(line: OwnerLine, open = false, error = "", time = now) {
  return renderToStaticMarkup(createElement(QuotaRecovery, {
    line, now: time, open, busy: false, wrong: error, send() {}, toggle() {},
  }))
}

function retained(html: string) {
  const text = html.replace(/<[^>]+>/g, " ")
  for (const part of ["Stale readings", "1 hr 23 min ago", "Codex", "Short term 0% left", "Week 63% left", "Claude", "Week 42% left", "Sign Ichor in"]) {
    assert.ok(text.includes(part), `Missing ${part} in ${text}`)
  }
}

const closed = render(refused)
retained(closed)
assert.doesNotMatch(closed, /<form|members do not see/)
const expanded = render(refused, true)
retained(expanded)
assert.match(expanded, /name="user"/)
assert.match(expanded, /type="password"/)
assert.match(expanded, /type="submit"/)

const failed = render({ ...refused, spent }, true, wrong)
retained(failed)
assert.match(failed, /has reached its limit/)
assert.match(failed, /role="alert">Wrong password\./)
assert.match(failed, /type="password"/)
const out = render({ ...refused, out: { name: "Claude", at: now, more: now + 60_000 } })
retained(out)
assert.match(out, /Nothing is left of Claude/)

assert.match(render(refused, false, "", now + 60_000), /1 hr 24 min ago/)
assert.match(render({ ...refused, last: { ...last, at: now - 403 * 86_400_000 - 7_200_000 } }), /403 days 2 hr ago/)
for (const at of [undefined, NaN, now + 60_000]) {
  const unknown = render({ ...refused, last: { ...last, at } })
  assert.match(unknown, /age unknown/)
  assert.match(unknown, /63% left/)
}
for (const last of [undefined, { models: [] }]) {
  const empty = render({ ...refused, last }, true)
  assert.match(empty, /No previous readings/)
  assert.match(empty, /Sign Ichor in/)
  assert.doesNotMatch(empty, /Stale|% left|ago/)
}

// A live update can arrive with the form still open and an earlier error in state.
assert.equal(render({ ...refused, reads: true }, true, wrong), "")
const recovered = render({ reads: true, spent }, true, wrong)
assert.match(recovered, /has reached its limit/)
assert.doesNotMatch(recovered, /Stale|% left|Sign Ichor in|Wrong password|<form/)
const member = renderToStaticMarkup(createElement(QuotaLeft, { quota: last, now }))
assert.match(member, /Codex/)
assert.doesNotMatch(member, /iframe|Sign Ichor in|<form|Wrong password/)
console.log("Quota keeps dated readings beside sign-in, limits and errors, and clears recovery when reads resume.")
