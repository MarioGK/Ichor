import assert from "node:assert/strict"
import { createElement, type KeyboardEvent } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { AnswerSuggestionControl, suggestedDraft, useSuggestionKey } from "../../src/web/game/answer-suggestion.tsx"

const suggestion = { text: "Keep dates.", why: "Dates help readers." }
const draft = "  Keep headings. \n "
assert.equal(suggestedDraft("", suggestion), suggestion.text)
assert.equal(suggestedDraft(draft, suggestion), draft + "\nKeep dates.")
assert.equal(suggestedDraft(draft, suggestion, true), draft + " Keep dates.")
for (const single of [true, false]) {
  const inserted = suggestedDraft(draft, suggestion, single)
  assert.equal(suggestedDraft(inserted + " More.", suggestion, single), inserted + " More.")
  const max = "x".repeat(20_000 - 1 - suggestion.text.length)
  assert.equal(suggestedDraft(max, suggestion, single).length, 20_000)
  assert.equal(suggestedDraft(max + "x", suggestion, single), max + "x")
}

function chord(options: Partial<KeyboardEvent>, expected: boolean, disabled = false) {
  let used = 0, cancelled = 0
  const e = {
    key: ">", code: "Period", ctrlKey: true, shiftKey: true, metaKey: false,
    nativeEvent: {}, getModifierState: () => false, preventDefault() { cancelled++ },
    ...options,
  } as KeyboardEvent
  assert.equal(useSuggestionKey(e, () => used++, disabled), expected)
  assert.equal(used, Number(expected))
  assert.equal(cancelled, Number(expected))
}

chord({}, true)
chord({ key: ".", ctrlKey: false, metaKey: true }, true)
chord({}, false, true)
for (const keys of [
  { ctrlKey: false }, { metaKey: true }, { shiftKey: false }, { altKey: true },
  { repeat: true }, { defaultPrevented: true }, { keyCode: 229 },
  { key: " ", code: "Space" }, { key: "Enter", code: "Enter" }, { key: ".", code: "NumpadDecimal" },
  { nativeEvent: { isComposing: true } as globalThis.KeyboardEvent },
  { getModifierState: (key: string) => key === "AltGraph" },
]) chord(keys, false)

for (const disabled of [false, true]) {
  const render = (why?: string) => renderToStaticMarkup(createElement(AnswerSuggestionControl, {
    suggestion: { text: "Keep <headings>.", why }, disabled, onUse: () => assert.fail("render must not insert"),
  }))
  const html = render(suggestion.why)
  assert.ok(html.includes("Keep &lt;headings&gt;.") && html.includes(suggestion.why))
  assert.ok(!render().includes(suggestion.why))
  assert.match(html, /<button\b[^>]*type="button"/)
  assert.equal(/<button\b[^>]*disabled/.test(html), disabled)
  assert.match(html, /aria-keyshortcuts="Control\+Shift\+Period Meta\+Shift\+Period"/)
  assert.match(html, />Use suggestion</)
  assert.match(html, /Ctrl.*Shift.*Period/)
}
console.log("Suggestion shortcut, draft boundaries, disabled controls and accessible labels passed.")
