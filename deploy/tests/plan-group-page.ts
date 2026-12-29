/**
 * Grouped private planning in the real browser: Plan first and Grand God at 360,
 * 390 and 1440 px in Chromium and WebKit. Uses only stable production entry points
 * and controls; the original revision is captured separately with --capture=before.
 *
 * ICHOR_PLAN_GROUP_SHOTS="$(mktemp -d)" bun deploy/tests/plan-group-page.ts --require-browser --engines chromium,webkit
 */
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { PlanDraft, PlanReply } from "../../src/plan-draft.ts"
import { project } from "../made-up.ts"
import { findChromium, startIchor, type IchorApp, type SeedDoc } from "../page.ts"
import {
  ChromiumBrowser, WebKitBrowser, findWebKit, type PageHandle,
} from "../phone.ts"
import { withPhoneLifecycle, type PhoneLifecycle } from "../phone-lifecycle.ts"

const args = process.argv.slice(2)
const engineArg = args.indexOf("--engines")
const requestedEngines = engineArg < 0
  ? ["chromium", "webkit"]
  : (args[engineArg + 1] ?? "").split(",").filter(Boolean)
assert.ok(requestedEngines.length && requestedEngines.every(name => name === "chromium" || name === "webkit"),
  "Use --engines chromium,webkit")
const required = args.includes("--require-browser")
const captureBefore = args.includes("--capture=before") || process.env.ICHOR_PLAN_GROUP_CAPTURE === "before"
const outRoot = process.env.ICHOR_PLAN_GROUP_SHOTS ?? join(process.env.HOME!, "ichor/shots/plan-group")
mkdirSync(outRoot, { recursive: true })
mkdirSync(join(outRoot, "evidence"), { recursive: true })

const json = JSON.stringify
const wait = (page: PageHandle, expression: string, label: string, ms = 15_000) => page.waitFor(expression, label, ms)
const node = (selector: string) => `document.querySelector(${json(selector)})`
const byText = (selector: string, text: string, exact = false) =>
  `[...document.querySelectorAll(${json(selector)})].find(el => el.getClientRects().length && !el.disabled && ${exact
    ? `el.textContent.trim() === ${json(text)}`
    : `el.textContent.includes(${json(text)})`})`

const owner = { id: "owner", role: "owner" as const, email: "owner@example.com", name: "Owner", at: 1 }
const member = { id: "member", role: "guest" as const, email: "member@example.com", name: "Member", at: 2 }
const projects = [
  { ...project, id: "lantern", name: "Lantern", members: [member.id] },
  { ...project, id: "garden", name: "Garden", members: [member.id], push: "alone" as const },
]

const question1 = "Which shelf layout should readers see first when they open the reading list on a phone or a desktop?"
const question2 = "Which book details should each row include for readers comparing editions before they choose their next book?"
const question3 = "What short heading should open the shelf so readers immediately recognize where their books are kept?"
const question4 = "Which short note should appear on unfinished books so readers know exactly how to continue reading later?"
const followQuestion = "Where should the author appear now that you included it?"
const questions = [
  {
    question: question1,
    choices: [
      { label: "List", detail: "Show one compact row per book so more titles fit on a phone without sideways scrolling.", recommended: true },
      { label: "Cards", detail: "Show cover art and a longer description that still wraps cleanly on narrow screens and wider desktop windows." },
    ],
  },
  {
    question: question2,
    multi: true,
    choices: [
      { label: "Title", detail: "Name every book at the start of its row so it is easy to recognize.", recommended: true },
      { label: "Author", detail: "Show the writer beside the title for readers browsing by author." },
      { label: "Year", detail: "Show the publication year for readers comparing different editions." },
    ],
  },
  {
    question: question3,
    suggestion: { text: "Reading now", why: "It is short, ordinary language and names the current shelf." },
  },
  {
    question: question4,
    suggestion: { text: "Pick up where you left off.", why: "It explains how to continue an unfinished book." },
  },
]
const followUp = {
  question: followQuestion,
  tradeoff: "Keeping the author near the title helps scanning; grouping it with the year keeps the row quieter.",
  choices: [
    { label: "Under the title", detail: "Keep the author close to the book name so each row scans quickly.", recommended: true },
    { label: "Beside the year", detail: "Group the author with the publication year at the end of the row." },
  ],
}

type Row = { number: number; question: string; selected: string[]; text: string }

const groupReply: PlanReply = {
  phase: "ideas",
  text: "Four independent choices shape the shelf. Each has its own answer so nothing is bundled or guessed.",
  questions,
}
const reviewReply: PlanReply = {
  phase: "review",
  text: "The reading shelf is ready with the author placed Under the title.",
  proof: "Open the shelf on a phone, verify the four grouped decisions and the follow-up answer, and check that only one copy of each decision was accepted.",
  briefs: [{
    project: "lantern",
    title: "Build the reading shelf",
    goal: "Show the shelf with List or Cards, chosen book details, the heading, the unfinished note and the author placed Under the title.",
    proof: "Reload, answer the grouped choices once and compare every row with its question.",
    after: [],
  }],
}

const planId = (n: number) => n.toString(16).padStart(24, "0")
const IDS = {
  member: planId(1),
  singleton: planId(2),
  legacy: planId(3),
  protected: planId(4),
  stale: planId(5),
  beforeLocal: planId(6),
  beforeGrand: planId(7),
  isolatedStart: planId(8),
}

function draft(id: string, by: string, projectIds: string[], text: string, reply: PlanReply, updated = Date.now()): PlanDraft {
  return { id, by, version: 3, updated, projects: projectIds, turns: [{ text, reply }] }
}

function privateDoc(value: PlanDraft, ownerContext = value.by === owner.id): SeedDoc {
  return {
    kind: "private_kv",
    doc: { id: "planning__k_" + value.id, ns: "planning", k: value.id, v: { ...value, ownerContext } },
  }
}

function fixtureDocs(): SeedDoc[] {
  const now = Date.now()
  const memberReply: PlanReply = {
    phase: "ideas", text: "Member shelf choices.",
    questions: [{ question: "Which icon should the member shelf show?", choices: [
      { label: "Moon", detail: "Quiet night." }, { label: "Sun", detail: "Bright morning." },
    ] }],
  }
  const singletonReply: PlanReply = {
    phase: "ideas", text: "One question in an array.",
    questions: [{ question: "Which icon marks the shelf?", choices: [
      { label: "Book", detail: "Marks a book.", recommended: true },
      { label: "Leaf", detail: "Marks a quiet shelf." },
    ] }],
  }
  const legacyReply: PlanReply = {
    phase: "ideas", text: "One legacy decision.",
    question: "Which bookmark spreads the shelf?",
    choices: [
      { label: "Ribbon", detail: "Classic marker.", recommended: true },
      { label: "Card", detail: "Paper slip." },
    ],
  }
  const protectedReply: PlanReply = {
    phase: "ideas", text: "Protected choices stay protected.",
    questions: [
      { question: "Approve spending on a paid subscription for the shelf?", choices: [
        { label: "Approve", detail: "Start paying each month." },
        { label: "Wait", detail: "Keep the free shelf." },
      ] },
      { question: "Which heading should the safe shelf use?", suggestion: { text: "Reading now", why: "Short and clear." } },
      { question: "Delete older saved shelf drafts?", suggestion: { text: "Delete them now" } },
    ],
  }
  return [
    ...projects.map(projectDoc => ({ kind: "project", doc: { ...projectDoc } } as SeedDoc)),
    { kind: "user", doc: { ...owner } } as SeedDoc,
    { kind: "user", doc: { ...member } } as SeedDoc,
    privateDoc(draft(IDS.member, member.id, ["lantern"], "Member private shelf", memberReply, now - 8000), false),
    privateDoc(draft(IDS.singleton, owner.id, ["lantern"], "Singleton array shelf", singletonReply, now - 7000)),
    privateDoc(draft(IDS.legacy, owner.id, ["lantern"], "Legacy single shelf", legacyReply, now - 6000)),
    privateDoc(draft(IDS.protected, owner.id, ["lantern"], "Protected shelf decisions", protectedReply, now - 5000)),
    privateDoc(draft(IDS.stale, owner.id, ["lantern"], "Stale tab shelf", groupReply, now - 4000)),
    privateDoc(draft(IDS.beforeLocal, owner.id, ["lantern"], "Before grouped shelf", groupReply, now - 3000)),
    privateDoc(draft(IDS.beforeGrand, owner.id, ["lantern", "garden"], "Before grand grouped shelf", groupReply, now - 2000)),
  ]
}

const sessions = [
  { token: "owner", user: owner.id, email: owner.email },
  { token: "member", user: member.id, email: member.email },
]

async function settle(page: PageHandle) {
  await page.eval(`window.__pgSettle=false; requestAnimationFrame(() => requestAnimationFrame(() => { window.__pgSettle=true }))`)
  await page.waitFor("window.__pgSettle === true", "paint settle", 4000)
  await Bun.sleep(60)
}

async function eventually<T>(label: string, read: () => T | undefined | null | false, timeout = 15_000): Promise<T> {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const value = read()
    if (value) return value as T
    await Bun.sleep(45)
  }
  throw Error("Timed out waiting for " + label)
}

async function saveShot(page: PageHandle, file: string) {
  await settle(page)
  const shot = page.screenshot ?? page.picture
  assert.ok(shot, "Engine has no picture capture")
  const bytes = await shot.call(page)
  mkdirSync(join(file, ".."), { recursive: true })
  writeFileSync(file, bytes)
}

function evidenceFile(engine: string, width: number, surface: string, mode: string) {
  const path = join(outRoot, "evidence", `${mode}-${engine}-${width}-${surface}.json`)
  return path
}

function writeEvidence(engine: string, width: number, surface: string, mode: string, data: Record<string, unknown>) {
  mkdirSync(join(outRoot, "evidence"), { recursive: true })
  writeFileSync(evidenceFile(engine, width, surface, mode), JSON.stringify({
    ...data,
    simulation: {
      physicalDevice: false,
      touch: "real browser touch events on phone viewports",
      keyboard: "simulated visualViewport/keyboard resize events",
      shortcut: "simulated KeyboardEvent on focused answer field",
      dictation: "simulated composition/input fixture, not a microphone",
    },
  }, null, 2))
}

let nav = 0
async function openFresh(page: PageHandle, appUrl: string, hash: string) {
  const url = `${appUrl}/?pg=${++nav}${hash}`
  await page.navigate(url)
  await page.waitFor(`window.__phoneURL === ${json(url)} && document.readyState !== "loading"`, hash, 20_000)
  await settle(page)
}

const fieldsetExpr = (number: number) =>
  `[...document.querySelectorAll('.brainstorm fieldset[data-plan-question]')].find(f => f.getAttribute('data-plan-question') === ${json(String(number))})`
const fieldsetCount = `document.querySelectorAll('.brainstorm fieldset[data-plan-question]').length`
const textareaExpr = (number: number) => `(() => { const f = ${fieldsetExpr(number)}; return f && f.querySelector('textarea') })()`
const optionExpr = (number: number, label: string) =>
  `(() => { const f = ${fieldsetExpr(number)}; return f && [...f.querySelectorAll('[data-option-btn]')].find(b =>
    b.getAttribute('data-option-btn') === ${json(label)} ||
    (b.querySelector('.gk-btn-label')?.textContent || '').replace(/^Recommended/, '').trim() === ${json(label)}) })()`
const suggestionButtonExpr = (number: number, text: string) =>
  `(() => { const f = ${fieldsetExpr(number)}; return f && [...f.querySelectorAll('button')].find(b =>
    b.getClientRects().length && !b.disabled && (b.textContent || '').includes(${json(text)})) })()`
const replyButtonExpr = `(() => {
  const direct = document.querySelector('.brainstorm [data-plan-submit], .brainstorm [data-plan-reply], .brainstorm .brain-send')
  if (direct && direct.getClientRects().length) return direct
  return [...document.querySelectorAll('.brainstorm button')].find(b => b.getClientRects().length &&
    /^(Reply|Submit( \\d+)?( answers?)?|Send( all)?( \\d+)?( answers?| selected)?)$/i.test((b.textContent || '').trim()))
})()`

async function tapExpr(page: PageHandle, expression: string, label: string) {
  await wait(page, `(() => { const e = ${expression}; return !!(e && e.getClientRects().length && !e.disabled) })()`, label)
  let last: { x: number; y: number; mobile: boolean; clear: boolean } | undefined
  for (let attempt = 0; attempt < 4; attempt++) {
    await page.eval(`(() => { const e = ${expression}; if (e) e.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }) })()`)
    await settle(page)
    last = await page.eval(`(() => {
      const e = ${expression}; if (!e) return { x: 0, y: 0, mobile: innerWidth < 600, clear: false }
      const r = e.getBoundingClientRect()
      const x = Math.max(1, Math.min(innerWidth - 1, r.left + r.width / 2))
      const y = Math.max(1, Math.min(innerHeight - 1, r.top + r.height / 2))
      const hit = document.elementFromPoint(x, y)
      return { x, y, mobile: innerWidth < 600, clear: !!hit && (e.contains(hit) || hit.contains(e)) }
    })()`)
    if (last.clear) break
  }
  const point = last
  if (!point || !point.clear) throw Error(`${label}: covered or unreachable control ${json(point)}`)
  if (point.mobile) {
    assert.ok(page.touchTap, "Touch tap is available")
    await page.touchTap!(point.x, point.y)
  } else {
    await page.eval(`(() => { const e = ${expression}; e.focus({ preventScroll: true }); e.click() })()`)
  }
  await settle(page)
}

async function doubleTapExpr(page: PageHandle, expression: string, label: string) {
  await wait(page, `(() => { const e = ${expression}; return !!(e && e.getClientRects().length && !e.disabled) })()`, label)
  await page.eval(`(() => { const e = ${expression}; e.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }) })()`)
  await settle(page)
  const point = await page.eval<{ x: number; y: number; mobile: boolean; clear: boolean }>(`(() => {
    const e = ${expression}, r = e.getBoundingClientRect()
    const x = Math.max(1, Math.min(innerWidth - 1, r.left + r.width / 2))
    const y = Math.max(1, Math.min(innerHeight - 1, r.top + r.height / 2))
    const hit = document.elementFromPoint(x, y)
    return { x, y, mobile: innerWidth < 600, clear: !!hit && (e.contains(hit) || hit.contains(e)) }
  })()`)
  assert.ok(point.clear, `${label}: covered double tap target`)
  if (point.mobile) {
    assert.ok(page.touchTap, "Touch tap is available")
    await page.touchTap!(point.x, point.y)
    await Bun.sleep(25)
    await page.touchTap!(point.x, point.y)
  } else {
    await page.eval(`(() => { const e = ${expression}; e.click(); e.click() })()`)
  }
}

async function fillTextarea(page: PageHandle, expression: string, text: string) {
  await page.eval(`(() => {
    const e = ${expression}; if (!e) throw Error("Missing textarea")
    e.focus({ preventScroll: true })
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set
    setter.call(e, ${json(text)})
    e.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ${json(text)} }))
    e.setSelectionRange(${json(text)}.length, ${json(text)}.length)
  })()`)
  await wait(page, `(() => { const e = ${expression}; return e && e.value === ${json(text)} })()`, "entered text")
}

async function dictationInsert(page: PageHandle, expression: string, text: string) {
  await page.eval(`(() => {
    const e = ${expression}; if (!e) throw Error("Missing dictation target")
    e.focus({ preventScroll: true })
    const start = e.selectionStart ?? e.value.length, end = e.selectionEnd ?? start
    const next = e.value.slice(0, start) + ${json(text)} + e.value.slice(end)
    e.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set
    setter.call(e, next)
    e.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: ${json(text)} }))
    e.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: ${json(text)} }))
    e.setSelectionRange(start + ${json(text)}.length, start + ${json(text)}.length)
  })()`)
  await wait(page, `(() => { const e = ${expression}; return e && e.value.includes(${json(text)}) })()`, "simulated dictation text")
}

async function pressSuggestionShortcut(page: PageHandle, expression: string) {
  const prevented = await page.eval<boolean>(`(() => {
    const e = ${expression}; if (!e) throw Error("Missing shortcut target")
    e.focus({ preventScroll: true })
    const event = new KeyboardEvent("keydown", {
      key: ">", code: "Period", bubbles: true, cancelable: true,
      ctrlKey: true, metaKey: false, shiftKey: true,
    })
    e.dispatchEvent(event)
    return event.defaultPrevented
  })()`)
  assert.equal(prevented, true, "Suggestion shortcut must handle the focused answer field")
}

async function selectedLabels(page: PageHandle, number: number) {
  return page.eval<string[]>(`(() => {
    const f = ${fieldsetExpr(number)}; if (!f) return []
    return [...f.querySelectorAll('[data-option-btn]')].filter(b =>
      b.getAttribute('aria-pressed') === 'true' || b.hasAttribute('data-selected')
    ).map(b => b.getAttribute('data-option-btn') || '')
  })()`)
}

async function waitSelected(page: PageHandle, number: number, expected: string[], label: string) {
  const end = Date.now() + 5000
  let actual: string[] = []
  while (Date.now() < end) {
    actual = await selectedLabels(page, number)
    if (json(actual) === json(expected)) return
    await Bun.sleep(35)
  }
  assert.deepEqual(actual, expected, label)
}

async function fieldsetSummary(page: PageHandle) {
  return page.eval<Array<{
    tag: string
    number: string
    text: string
    textareaCount: number
    textareaLabel: string
    options: string[]
    selected: string[]
    suggestion: boolean
    recommended: boolean
  }>>(`(() => {
    const accessible = t => {
      const names = []
      if (t.labels) for (const label of t.labels) names.push((label.innerText || label.textContent || "").trim())
      const aria = t.getAttribute("aria-label")
      if (aria) names.push(aria.trim())
      const by = t.getAttribute("aria-labelledby")
      if (by) for (const id of by.split(/\\s+/)) {
        const el = document.getElementById(id)
        if (el) names.push((el.innerText || el.textContent || "").trim())
      }
      return [...new Set(names.filter(Boolean))].join(" | ")
    }
    return [...document.querySelectorAll('.brainstorm fieldset[data-plan-question]')].map(f => {
      const t = f.querySelector('textarea')
      return {
        tag: f.tagName.toLowerCase(),
        number: f.getAttribute('data-plan-question') || '',
        text: (f.innerText || '').replace(/\\s+/g, ' ').trim(),
        textareaCount: f.querySelectorAll('textarea').length,
        textareaLabel: t ? accessible(t) : '',
        options: [...f.querySelectorAll('[data-option-btn]')].map(b => b.getAttribute('data-option-btn') || ''),
        selected: [...f.querySelectorAll('[data-option-btn]')].filter(b =>
          b.getAttribute('aria-pressed') === 'true' || b.hasAttribute('data-selected')
        ).map(b => b.getAttribute('data-option-btn') || ''),
        suggestion: !!f.querySelector('.gask-suggestion'),
        recommended: /Recommended|Suggested/i.test(f.innerText || ''),
      }
    })
  })()`)
}

async function verifyFourFields(page: PageHandle) {
  await wait(page, `${fieldsetCount} === 4`, "four grouped question fieldsets")
  const summary = await fieldsetSummary(page)
  assert.equal(summary.length, 4)
  const labels = new Set<string>()
  summary.forEach((field, index) => {
    const expected = questions[index]!
    assert.equal(field.tag, "fieldset", `question ${index + 1} uses a fieldset`)
    assert.equal(field.number, String(index + 1), `question ${index + 1} is numbered from 1 in order`)
    assert.ok(field.text.includes(expected.question), `question ${index + 1} text is missing: ${field.text.slice(0, 120)}`)
    assert.equal(field.textareaCount, 1, `question ${index + 1} has its own single labelled textarea`)
    assert.ok(field.textareaLabel, `question ${index + 1} textarea has an accessible label`)
    assert.ok(!labels.has(field.textareaLabel), `question ${index + 1} textarea label is distinct`)
    labels.add(field.textareaLabel)
    if (expected.choices) {
      assert.deepEqual(field.options, expected.choices.map(choice => choice.label), `question ${index + 1} own choices`)
      assert.equal(field.suggestion, false, `question ${index + 1} choices have no written suggestion`)
      assert.equal(field.recommended, true, `question ${index + 1} shows its own recommendation`)
    } else {
      assert.deepEqual(field.options, [], `question ${index + 1} written answer has no choice buttons`)
      assert.equal(field.suggestion, true, `question ${index + 1} has its own suggestion`)
      assert.ok(field.text.includes(expected.suggestion!.text), `question ${index + 1} suggestion text is visible`)
      assert.ok(field.text.includes(expected.suggestion!.why!), `question ${index + 1} suggestion reason is visible`)
    }
  })
  return summary
}

async function assertLayout(page: PageHandle, label: string) {
  await settle(page)
  const issues = await page.eval<string[]>(`(() => {
    const issues = []
    if (document.documentElement.scrollWidth > innerWidth + 1)
      issues.push("document overflow " + document.documentElement.scrollWidth + " > " + innerWidth)
    const elements = [...document.querySelectorAll(
      '.brainstorm fieldset[data-plan-question], .brainstorm fieldset[data-plan-question] textarea, ' +
      '.brainstorm fieldset[data-plan-question] button, .brainstorm .gask-suggestion, ' +
      '.brainstorm .gask-suggestion button, .brainstorm .brain-send, .brainstorm .brain-start button, ' +
      '.brainstorm .brain-tools button'
    )]
    for (const el of elements) {
      if (!el.getClientRects().length) continue
      const r = el.getBoundingClientRect()
      const tag = el.tagName.toLowerCase()
      if (r.left < -1 || r.right > innerWidth + 1)
        issues.push(tag + "." + el.className + " horizontal bounds " + Math.round(r.left) + ".." + Math.round(r.right))
      if (el.scrollWidth > el.clientWidth + 1)
        issues.push(tag + "." + el.className + " inner overflow " + el.scrollWidth + " > " + el.clientWidth)
      if ((tag === "button" || tag === "textarea") && r.height < 43.9)
        issues.push(tag + "." + el.className + " tap height " + r.height.toFixed(1))
      if (tag === "textarea" && innerWidth < 600 && parseFloat(getComputedStyle(el).fontSize) < 16)
        issues.push(tag + "." + el.className + " font " + getComputedStyle(el).fontSize)
    }
    return issues
  })()`)
  assert.deepEqual(issues, [], `${label}: layout issues`)
}

async function assertHitTargets(page: PageHandle, label: string) {
  await settle(page)
  const problems = await page.eval<string[]>(`(() => {
    const problems = []
    const elements = [...document.querySelectorAll(
      '.brainstorm fieldset[data-plan-question] button, .brainstorm fieldset[data-plan-question] textarea, ' +
      '.brainstorm .brain-send, .brainstorm .brain-start button'
    )].filter(el => el.getClientRects().length && !el.disabled)
    for (const el of elements) {
      el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" })
      const r = el.getBoundingClientRect()
      if (r.top < -1 || r.bottom > innerHeight + 1) {
        problems.push(el.tagName + " vertical bounds " + Math.round(r.top) + ".." + Math.round(r.bottom))
        continue
      }
      const x = Math.max(1, Math.min(innerWidth - 1, r.left + r.width / 2))
      const y = Math.max(1, Math.min(innerHeight - 1, r.top + r.height / 2))
      const hit = document.elementFromPoint(x, y)
      if (!hit || !(el.contains(hit) || hit.contains(el)))
        problems.push(el.tagName + "." + el.className + " covered by " + (hit?.className || hit?.tagName || "nothing"))
      if (r.height < 43.9) problems.push(el.tagName + "." + el.className + " touch height " + r.height.toFixed(1))
    }
    return problems
  })()`)
  assert.deepEqual(problems, [], `${label}: hit target issues`)
}

async function assertScrolls(page: PageHandle, label: string) {
  await page.eval(`(() => {
    const stream = document.querySelector('.brain-stream')
    stream.scrollTop = 0
    const last = [...document.querySelectorAll('.brainstorm fieldset[data-plan-question]')].at(-1)
    if (last) last.scrollIntoView({ block: "end", inline: "nearest", behavior: "instant" })
  })()`)
  await settle(page)
  const metrics = await page.eval<{ scrollHeight: number; clientHeight: number; scrollTop: number; lastVisible: boolean }>(`(() => {
    const stream = document.querySelector('.brain-stream')
    const last = [...document.querySelectorAll('.brainstorm fieldset[data-plan-question]')].at(-1)
    const box = stream.getBoundingClientRect()
    const lr = last?.getBoundingClientRect()
    return {
      scrollHeight: stream.scrollHeight,
      clientHeight: stream.clientHeight,
      scrollTop: stream.scrollTop,
      lastVisible: !!lr && lr.bottom <= box.bottom + 2 && lr.top >= box.top - 2 && lr.height > 0,
    }
  })()`)
  assert.ok(metrics.scrollHeight > metrics.clientHeight + 4, `${label}: long grouped content should scroll: ${json(metrics)}`)
  assert.ok(metrics.scrollTop > 0, `${label}: scrolled to later grouped questions: ${json(metrics)}`)
  assert.equal(metrics.lastVisible, true, `${label}: last fieldset reachable in stream: ${json(metrics)}`)
}

async function assertKeyboardResize(page: PageHandle, width: number, height: number, label: string) {
  if (width >= 700) return
  assert.ok(page.setFakeVisualViewport, "Visual viewport simulation is available")
  const target = textareaExpr(4)
  await page.eval(`(() => {
    const e = ${target}; e.focus({ preventScroll: true }); e.setSelectionRange(8, 15); e.scrollIntoView({ block: "start", inline: "nearest", behavior: "instant" })
  })()`)
  await settle(page)
  const before = await page.eval<{ value: string; start: number; end: number }>(`(() => {
    const e = ${target}; return { value: e.value, start: e.selectionStart, end: e.selectionEnd }
  })()`)
  for (const fake of [Math.round(height * 0.48), Math.round(height * 0.4)]) {
    await page.setFakeVisualViewport!(fake)
    await settle(page)
    const state = await page.eval<{
      focused: boolean
      value: string
      start: number
      end: number
      backdrop: number
      top: number
      bottom: number
      overflow: number
    }>(`(() => {
      const e = ${target}, r = e.getBoundingClientRect()
      const sheet = document.querySelector('.gk-sheet-backdrop')?.getBoundingClientRect()
      return {
        focused: document.activeElement === e,
        value: e.value,
        start: e.selectionStart,
        end: e.selectionEnd,
        backdrop: sheet ? sheet.height : 0,
        top: r.top,
        bottom: r.bottom,
        overflow: document.documentElement.scrollWidth - innerWidth,
      }
    })()`)
    assert.equal(state.focused, true, `${label}: focus stays in the fourth answer at keyboard ${fake}`)
    assert.equal(state.value, before.value, `${label}: attached text stays at keyboard ${fake}`)
    assert.deepEqual([state.start, state.end], [before.start, before.end], `${label}: selection stays at keyboard ${fake}`)
    assert.ok(Math.abs(state.backdrop - fake) <= 3, `${label}: sheet follows simulated keyboard ${fake}: ${state.backdrop}`)
    assert.ok(state.top >= -1 && state.bottom <= fake + 2, `${label}: focused textarea visible above keyboard ${fake}: ${json(state)}`)
    assert.ok(state.overflow <= 1, `${label}: no sideways overflow at keyboard ${fake}`)
  }
  await page.setFakeVisualViewport!(null)
  await settle(page)
}

async function enableSpeech(page: PageHandle) {
  await page.eval(`(() => {
    const Socket = window.WebSocket
    window.dispatchEvent(new Event("offline"))
    window.WebSocket = class extends Socket {
      constructor(...args) {
        super(...args)
        this.addEventListener("message", event => {
          let frame = null
          try { frame = JSON.parse(event.data) } catch { return }
          if (frame && "hello" in frame) {
            Object.defineProperty(event, "data", { configurable: true, value: JSON.stringify({ ...frame, speech: true }) })
          }
        }, { once: true })
      }
    }
    try { window.dispatchEvent(new Event("online")) } finally { window.WebSocket = Socket }
  })()`)
  await wait(page, `!!document.querySelector('.brainstorm [aria-label="Dictate"]')`,
    "speech fixture advertised and planner Dictate visible")
}

async function dropNextReplyAck(page: PageHandle) {
  await page.eval(`(() => {
    const Base = window.WebSocket
    const state = window.__planGroupProbe = { sent: [], drop: [], dropped: [], dropNext: false, active: null, hellos: 0 }
    class Probe extends Base {
      constructor(...args) {
        super(...args)
        state.active = this
        let handler = null
        Object.defineProperty(this, "onmessage", {
          configurable: true,
          get() { return handler },
          set(fn) { handler = fn },
        })
        super.addEventListener("message", event => {
          let frame = null
          try { frame = JSON.parse(event.data) } catch { return }
          if (frame && "hello" in frame) state.hellos++
          if (frame && frame.brainstorm && state.drop.includes(frame.brainstorm.ticket)) {
            state.dropped.push(frame.brainstorm.ticket)
            try { this.close() } catch {}
            return
          }
          if (handler) handler.call(this, event)
        })
      }
      send(raw) {
        try {
          const frame = JSON.parse(raw)
          if (frame && frame.order === "brainstorm" && frame.action === "send") {
            state.sent.push({ ticket: frame.ticket, text: frame.text, media: frame.media ? frame.media.length : 0 })
            if (state.dropNext) { state.drop.push(frame.ticket); state.dropNext = false }
          }
        } catch {}
        return super.send(raw)
      }
    }
    window.WebSocket = Probe
    window.dispatchEvent(new Event("offline"))
    window.dispatchEvent(new Event("online"))
  })()`)
  await wait(page, `window.__planGroupProbe.hellos >= 1 && window.__planGroupProbe.active?.readyState === 1`,
    "ack probe reconnected")
  await settle(page)
}

async function domSnapshot(page: PageHandle, label: string) {
  return page.eval(`(() => {
    const fieldsets = [...document.querySelectorAll('.brainstorm fieldset[data-plan-question]')].map(f => {
      const t = f.querySelector('textarea')
      return {
        number: f.getAttribute('data-plan-question') || '',
        text: (f.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 260),
        textareaValue: t ? t.value : null,
        selected: [...f.querySelectorAll('[data-option-btn]')].filter(b =>
          b.getAttribute('aria-pressed') === 'true' || b.hasAttribute('data-selected')
        ).map(b => b.getAttribute('data-option-btn') || ''),
        options: [...f.querySelectorAll('[data-option-btn]')].map(b => b.getAttribute('data-option-btn') || ''),
      }
    })
    const alert = document.querySelector('.brainstorm [role=alert]')?.innerText?.trim() || ''
    const notices = [...document.querySelectorAll('.brainstorm .brain-notice, .brainstorm [role=status]')]
      .map(el => (el.innerText || '').replace(/\\s+/g, ' ').trim()).filter(Boolean)
    return {
      label: ${json(label)},
      fieldsetCount: fieldsets.length,
      fieldsets,
      alert: alert.slice(0, 220),
      notices: notices.slice(0, 6),
      start: !!document.querySelector('.brain-start button'),
      chats: document.querySelectorAll('.brainstorm .brain-message').length,
      urlPath: location.pathname,
    }
  })()`)
}

function parseRows(text: string): Row[] | undefined {
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed)) return
    return parsed as Row[]
  } catch {
    return
  }
}

function expectedRows(answers: Array<{ selected: string[]; text: string }>): Row[] {
  return questions.map((question, index) => ({
    number: index + 1,
    question: question.question,
    selected: answers[index]!.selected,
    text: answers[index]!.text,
  }))
}

function receiverEvidence(draft: PlanDraft) {
  const answerTurns = draft.turns.slice(1).map(turn => {
    const rows = parseRows(turn.text)
    return {
      rows,
      rowCount: rows?.length ?? 0,
      mediaCount: turn.media?.length ?? 0,
      replyPhase: turn.reply?.phase ?? null,
    }
  })
  return {
    turnCount: draft.turns.length,
    answerTurns,
    acceptedJsonReplies: answerTurns.filter(turn => turn.rows && turn.rows.length > 0).length,
    mediaCount: draft.turns.reduce((total, turn) => total + (turn.media?.length ?? 0), 0),
    replyPhases: draft.turns.map(turn => turn.reply?.phase ?? null),
  }
}

function planningDraft(app: IchorApp, predicate: (draft: PlanDraft & Record<string, unknown>) => boolean) {
  return app.ts.privateRows<PlanDraft & Record<string, unknown>>("planning").find(predicate)
}

function draftByTitle(app: IchorApp, title: string, by = owner.id) {
  return planningDraft(app, draft => draft.by === by && draft.turns[0]?.text === title)
}

async function openSavedPlanFirst(page: PageHandle, app: IchorApp, title: string) {
  await openFresh(page, app.url, "#w/lantern/chat")
  await tapExpr(page, node(".gchat [data-plan-open=lantern]"), "Plan first button")
  await wait(page, `!!document.querySelector('.brainstorm')`, "planner open")
  await wait(page, `!!(${byText(".brainstorm summary", "Saved plans")})`, "saved plans summary")
  const open = await page.eval<boolean>(`(() => {
    const summary = ${byText(".brainstorm summary", "Saved plans")}
    const details = summary?.closest("details")
    return !!details?.open
  })()`)
  if (!open) await tapExpr(page, byText(".brainstorm summary", "Saved plans"), "Saved plans")
  await tapExpr(page, byText(".brainstorm button", title), "saved plan " + title)
  await wait(page, `!!document.querySelector('.brainstorm .brain-round')`, "saved plan round")
}

async function openNewPlanFirst(page: PageHandle, app: IchorApp, title: string) {
  await openFresh(page, app.url, "#w/lantern/chat")
  await wait(page, `!!(${node(".gchat [data-plan-open=lantern]")})`, "Plan first entry")
  await tapExpr(page, node(".gchat [data-plan-open=lantern]"), "Plan first button")
  await wait(page, `!!document.querySelector('.brainstorm textarea')`, "wish textarea")
  await enableSpeech(page)
  const wish = `document.querySelector('.brainstorm textarea')`
  await fillTextarea(page, wish, title)
  await tapExpr(page, replyButtonExpr, "Brainstorm")
  await wait(page, `${fieldsetCount} === 4`, "grouped questions after Brainstorm")
}

async function openSavedGrand(page: PageHandle, app: IchorApp, title: string, selectProjects = true) {
  await openFresh(page, app.url, "")
  await wait(page, `!!(${node("[data-plan-open=grand]")})`, "Grand God entry")
  await tapExpr(page, node("[data-plan-open=grand]"), "Grand God button")
  await wait(page, `!!document.querySelector('.brainstorm [data-plan-project]')`, "Grand God project picker")
  if (selectProjects) {
    for (const id of ["lantern", "garden"]) {
      const button = node(`.brainstorm [data-plan-project="${id}"]`)
      const pressed = await page.eval<string | null>(`(${button})?.getAttribute("aria-pressed")`)
      if (pressed !== "true") await tapExpr(page, button, "Grand project " + id)
    }
  }
  await wait(page, `!!(${byText(".brainstorm summary", "Saved plans")})`, "grand saved plans")
  const open = await page.eval<boolean>(`(() => {
    const summary = ${byText(".brainstorm summary", "Saved plans")}
    return !!summary?.closest("details")?.open
  })()`)
  if (!open) await tapExpr(page, byText(".brainstorm summary", "Saved plans"), "Saved plans")
  await tapExpr(page, byText(".brainstorm button", title), "saved plan " + title)
  await wait(page, `!!document.querySelector('.brainstorm .brain-round')`, "saved grand plan round")
}

async function openNewGrand(page: PageHandle, app: IchorApp, title: string) {
  await openFresh(page, app.url, "")
  await wait(page, `!!(${node("[data-plan-open=grand]")})`, "Grand God entry")
  await tapExpr(page, node("[data-plan-open=grand]"), "Grand God button")
  await wait(page, `!!document.querySelector('.brainstorm [data-plan-project]')`, "Grand God project picker")
  for (const id of ["lantern", "garden"]) {
    const button = node(`.brainstorm [data-plan-project="${id}"]`)
    const pressed = await page.eval<string | null>(`(${button})?.getAttribute("aria-pressed")`)
    if (pressed !== "true") await tapExpr(page, button, "Grand project " + id)
  }
  const wish = `document.querySelector('.brainstorm textarea')`
  await fillTextarea(page, wish, title)
  await tapExpr(page, replyButtonExpr, "Brainstorm from Grand God")
  await wait(page, `${fieldsetCount} === 4`, "Grand grouped questions")
}

async function attachShelfNotes(page: PageHandle) {
  await page.eval(`(() => {
    const target = document.querySelector('.brain-input') || document.querySelector('.brainstorm')
    const files = new DataTransfer()
    files.items.add(new File(["Return to page 42 after the bookmark."], "shelf-notes.txt", { type: "text/plain" }))
    target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: files, bubbles: true, cancelable: true }))
  })()`)
  await wait(page, `!!document.querySelector('[aria-label="Remove shelf-notes.txt"]')`, "attachment tray entry", 20_000)
  await wait(page, `(() => { const b = ${replyButtonExpr}; return !b || !b.disabled })()`, "attachment upload ready", 20_000)
  await settle(page)
}

async function submitGroupedAnswers(page: PageHandle, opts: {
  first?: "List" | "Cards"
  multi?: string[]
  q3?: string
  q4?: string
  quick?: boolean
} = {}) {
  if (!opts.quick) {
    await tapExpr(page, optionExpr(1, "Cards"), "early Cards answer")
    await wait(page, `(() => { const b = ${optionExpr(1, "Cards")}; return !!b && (b.hasAttribute("data-selected") || b.getAttribute("aria-pressed") === "true") })()`, "Cards selected")
    await tapExpr(page, optionExpr(1, "List"), "correct List answer")
  } else {
    await tapExpr(page, optionExpr(1, opts.first ?? "List"), "layout answer")
  }
  await waitSelected(page, 1, [opts.first ?? "List"], "first choice selected")
  for (const label of opts.multi ?? ["Author", "Title"]) {
    await tapExpr(page, optionExpr(2, label), "detail " + label)
  }
  if (!opts.quick) {
    // An early pick is corrected before the single submission.
    await tapExpr(page, optionExpr(2, "Year"), "extra Year pick")
    await tapExpr(page, optionExpr(2, "Year"), "remove extra Year pick")
  }
  await waitSelected(page, 2, ["Title", "Author"], "multi choices selected in display order")
  if (opts.q3 === undefined) {
    await tapExpr(page, suggestionButtonExpr(3, "Use suggestion"), "Use suggestion on heading")
    await wait(page, `(${textareaExpr(3)})?.value === "Reading now"`, "suggestion inserted into own textarea")
    await wait(page, `(() => { const t = ${textareaExpr(3)}; return t && t.selectionStart === 0 && t.selectionEnd === ${"Reading now".length} })()`, "inserted suggestion selected")
    assert.deepEqual(await page.eval<number[]>(`(() => {
      const t = ${textareaExpr(3)}; return [t.selectionStart, t.selectionEnd]
    })()`), [0, "Reading now".length], "inserted suggestion is selected for replacement")
    await fillTextarea(page, textareaExpr(3), "Reading shelf")
  } else {
    await fillTextarea(page, textareaExpr(3), opts.q3)
  }
  if (!opts.quick) {
    const first = "Start: "
    await fillTextarea(page, textareaExpr(4), first)
    await pressSuggestionShortcut(page, textareaExpr(4))
    const inserted = first + "\nPick up where you left off."
    await wait(page, `(${textareaExpr(4)})?.value === ${json(inserted)}`, "shortcut inserted fourth suggestion")
    await wait(page, `(() => { const t = ${textareaExpr(4)}; return t && t.selectionStart === ${first.length + 1} && t.selectionEnd === ${inserted.length} })()`, "shortcut suggestion selected")
    assert.deepEqual(await page.eval<number[]>(`(() => {
      const t = ${textareaExpr(4)}; return [t.selectionStart, t.selectionEnd]
    })()`), [first.length + 1, inserted.length], "shortcut suggestion words selected")
    await tapExpr(page, suggestionButtonExpr(4, "Clear suggestion"), "Clear suggestion on unfinished note")
    await wait(page, `(${textareaExpr(4)})?.value === ${json(first)}`, "suggestion cleared after shortcut")
    await fillTextarea(page, textareaExpr(4), "Return to ")
    await page.eval(`(() => { const t = ${textareaExpr(4)}; t.focus(); t.setSelectionRange(t.value.length, t.value.length) })()`)
    await dictationInsert(page, textareaExpr(4), "page 42.")
  } else {
    await fillTextarea(page, textareaExpr(4), opts.q4 ?? "Continue with the bookmark.")
  }
}

function assertOrderedGroupRows(text: string, expected: Row[], label: string) {
  const rows = parseRows(text)
  assert.ok(Array.isArray(rows), `${label}: received answer is a JSON array: ${text.slice(0, 160)}`)
  assert.deepEqual(rows, expected, `${label}: exact ordered rows {number,question,selected,text}`)
  for (const [index, row] of rows!.entries()) {
    assert.deepEqual(Object.keys(row).sort(), ["number", "question", "selected", "text"].sort(), `${label}: row ${index + 1} shape`)
    assert.equal(row.number, index + 1)
  }
}

async function runPlanFirst(page: PageHandle, app: IchorApp, engine: string, width: number, height: number) {
  const title = `Grouped shelf choices ${engine} ${width}`
  const mobile = width < 700
  await page.setViewport(width, height, "dark", false, mobile)
  await page.setCookie("ichor", "owner", app.url)
  await openNewPlanFirst(page, app, title)
  const created = await eventually("new private draft", () => draftByTitle(app, title))
  assert.equal(created.turns.length, 1)
  assert.deepEqual(app.ts.docs("quest").length + app.ts.docs("message").length, 0, "no work before answering")

  await verifyFourFields(page)
  await saveShot(page, join(outRoot, "shots", engine, String(width), "after-plan-first.png"))
  await assertLayout(page, `${engine} ${width} Plan first`)
  await assertScrolls(page, `${engine} ${width} Plan first`)
  await assertHitTargets(page, `${engine} ${width} Plan first`)

  const beforeEdits = created.turns.length
  if (mobile) await page.eval(`(() => {
    window.__pgTrustedTap = null
    document.addEventListener("click", event => {
      window.__pgTrustedTap = event.isTrusted && !!event.target.closest("fieldset[data-plan-question]")
    }, { capture: true, once: true })
  })()`)
  await submitGroupedAnswers(page)
  if (mobile) {
    await wait(page, `window.__pgTrustedTap !== null`, "trusted touch click evidence")
    assert.equal(await page.eval("window.__pgTrustedTap"), true, "phone tap produced a trusted click on a grouped question")
  }
  const afterEdits = draftByTitle(app, title)!
  assert.equal(afterEdits.turns.length, beforeEdits, "choices, suggestions and dictation alone never send a private turn")
  assert.equal(app.ts.docs("quest").length + app.ts.docs("message").length, 0)
  await assertLayout(page, `${engine} ${width} Plan first answered`)
  await attachShelfNotes(page)
  await wait(page, `(${textareaExpr(4)})?.value === "Return to page 42."`, "dictation answer kept after attachment")
  await assertKeyboardResize(page, width, height, `${engine} ${width} Plan first`)

  const beforeReloadDom = await domSnapshot(page, "before reload")
  writeEvidence(engine, width, "plan-first", "dom-before-reload", beforeReloadDom)

  // Reload while answers and attachment are unsent, then reopen the same private draft.
  await openSavedPlanFirst(page, app, title)
  if (engine === "webkit") {
    const metrics = await page.eval<number[]>(`[innerWidth, innerHeight, Math.round(visualViewport.width), Math.round(visualViewport.height)]`)
    assert.deepEqual([metrics[0], metrics[1]], [width, height], "WebKit post-navigation resize keeps the requested viewport")
    console.log(`webkit ${width}px · post-navigation resize support kept inner/visual viewport ${json(metrics)}`)
  }
  await verifyFourFields(page)
  await waitSelected(page, 1, ["List"], "reload kept the corrected first choice")
  await waitSelected(page, 2, ["Title", "Author"], "reload kept the corrected multi choices")
  assert.equal(await page.eval(`(${textareaExpr(3)})?.value`), "Reading shelf")
  assert.equal(await page.eval(`(${textareaExpr(4)})?.value`), "Return to page 42.")
  await wait(page, `!!document.querySelector('[aria-label="Remove shelf-notes.txt"]')`, "attachment kept after reload")
  assert.equal(draftByTitle(app, title)!.turns.length, 1, "reload does not send or duplicate")

  // Disconnect and reconnect through the real live socket; draft stays put.
  await page.eval(`window.dispatchEvent(new Event("offline"))`)
  await wait(page, `!!document.querySelector('.brainstorm .brain-notice') || document.body.innerText.includes("Offline")`,
    "offline notice while disconnected")
  assert.equal(await page.eval(`(${textareaExpr(3)})?.value`), "Reading shelf")
  await page.eval(`window.dispatchEvent(new Event("online"))`)
  await wait(page, `!document.querySelector('.brain-notice') || !document.querySelector('.brain-notice').innerText.includes('Offline')`,
    "reconnected notice clears")
  await wait(page, `(${textareaExpr(4)})?.value === "Return to page 42."`, "answer preserved across reconnect")
  await settle(page)

  // Account-scoped recovery: member sees only their own plan; owner comes back intact.
  await page.setCookie("ichor", "member", app.url)
  await openFresh(page, app.url, "#w/lantern/chat")
  await tapExpr(page, node(".gchat [data-plan-open=lantern]"), "member Plan first")
  await wait(page, `!!(${byText(".brainstorm summary", "Saved plans")})`, "member saved plans")
  const memberSaved = await page.eval<string>(`document.querySelector('.brainstorm')?.innerText || ''`)
  assert.ok(!memberSaved.includes(title), "owner draft title must not appear for another account")
  assert.ok(!memberSaved.includes("Return to page 42."), "owner answer must not appear for another account")
  const memberSummaryOpen = await page.eval<boolean>(`!!(${byText(".brainstorm summary", "Saved plans")})?.closest("details")?.open`)
  if (!memberSummaryOpen) await tapExpr(page, byText(".brainstorm summary", "Saved plans"), "member Saved plans")
  await tapExpr(page, byText(".brainstorm button", "Member private shelf"), "member private plan")
  await wait(page, `${fieldsetCount} >= 1`, "member draft controls")
  const memberDom = await page.eval<string>(`document.querySelector('.brainstorm')?.innerText || ''`)
  for (const secret of [title, question1, question3, "Reading shelf", "Return to page 42.", "shelf-notes.txt"]) {
    assert.ok(!memberDom.includes(secret), "member draft must not expose owner content: " + secret)
  }
  assert.equal(await page.eval(`(${textareaExpr(1)})?.value || ""`), "", "member own answer field starts empty")
  await saveShot(page, join(outRoot, "shots", engine, String(width), "member-isolated.png"))
  await page.setCookie("ichor", "owner", app.url)
  await openSavedPlanFirst(page, app, title)
  await verifyFourFields(page)
  await waitSelected(page, 1, ["List"], "owner first choice restored")
  await waitSelected(page, 2, ["Title", "Author"], "owner multi choices restored")
  assert.equal(await page.eval(`(${textareaExpr(3)})?.value`), "Reading shelf")
  assert.equal(await page.eval(`(${textareaExpr(4)})?.value`), "Return to page 42.")
  await wait(page, `!!document.querySelector('[aria-label="Remove shelf-notes.txt"]')`, "owner attachment restored after account switch")

  // Drop the acknowledgement of the one grouped submission and double tap Reply.
  await dropNextReplyAck(page)
  await verifyFourFields(page)
  await page.eval(`window.__planGroupProbe.dropNext = true`)
  await doubleTapExpr(page, replyButtonExpr, "double tap Reply")
  await wait(page, `window.__planGroupProbe.dropped.length === 1`, "lost acknowledgement dropped")
  await eventually("saved grouped answer and dependent reply", () => {
    const row = draftByTitle(app, title)
    return row && row.turns.length === 2 && row.turns[1]?.reply?.questions?.length === 1
  })
  await Bun.sleep(150)
  const probe = await page.eval<{ sent: Array<{ text: string; media: number }>; dropped: number }>(`({
    sent: window.__planGroupProbe.sent.map(({ text, media }) => ({ text, media })),
    dropped: window.__planGroupProbe.dropped.length,
  })`)
  assert.equal(probe.sent.length, 1, "double tapping Reply sends exactly one private submission")
  assert.equal(probe.dropped, 1, "one acknowledgement was lost")
  assert.equal(app.ts.docs("quest").length + app.ts.docs("message").length, 0, "submission creates no quest or shared message")

  // The client did not get the acknowledgement; reconnect and refresh fetches the saved turn once.
  await wait(page, `!!document.querySelector('[data-plan-refresh]')`, "refresh draft after lost acknowledgement", 20_000)
  await wait(page, `window.__planGroupProbe.hellos >= 2 && window.__planGroupProbe.active?.readyState === 1`, "reconnect after lost acknowledgement")
  await tapExpr(page, node("[data-plan-refresh]"), "Refresh draft after lost acknowledgement")
  await wait(page, `${fieldsetCount} === 1`, "dependent follow-up shown after refresh")
  await wait(page, `document.querySelector('.brainstorm').innerText.includes(${json(followQuestion)})`, "dependent follow-up question text")
  const received = draftByTitle(app, title)!
  assert.equal(received.turns.length, 2, "exactly one accepted grouped reply turn")
  const expected = expectedRows([
    { selected: ["List"], text: "" },
    { selected: ["Title", "Author"], text: "" },
    { selected: [], text: "Reading shelf" },
    { selected: [], text: "Return to page 42." },
  ])
  assertOrderedGroupRows(received.turns[1]!.text, expected, "Plan first grouped receipt")
  assert.deepEqual(parseRows(probe.sent[0]!.text), expected, "sender frame carries the exact same rows")
  assert.equal(probe.sent[0]!.media, 1, "sender frame attached the one file")
  assert.equal(received.turns[1]!.media?.length, 1, "one attached file accepted with the grouped reply")
  assert.ok(!JSON.stringify(app.ts.docs("project")).includes(title), "private draft title did not leak to shared projects")
  assert.ok(!JSON.stringify(app.ts.docs("project")).includes("Return to page 42."), "private answer did not leak to shared projects")
  const mediaId = received.turns[1]!.media![0]!
  const mediaUrl = app.url + "/media/" + mediaId
  assert.equal((await fetch(mediaUrl, { headers: { cookie: "ichor=member" } })).status, 404, "member cannot read owner attachment")
  assert.equal(await (await fetch(mediaUrl, { headers: { cookie: "ichor=owner" } })).text(), "Return to page 42 after the bookmark.")
  assert.equal((await page.eval(`(${textareaExpr(1)})?.value || ""`)), "", "new follow-up field starts empty")
  // If the lost ack left the uploaded file in the tray, remove it before the follow-up so it is not sent twice.
  const leftover = await page.eval<boolean>(`!!document.querySelector('[aria-label="Remove shelf-notes.txt"]')`)
  if (leftover) await tapExpr(page, node('[aria-label="Remove shelf-notes.txt"]'), "remove leftover attachment")
  await waitSelected(page, 1, [], "follow-up starts with no selection")

  const followSetup = await fieldsetSummary(page)
  assert.equal(followSetup.length, 1, "singleton questions array renders one ordered fieldset")
  assert.equal(followSetup[0]!.number, "1", "singleton array is numbered from 1")
  assert.ok(followSetup[0]!.text.includes(followQuestion))
  assert.equal(followSetup[0]!.textareaCount, 1, "singleton follow-up has its own labelled textarea")
  assert.ok(followSetup[0]!.textareaLabel, "singleton follow-up textarea is labelled")
  assert.equal(followSetup[0]!.options.length, 2)
  await saveShot(page, join(outRoot, "shots", engine, String(width), "after-plan-first-followup.png"))
  await tapExpr(page, optionExpr(1, "Under the title"), "dependent placement choice")
  await waitSelected(page, 1, ["Under the title"], "dependent placement selected")
  await assertLayout(page, `${engine} ${width} Plan first follow-up`)
  await tapExpr(page, replyButtonExpr, "Reply to dependent follow-up")
  await eventually("review after follow-up", () => {
    const row = draftByTitle(app, title)
    return row && row.turns.length === 3 && row.turns[2]?.reply?.phase === "review"
  })
  await wait(page, `!!(${node(".brain-start button")})`, "review with explicit Start")
  const reviewed = draftByTitle(app, title)!
  assert.deepEqual(parseRows(reviewed.turns[2]!.text), [{
    number: 1, question: followQuestion, selected: ["Under the title"], text: "",
  }], "singleton array receipt is exactly one ordered JSON row")
  assert.equal((reviewed.turns[2]!.media?.length ?? 0), 0, "follow-up did not resend the earlier attachment")
  const reviewText = await page.eval<string>(`document.querySelector('.brainstorm')?.innerText || ''`)
  assert.match(reviewText, /Under the title/, "review depends on the follow-up answer")
  assert.match(reviewText, /Build the reading shelf/)
  assert.equal(app.ts.docs("quest").length + app.ts.docs("message").length, 0, "review still creates no quest before explicit Start")
  // History carries the earlier decisions once each, without repeating them.
  const history = await page.eval<string>(`document.querySelector('.brainstorm .brain-turns')?.innerText || ''`)
  for (const question of [question1, question2, question3, question4, followQuestion]) {
    assert.ok(history.includes(question), "history keeps question visible: " + question.slice(0, 34))
  }
  for (const answer of ["List", "Author", "Reading shelf", "Return to page 42.", "Under the title"]) {
    assert.ok(history.includes(answer), "history keeps answer visible: " + answer)
  }
  await saveShot(page, join(outRoot, "shots", engine, String(width), "after-plan-first-review.png"))
  await assertLayout(page, `${engine} ${width} Plan first review`)
  writeEvidence(engine, width, "plan-first", "after", {
    dom: await domSnapshot(page, "review"),
    receiver: receiverEvidence(reviewed),
    probe: { sentCount: probe.sent.length, dropped: probe.dropped },
  })
  console.log(`${engine} ${width}px · Plan first: 4 fieldsets, suggestions/shortcut/dictation/attachment, reload, reconnect, account isolation, lost ack once, dependent singleton follow-up, review; 0 quests`)
}

async function runGrand(page: PageHandle, app: IchorApp, engine: string, width: number, height: number) {
  const title = `Grand grouped choices ${engine} ${width}`
  const mobile = width < 700
  await page.setViewport(width, height, "dark", false, mobile)
  await page.setCookie("ichor", "owner", app.url)
  await openNewGrand(page, app, title)
  await verifyFourFields(page)
  await assertLayout(page, `${engine} ${width} Grand God`)
  await assertScrolls(page, `${engine} ${width} Grand God`)
  if (width < 700) {
    await enableSpeech(page)
    await wait(page, `!!document.querySelector('.brainstorm [aria-label="Dictate"]')`, "Grand dictation control")
  }
  await saveShot(page, join(outRoot, "shots", engine, String(width), "after-grand-god.png"))
  await submitGroupedAnswers(page, {
    quick: true, first: "Cards", multi: ["Author", "Title"], q3: "Grand reading shelf", q4: "Continue with the bookmark.",
  })
  await waitSelected(page, 1, ["Cards"], "Grand layout answer")
  await waitSelected(page, 2, ["Title", "Author"], "Grand details answer")
  await attachShelfNotes(page)
  await tapExpr(page, replyButtonExpr, "Grand Reply once")
  await eventually("Grand equal receipt", () => {
    const row = draftByTitle(app, title)
    return row && row.turns.length === 2 && row.turns[1]?.reply?.questions?.length === 1
  })
  await wait(page, `${fieldsetCount} === 1 && document.querySelector('.brainstorm').innerText.includes(${json(followQuestion)})`,
    "Grand dependent follow-up")
  const received = draftByTitle(app, title)!
  assertOrderedGroupRows(received.turns[1]!.text, expectedRows([
    { selected: ["Cards"], text: "" },
    { selected: ["Title", "Author"], text: "" },
    { selected: [], text: "Grand reading shelf" },
    { selected: [], text: "Continue with the bookmark." },
  ]), "Grand God grouped receipt")
  assert.equal(received.turns[1]!.media?.length, 1, "Grand attachment accepted once")
  assert.equal(received.projects.length, 2, "Grand plan keeps both selected workspaces")
  await tapExpr(page, optionExpr(1, "Beside the year"), "Grand dependent choice")
  await tapExpr(page, replyButtonExpr, "Grand follow-up Reply")
  await eventually("Grand review", () => {
    const row = draftByTitle(app, title)
    return row && row.turns.length === 3 && row.turns[2]?.reply?.phase === "review"
  })
  await wait(page, `!!(${node(".brain-start button")})`, "Grand review Start")
  const reviewed = draftByTitle(app, title)!
  assert.deepEqual(parseRows(reviewed.turns[2]!.text), [{
    number: 1, question: followQuestion, selected: ["Beside the year"], text: "",
  }], "Grand singleton follow-up receipt")
  const text = await page.eval<string>(`document.querySelector('.brainstorm')?.innerText || ''`)
  assert.match(text, /Beside the year/, "Grand review depends on the Grand follow-up answer")
  assert.match(text, /Start 2 quests/, "Grand review offers explicit Start for both quests")
  assert.equal(app.ts.docs("quest").length + app.ts.docs("message").length, 0, "Grand review creates no quest before Start")
  await saveShot(page, join(outRoot, "shots", engine, String(width), "after-grand-review.png"))
  await assertLayout(page, `${engine} ${width} Grand review`)
  writeEvidence(engine, width, "grand-god", "after", {
    dom: await domSnapshot(page, "grand review"),
    receiver: receiverEvidence(reviewed),
  })
  console.log(`${engine} ${width}px · Grand God: two projects, 4 editable answers, exact rows once, attachment, dependent singleton follow-up, two-quest review; 0 quests`)
}

async function runFixtures(page: PageHandle, app: IchorApp, engine: string, browser: ChromiumBrowser | WebKitBrowser, width: number, height: number) {
  const mobile = width < 600
  await page.setViewport(width, height, "dark", false, mobile)
  await page.setCookie("ichor", "owner", app.url)

  // Singleton questions array.
  await openSavedPlanFirst(page, app, "Singleton array shelf")
  await wait(page, `${fieldsetCount} === 1`, "singleton fieldset")
  const singleton = await fieldsetSummary(page)
  assert.equal(singleton.length, 1)
  assert.equal(singleton[0]!.number, "1")
  assert.equal(singleton[0]!.textareaCount, 1)
  assert.ok(singleton[0]!.textareaLabel)
  assert.ok(singleton[0]!.text.includes("Which icon marks the shelf?"))
  assert.deepEqual(singleton[0]!.options, ["Book", "Leaf"])
  await tapExpr(page, optionExpr(1, "Book"), "singleton Book")
  await waitSelected(page, 1, ["Book"], "singleton Book selected")
  await tapExpr(page, replyButtonExpr, "singleton Reply once")
  await eventually("singleton saved", () => {
    const row = planningDraft(app, d => d.id === IDS.singleton)
    return row && row.turns.length === 2 && row.turns[1]?.reply
  })
  const singletonRow = planningDraft(app, d => d.id === IDS.singleton)!
  assertOrderedGroupRows(singletonRow.turns[1]!.text, [{
    number: 1, question: "Which icon marks the shelf?", selected: ["Book"], text: "",
  }], "singleton array receipt")
  await wait(page, `!!(${node(".brain-start button")}) && document.querySelector(".brainstorm").innerText.includes("Build the reading shelf")`, "singleton submitted reply shown")
  console.log(`${engine} ${width}px · singleton questions array renders fieldset 1, one labelled editor, one ordered row receipt`)

  // Legacy singular question retains single-question behavior.
  await openSavedPlanFirst(page, app, "Legacy single shelf")
  await wait(page, `document.querySelector('.brain-question')?.innerText.includes("Which bookmark spreads the shelf?")`, "legacy question")
  assert.equal(await page.eval<number>(`document.querySelectorAll('.brainstorm fieldset[data-plan-question]').length`), 0,
    "legacy singular question keeps the pre-grouped layout")
  assert.ok(await page.eval<boolean>(`!!document.querySelector('.brain-input textarea')`), "legacy composer textarea stays")
  await tapExpr(page, `[...document.querySelectorAll('.brain-round [data-option-btn]')].find(b => b.getAttribute('data-option-btn') === "Ribbon")`, "legacy Ribbon")
  await eventually("legacy answer", () => {
    const row = planningDraft(app, d => d.id === IDS.legacy)
    return row && row.turns.length === 2 && row.turns[1]?.text === "Ribbon"
  })
  assert.equal(planningDraft(app, d => d.id === IDS.legacy)!.turns[1]!.text, "Ribbon")
  console.log(`${engine} ${width}px · legacy plan keeps singular question and single-choice answer behavior`)

  // Protected decisions keep their safety while safe suggestions still render.
  await openSavedPlanFirst(page, app, "Protected shelf decisions")
  await wait(page, `${fieldsetCount} === 3`, "protected grouped questions")
  const protectedFields = await fieldsetSummary(page)
  assert.ok(protectedFields[0]!.text.includes("Approve spending on a paid subscription"))
  assert.equal(protectedFields[0]!.suggestion, false, "protected approval has no written suggestion")
  assert.equal(protectedFields[0]!.recommended, false, "protected approval has no recommendation")
  assert.ok(protectedFields[1]!.text.includes("Reading now"), "safe suggestion remains visible beside protected decision")
  assert.equal(protectedFields[1]!.suggestion, true)
  assert.ok(protectedFields[2]!.text.includes("Delete older saved shelf drafts"))
  assert.equal(protectedFields[2]!.suggestion, false, "protected deletion suggestion is withheld")
  assert.equal(await page.eval<boolean>(`!!(${suggestionButtonExpr(3, "Delete them now")})`), false)
  assert.equal(planningDraft(app, d => d.id === IDS.protected)!.turns.length, 1, "protected view sends nothing")
  console.log(`${engine} ${width}px · protected approval and deletion keep no recommendation or suggestion while safe suggestion remains`)

  // A stale tab cannot overwrite the first accepted grouped answer.
  const pageA = await browser.newPage()
  const pageB = await browser.newPage()
  try {
    await pageA.setViewport(width, height, "dark", false, mobile)
    await pageB.setViewport(width, height, "dark", false, mobile)
    await pageA.setCookie("ichor", "owner", app.url)
    await pageB.setCookie("ichor", "owner", app.url)
    await openSavedPlanFirst(pageA, app, "Stale tab shelf")
    await verifyFourFields(pageA)
    await submitGroupedAnswers(pageA, { quick: true, first: "Cards", multi: ["Author", "Title"], q3: "Stale shelf", q4: "Stale page." })
    await openSavedPlanFirst(pageB, app, "Stale tab shelf")
    await verifyFourFields(pageB)
    await submitGroupedAnswers(pageB, { quick: true, first: "List", multi: ["Author", "Title"], q3: "Fresh shelf", q4: "Fresh page." })
    await eventually("fresh tab accepted", () => {
      const row = planningDraft(app, d => d.id === IDS.stale)
      return row && row.turns.length === 2 && row.turns[1]?.reply?.questions?.length === 1
    })
    await tapExpr(pageA, replyButtonExpr, "stale tab Reply")
    await wait(pageA, `!!document.querySelector('.brainstorm [role=alert]') && /changed|Reopen/i.test(document.querySelector('.brainstorm [role=alert]').innerText)`,
      "stale grouped edit rejected", 15_000)
    await Bun.sleep(120)
    const staleRow = planningDraft(app, d => d.id === IDS.stale)!
    assert.equal(staleRow.turns.length, 2, "stale tab did not append a second answer")
    const staleDom = await pageA.eval<string>(`document.querySelector('.brainstorm')?.innerText || ''`)
    assert.ok(!staleDom.includes("Fresh page."), "stale tab must not show the accepted fresh answer")
    assertOrderedGroupRows(staleRow.turns[1]!.text, expectedRows([
      { selected: ["List"], text: "" },
      { selected: ["Title", "Author"], text: "" },
      { selected: [], text: "Fresh shelf" },
      { selected: [], text: "Fresh page." },
    ]), "fresh tab receipt stays intact")
    await tapExpr(pageA, node("[data-plan-refresh]"), "stale tab reopen latest")
    await wait(pageA, `${fieldsetCount} === 1 && document.querySelector('.brainstorm').innerText.includes(${json(followQuestion)})`,
      "stale tab loads dependent follow-up without overwriting")
    assert.equal(planningDraft(app, d => d.id === IDS.stale)!.turns.length, 2, "reopening stale tab did not send anything")
    assert.equal(app.ts.docs("quest").length + app.ts.docs("message").length, 0)
    console.log(`${engine} ${width}px · stale tab rejected while the first accepted grouped answer stayed intact`)
  } finally {
    await pageA.close()
    await pageB.close()
  }
}

async function runIsolatedStart(life: PhoneLifecycle, engine: string, bin: string) {
  const isolated = await startIchor({
    docs: [
      ...projects.map(projectDoc => ({ kind: "project", doc: { ...projectDoc } } as SeedDoc)),
      { kind: "user", doc: { ...owner } } as SeedDoc,
      { kind: "user", doc: { ...member } } as SeedDoc,
      privateDoc(draft(IDS.isolatedStart, owner.id, ["lantern"], "Isolated start shelf", reviewReply, Date.now())),
    ],
    sessions,
  })
  let browser: ChromiumBrowser | WebKitBrowser | undefined
  try {
    browser = engine === "webkit" ? await WebKitBrowser.launch(bin, life) : await ChromiumBrowser.launch(bin, life.temp(), life)
    const page = await browser.newPage()
    try {
      await page.setViewport(390, 844, "dark", false, true)
      await page.setCookie("ichor", "owner", isolated.url)
      await openSavedPlanFirst(page, isolated, "Isolated start shelf")
      await wait(page, `!!(${node(".brain-start button")})`, "isolated Start button")
      assert.equal(isolated.ts.docs("quest").length + isolated.ts.docs("message").length, 0, "nothing starts before explicit Start")
      const label = await page.eval<string>(`document.querySelector('.brain-start button')?.innerText || ''`)
      assert.match(label, /Start 1 quest/)
      await tapExpr(page, node(".brain-start button"), "explicit Start")
      await eventually("one launched quest", () => isolated.ts.docs("quest").length === 1)
      await eventually("started plan returned", () => {
        const row = planningDraft(isolated, d => d.id === IDS.isolatedStart)
        return row && Array.isArray(row.quests) && row.quests.length === 1
      })
      assert.equal(isolated.ts.docs("message").length, 0, "Start creates quests only, no shared messages")
      console.log(`${engine} 390px · isolated explicit Start launched exactly one reviewed quest with no messages`)
    } finally {
      await page.close()
    }
  } finally {
    await browser?.close()
    await isolated.close()
  }
}

async function runCaptureBefore(engines: string[], life: PhoneLifecycle) {
  for (const engine of engines) {
    const bin = engine === "webkit" ? findWebKit().bin : findChromium()
    if (!bin) {
      if (required) throw Error("Required engine unavailable: " + engine)
      console.log("Skipping unavailable engine", engine)
      continue
    }
    mkdirSync(join(outRoot, "shots", engine), { recursive: true })
    const app = await startIchor({ docs: fixtureDocs(), sessions })
    const browser = engine === "webkit" ? await WebKitBrowser.launch(bin, life) : await ChromiumBrowser.launch(bin, life.temp(), life)
    try {
      for (const width of [360, 390, 1440]) {
        const height = width === 360 ? 740 : 844
        const mobile = width < 700
        const page = await browser.newPage()
        try {
          await page.setViewport(width, height, "dark", false, mobile)
          await page.setCookie("ichor", "owner", app.url)
          for (const surface of ["plan-first", "grand-god"] as const) {
            if (surface === "plan-first") await openSavedPlanFirst(page, app, "Before grouped shelf")
            else await openSavedGrand(page, app, "Before grand grouped shelf")
            await wait(page, `!!document.querySelector('.brain-round')`, "before grouped reply")
            await settle(page)
            const baseline = await page.eval<{ fieldsets: number; questions: number; questionText: boolean; text: boolean }>(`({
              fieldsets: document.querySelectorAll('.brainstorm fieldset[data-plan-question]').length,
              questions: document.querySelectorAll('.brainstorm .brain-question').length,
              questionText: document.querySelector('.brainstorm .brain-round')?.innerText.includes(${json(question1)}) || false,
              text: document.querySelector('.brainstorm .brain-round')?.innerText.includes(${json(groupReply.text!)}) || false,
            })`)
            mkdirSync(join(outRoot, "shots", engine, String(width)), { recursive: true })
            const shotPath = join(outRoot, "shots", engine, String(width), "before-" + surface + ".png")
            await saveShot(page, shotPath)
            writeEvidence(engine, width, surface, "before", { baseline, shot: shotPath })
            console.log(`BEFORE ${engine} ${width}px ${surface} · fieldsets=${baseline.fieldsets} questions=${baseline.questions} missing grouped controls (${shotPath})`)
          }
        } finally {
          await page.close()
        }
      }
    } finally {
      await browser.close()
      await app.close()
    }
  }
}

await withPhoneLifecycle(async life => {
  if (captureBefore) {
    await runCaptureBefore(requestedEngines, life)
    console.log("Baseline capture complete: grouped questions had no ordered fieldsets or labelled answers before Quest 192.")
    return
  }
  for (const engine of requestedEngines) {
    const bin = engine === "webkit" ? findWebKit().bin : findChromium()
    if (!bin) {
      if (required) throw Error("Required engine unavailable: " + engine)
      console.log("Skipping unavailable engine", engine)
      continue
    }
    const app = await startIchor({
      entry: "deploy/plan-group-agent.ts",
      docs: fixtureDocs(),
      sessions,
    })
    const browser = engine === "webkit"
      ? await WebKitBrowser.launch(bin, life)
      : await ChromiumBrowser.launch(bin, life.temp(), life)
    try {
      mkdirSync(join(outRoot, "shots", engine), { recursive: true })
      for (const width of [360, 390, 1440]) {
        const height = width === 360 ? 740 : 844
        const page = await browser.newPage()
        try {
          await page.setViewport(width, height, "dark", false, width < 700)
          await runPlanFirst(page, app, engine, width, height)
          await page.close()
          const grand = await browser.newPage()
          try {
            await grand.setViewport(width, height, "dark", false, width < 700)
            await runGrand(grand, app, engine, width, height)
          } finally {
            await grand.close()
          }
        } finally {
          await page.close().catch(() => {})
        }
      }
      const fixturePage = await browser.newPage()
      try {
        await runFixtures(fixturePage, app, engine, browser, 390, 844)
      } finally {
        await fixturePage.close()
      }
      assert.equal(app.ts.docs("quest").length + app.ts.docs("message").length, 0,
        "all grouped planning flows, including review and stale tab, created zero quests and zero shared messages")
      await runIsolatedStart(life, engine, bin)
      console.log(`${engine} · verified Plan first and Grand God at 360, 390 and 1440 px; fixture checks; isolated explicit Start`)
    } finally {
      await browser.close()
      await app.close()
    }
  }
  console.log("NOTE: touch is dispatched as real browser touch input on phone widths; keyboard resizes, suggestion shortcuts and dictation are simulated browser events/fixtures, not physical phone hardware evidence.")
})
