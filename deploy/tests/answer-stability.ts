/**
 * Repeatable browser regression verifying that an active answer stays steady across
 * live updates, insertions, reordering, quest transitions, unrelated removals,
 * remote resolution, and socket reconnects on Inbox, board, quest, and chat
 * at 360, 390, and 1440 px in Chromium and WebKit (when installed).
 *
 * Uses isolated throwaway storage via `startIchor` (page-kit.ts), real WebSocket
 * live feed updates via `app.ts.seed`, and simulated keyboard/composition events
 * (NOT physical-device iOS Safari keyboard, hardware mic dictation, or haptics).
 */
import assert from "node:assert/strict"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import type { Message, Quest, Question } from "../../src/types.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"
import { findWebKit, WebKitBrowser } from "../phone.ts"
import { checkSuggestedChat } from "./answer-suggestion-chat.ts"

const WIDTHS = [
  { width: 360, height: 740, mobile: true, label: "360px" },
  { width: 390, height: 844, mobile: true, label: "390px" },
  { width: 1440, height: 900, mobile: false, label: "1440px" },
] as const

const SHOTS = process.env.SHOTS

type EnginePage = {
  engine: "chromium" | "webkit"
  eval<T = unknown>(expr: string): Promise<T>
  waitFor(expr: string, label: string, ms?: number): Promise<void>
  setViewport(w: number, h: number, mobile: boolean): Promise<void>
  gotoHash(origin: string, hash: string): Promise<void>
  tap?(point: [number, number]): Promise<void>
  shot(name: string): Promise<void>
}

type Snapshot = {
  sameNode: boolean
  sameActive: boolean
  activeTag: string
  value: string
  selStart: number | null
  selEnd: number | null
  selDir: string | null
  choices: number
  detailsOpen: boolean
  rect: { left: number; top: number; width: number; height: number }
  scrollTop: number
  windowScrollY: number
  replyTarget?: string
}

function captureJs(cardSel: string, inputSel: string, scrollerSel: string, detailsSel?: string) {
  return `(() => {
    const card = document.querySelector(${JSON.stringify(cardSel)});
    const input = document.querySelector(${JSON.stringify(inputSel)});
    if (!card || !input) throw new Error("Missing card or input: " + ${JSON.stringify(cardSel)});
    const scroller = document.querySelector(${JSON.stringify(scrollerSel)}) || document.scrollingElement;
    const det = ${detailsSel ? `card.querySelector(${JSON.stringify(detailsSel)})` : "null"};
    const r = input.getBoundingClientRect();
    const replyEl = document.querySelector(".say .composer-reply");
    window.__ansSnapNode = input;
    window.__ansSnapActive = document.activeElement;
    return {
      sameNode: true,
      sameActive: document.activeElement === input,
      activeTag: document.activeElement?.tagName || "",
      value: input.value,
      selStart: input.selectionStart,
      selEnd: input.selectionEnd,
      selDir: input.selectionDirection,
      choices: card.querySelectorAll('[data-option-btn][aria-pressed="true"]').length,
      detailsOpen: det ? Boolean(det.open) : false,
      rect: { left: r.left, top: r.top, width: r.width, height: r.height },
      scrollTop: scroller ? scroller.scrollTop : 0,
      windowScrollY: window.scrollY,
      replyTarget: replyEl ? replyEl.textContent?.trim() || "present" : undefined,
    };
  })()`
}

function verifyJs(cardSel: string, inputSel: string, scrollerSel: string, detailsSel?: string) {
  return `(() => {
    const card = document.querySelector(${JSON.stringify(cardSel)});
    const input = document.querySelector(${JSON.stringify(inputSel)});
    if (!card || !input) throw new Error("Card or input disappeared: " + ${JSON.stringify(cardSel)});
    const scroller = document.querySelector(${JSON.stringify(scrollerSel)}) || document.scrollingElement;
    const det = ${detailsSel ? `card.querySelector(${JSON.stringify(detailsSel)})` : "null"};
    const r = input.getBoundingClientRect();
    const replyEl = document.querySelector(".say .composer-reply");
    return {
      sameNode: window.__ansSnapNode === input,
      sameActive: window.__ansSnapActive === document.activeElement,
      activeTag: document.activeElement?.tagName || "",
      value: input.value,
      selStart: input.selectionStart,
      selEnd: input.selectionEnd,
      selDir: input.selectionDirection,
      choices: card.querySelectorAll('[data-option-btn][aria-pressed="true"]').length,
      detailsOpen: det ? Boolean(det.open) : false,
      rect: { left: r.left, top: r.top, width: r.width, height: r.height },
      scrollTop: scroller ? scroller.scrollTop : 0,
      windowScrollY: window.scrollY,
      replyTarget: replyEl ? replyEl.textContent?.trim() || "present" : undefined,
    };
  })()`
}

function assertSteady(label: string, before: Snapshot, after: Snapshot, opts?: { checkReply?: boolean }) {
  assert.equal(after.sameNode, true, `${label}: input DOM node was replaced`)
  assert.equal(after.sameActive, true, `${label}: activeElement changed (${before.activeTag} -> ${after.activeTag})`)
  assert.equal(after.value, before.value, `${label}: draft text changed`)
  assert.equal(after.selStart, before.selStart, `${label}: selectionStart changed`)
  assert.equal(after.selEnd, before.selEnd, `${label}: selectionEnd changed`)
  assert.equal(after.selDir, before.selDir, `${label}: selectionDirection changed`)
  assert.equal(after.choices, before.choices, `${label}: selected multi-part choices changed`)
  assert.equal(after.detailsOpen, before.detailsOpen, `${label}: open <details> state changed`)
  assert.ok(Math.abs(after.rect.top - before.rect.top) <= 2, `${label}: editor top moved (${before.rect.top} -> ${after.rect.top})`)
  assert.ok(Math.abs(after.rect.left - before.rect.left) <= 2, `${label}: editor left moved (${before.rect.left} -> ${after.rect.left})`)
  assert.ok(Math.abs(after.rect.width - before.rect.width) <= 2, `${label}: editor width changed (${before.rect.width} -> ${after.rect.width})`)
  assert.ok(Math.abs(after.scrollTop - before.scrollTop) <= 2, `${label}: scrollTop jumped (${before.scrollTop} -> ${after.scrollTop})`)
  assert.ok(Math.abs(after.windowScrollY - before.windowScrollY) <= 2, `${label}: window.scrollY jumped (${before.windowScrollY} -> ${after.windowScrollY})`)
  if (opts?.checkReply) {
    assert.equal(after.replyTarget, before.replyTarget, `${label}: Composer reply target changed`)
  }
}

async function simulateInputAndComposition(page: EnginePage, inputSel: string, text: string, selStart: number, selEnd: number, selDir: "forward" | "backward") {
  // usePageGlide moves the board in the side pane and other pages in main.
  await page.waitFor('[...document.querySelectorAll(".app > main, .app > aside")].every(pane => !pane.getAnimations().some(a => a.effect?.getKeyframes().some(frame => frame.translate)))', `Page slide finished before answering ${inputSel}`)
  await page.eval(`(() => {
    const el = document.querySelector(${JSON.stringify(inputSel)});
    if (!el) throw new Error("Missing input: " + ${JSON.stringify(inputSel)});
    el.focus();
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set;
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    el.dispatchEvent(new CompositionEvent("compositionupdate", { bubbles: true, data: ${JSON.stringify(text)} }));
    setter.call(el, ${JSON.stringify(text)});
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertCompositionText", data: ${JSON.stringify(text)} }));
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: ${JSON.stringify(text)} }));
    el.setSelectionRange(${selStart}, ${selEnd}, ${JSON.stringify(selDir)});
    if (document.activeElement !== el || el.value !== ${JSON.stringify(text)}) throw new Error("Answer editor was not ready");
  })()`)
}

const suggestion = { text: "Keep the headings.", why: "They make notes easier to scan." }

function makeSeed(now: number, tag: string) {
  const project = {
    id: `proj-${tag}`,
    name: `Atlas ${tag}`,
    url: "https://example.invalid/ichor.git",
    branch: "main",
    rule: "any",
    servers: [],
    models: { god: "", leader: "", party: "", judge: "", helper: "" },
    push: "ask" as const,
  }
  const multiQ: Question = {
    id: `q-multi-${tag}`,
    n: 1,
    who: "leader",
    thread: `t-multi-${tag}`,
    server: "test",
    at: now - 120_000,
    kind: "asked",
    about: "other",
    state: "open",
    parts: [
      { text: "Which layout fits best?", choices: ["Compact", "Spacious"], recommended: "Compact" },
      { text: "Which checks should stay enabled?", choices: ["Smoke", "Phone", "WebKit"], multi: true },
      { text: "Any constraint to keep?", choices: [], suggestion },
    ],
  }
  const otherQ: Question = {
    id: `q-other-${tag}`,
    n: 2,
    who: "task",
    task: 1,
    thread: `t-other-${tag}`,
    server: "test",
    at: now - 90_000,
    kind: "asked",
    about: "other",
    state: "open",
    parts: [{ text: "Which color token?", choices: ["Amber", "Blue"] }],
  }
  const protectedQs: Question[] = ["Approve this plan?", "Spend ten dollars?", "Delete the notes?", "Grant access?", "Paste the API key."].map((text, i) => ({
    ...multiQ, id: `protected-${tag}-${i}`, n: 3 + i, thread: `risk-${tag}-${i}`,
    secret: i === 4, parts: [{ text, choices: [], suggestion }],
  }))
  const mainQuest: Quest = {
    id: `quest-main-${tag}`,
    n: 12,
    project: project.id,
    round: 1,
    state: "working",
    at: now - 200_000,
    title: "Keep answers steady",
    goal: "Never interrupt an active answer",
    questions: [multiQ, otherQ, ...protectedQs],
  }
  const helpQuest: Quest = {
    id: `quest-help-${tag}`,
    n: 11,
    project: project.id,
    round: 1,
    state: "stuck",
    at: now - 180_000,
    title: "Retry stalled build",
    goal: "Recover stalled quest safely",
    why: "Timed out before finishing verification.",
    help: {
      n: 1,
      total: 1,
      state: "asked",
      reasons: [],
      question: "Retry?",
    },
  }
  const askMsg: Message = {
    id: `msg-ask-${tag}`,
    project: project.id,
    from: "god",
    asks: true,
    at: now - 40_000,
    text: "Which branch should I watch for updates?",
    answers: ["main", "beta"],
  }
  const qMsg: Message = {
    id: `msg-q-${tag}`,
    project: project.id,
    from: "god",
    asks: true,
    quest: mainQuest.id,
    question: multiQ.id,
    at: now - 50_000,
    text: multiQ.parts[0]!.text,
  }
  const normalMsg: Message = {
    id: `msg-chat-${tag}`,
    project: project.id,
    from: "god",
    at: now - 30_000,
    text: "Background progress note before live updates.",
  }
  return { project, multiQ, otherQ, protectedQs, mainQuest, helpQuest, askMsg, qMsg, normalMsg }
}

async function runStorm(
  app: Awaited<ReturnType<typeof startIchor>>,
  seed: ReturnType<typeof makeSeed>,
  round: number,
  opts?: { resolveOther?: boolean; resolveTarget?: boolean },
) {
  const ts = Date.now()
  // Insert a new incoming decision quest (causes mixed/filter flip potential in Inbox).
  app.ts.seed("quest", {
    id: `quest-in-${seed.project.id}-${round}`,
    n: 100 + round,
    project: seed.project.id,
    round: 1,
    state: "asking",
    at: ts - 500_000 - round * 1000,
    title: `Incoming plan ${round}`,
    goal: `Plan inserted during round ${round}`,
    plan: { summary: "Incoming plan", tests: ["check"], assumed: [], risks: [] },
  })
  // Insert an incoming God message (causes chat stream growth).
  app.ts.seed("message", {
    id: `msg-live-${seed.project.id}-${round}`,
    project: seed.project.id,
    from: "god",
    asks: round % 2 === 0,
    at: ts + round,
    text: `Live update ${round} arriving while answering.`,
    ...(round % 2 === 0 ? { answers: ["Later", "Now"] } : {}),
  })
  // Reorder/transition an unrelated quest.
  const currentOther = app.ts.get<Quest>("quest", seed.helpQuest.id)
  if (currentOther) {
    app.ts.seed("quest", {
      ...currentOther,
      at: ts - 400_000 - round * 500,
      why: `Updated reason ${round}`,
    })
  }
  if (opts?.resolveOther) {
    const main = app.ts.get<Quest>("quest", seed.mainQuest.id)
    if (main?.questions) {
      app.ts.seed("quest", {
        ...main,
        questions: main.questions.map(q => q.id === seed.otherQ.id
          ? { ...q, state: "answered", by: "owner", answer: "Amber", ended: ts }
          : q),
      })
    }
  }
  if (opts?.resolveTarget) {
    const main = app.ts.get<Quest>("quest", seed.mainQuest.id)
    if (main?.questions) {
      app.ts.seed("quest", {
        ...main,
        questions: main.questions.map(q => q.id === seed.multiQ.id
          ? { ...q, state: "answered", by: "owner", answer: "1. Spacious\n2. Smoke\n3. Remote", ended: ts }
          : q),
      })
    }
  }
  await Bun.sleep(150)
}

export type AnswerSuggestionChatContext = {
  page: EnginePage
  app: Parameters<typeof runStorm>[0]
  seed: ReturnType<typeof makeSeed>
  vp: (typeof WIDTHS)[number]
  origin: string
}

const el = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`

async function showInbox(page: EnginePage, origin: string, entry: string) {
  await page.gotoHash(origin, "inbox/" + entry)
  await page.waitFor(`!!${el(`.ib-item[data-entry="${entry}"]`)}`, "Inbox entry " + entry)
  // Earlier widths and engines can leave enough open questions to paginate the Inbox.
  await page.eval('document.querySelector(".ib-list > .ib-more")?.click()')
}

async function checkProtected(page: EnginePage, scope: string, questions: Question[], label: string) {
  for (const question of questions) {
    const card = el(`${scope} [data-question="${question.id}"]`)
    await page.waitFor(`!!${card}`, `${label} protected question ${question.id}`)
    assert.equal(await page.eval(`${card}.textContent.includes("Use suggestion") || ${card}.textContent.includes("${suggestion.text}")`), false, label)
    assert.ok(await page.eval(`!!${card}.querySelector("${question.secret ? ".gask-settings-link" : "textarea"}")`), label)
  }
}

// Drive the shortcut advertised to assistive technology, including while composing.
async function insert(page: EnginePage, card: string, input: string, mode: "tap" | "key", label: string) {
  const field = el(input)
  const button = `Array.from(${el(card)}.querySelectorAll("button")).find(b => b.textContent.includes("Use suggestion"))`
  await page.waitFor(`${button} && !${button}.disabled`, `${label} enabled suggestion`)
  const draft = await page.eval<string>(`${field}.value`)
  const shortcut = `(() => {
    const b = ${button};
    const chord = b.closest("[aria-keyshortcuts]")?.getAttribute("aria-keyshortcuts")?.split(" ")[0];
    if (!chord) throw Error("Missing accessible shortcut");
    const keys = chord.split("+"), key = keys.pop();
    const letter = /^[a-z]$/i.test(key);
    return { bubbles: true, cancelable: true, key: key === "Space" ? " " : letter ? key.toLowerCase() : key,
      code: letter ? "Key" + key.toUpperCase() : key,
      ctrlKey: keys.includes("Control"), metaKey: keys.includes("Meta"),
      altKey: keys.includes("Alt"), shiftKey: keys.includes("Shift") };
  })()`
  await page.eval(`(() => {
    const field = ${field}, b = ${button}, options = ${shortcut};
    if (!${el(card)}.textContent.includes("${suggestion.text}") || !${el(card)}.textContent.includes("${suggestion.why}"))
      throw Error("Missing answer or reason");
    window.__suggestField = field;
    for (const key of [" ", "j", "k"]) {
      if (!field.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })))
        throw Error("Ordinary typing intercepted");
    }
    field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    field.dispatchEvent(new KeyboardEvent("keydown", { ...options, isComposing: true }));
    b.click();
    field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  })()`)
  assert.equal(await page.eval(`${field}.value`), draft, `${label} composition`)
  if (mode === "key") {
    assert.equal(await page.eval(`${field}.dispatchEvent(new KeyboardEvent("keydown", ${shortcut}))`), false, label)
  } else {
    const point = await page.eval<[number, number]>(`(() => {
      const b = ${button};
      b.scrollIntoView({ block: "center", behavior: "instant" });
      const {x, y, height, width} = b.getBoundingClientRect();
      const point = [x + width / 2, y + height / 2];
      if (height < 44 || width < 44 || !b.contains(document.elementFromPoint(...point))) throw Error("Unreachable suggestion");
      return point;
    })()`)
    if (page.tap) await page.tap(point)
    else await page.eval(`(() => {
      const b = ${button};
      for (const type of ["pointerdown", "pointerup"])
        b.dispatchEvent(new PointerEvent(type, { pointerType: "touch", isPrimary: true, bubbles: true }));
      b.click();
    })()`)
  }
  const clear = `Array.from(${el(card)}.querySelectorAll("button")).find(b => b.textContent.includes("Clear suggestion"))`
  await page.waitFor(`${field}.value.includes("${suggestion.text}") && !${button} && ${clear}?.disabled === false`, `${label} inserted once`)
  const value = await page.eval<string>(`${field}.value`)
  assert.ok(value.startsWith(draft) && value.endsWith(suggestion.text), `${label} existing draft`)
  assert.equal(value.split(suggestion.text).length, 2, label)
  assert.ok(await page.eval(`window.__suggestField === ${field} && document.activeElement === ${field} &&
    ${field}.selectionStart === ${value.length - suggestion.text.length} && ${field}.selectionEnd === ${value.length}`), `${label} selected only inserted words`)
  return value
}

async function runMatrixForEngine(
  engine: "chromium" | "webkit",
  page: EnginePage,
  app: Awaited<ReturnType<typeof startIchor>>,
  seed: ReturnType<typeof makeSeed>,
) {
  const { origin } = new URL(app.url)
  const qCard = `[data-question="${seed.multiQ.id}"]`
  const qInput = `${qCard} .gask-part-input`
  const helpCard = ".help-answer"
  const helpInput = `${helpCard} textarea`

  for (const vp of WIDTHS) {
    const label = `[${engine} ${vp.label}]`
    await page.setViewport(vp.width, vp.height, vp.mobile)

    const written = (surface: string, n: number): Question => ({
      ...seed.multiQ, id: `${surface}-${engine}-${vp.width}`, n, thread: `${surface}-${vp.width}`,
      parts: [{ text: "How should the notes look?", choices: [], suggestion }],
    })
    const board = written("board", 8)
    const quest = written("quest", 9)
    const current = () => app.ts.get<Quest>("quest", seed.mainQuest.id)!
    const stored = (id: string) => current().questions?.find(q => q.id === id)
    app.ts.seed("quest", { ...current(), questions: [...current().questions!.filter(q => q.n < 8), board, quest] })

    // 1. INBOX: multi-part selections, simulated composition/dictation, live storm, unrelated removal, reconnect
    await showInbox(page, origin, seed.multiQ.id)
    await page.waitFor(`document.querySelector(${JSON.stringify(qInput)}) &&
      document.querySelector(".app > main")?.getAnimations().length === 0`, `${label} Inbox question input`)
    await checkProtected(page, ".ib-page", seed.protectedQs, label)
    // Each tap must reach a visible choice. Later widths can restore saved picks.
    for (const part of [1, 2]) {
      const choice = `document.querySelector(${JSON.stringify(`${qCard} .gask-part:nth-child(${part}) [data-option-btn]`)})`
      await page.eval(`${choice}.scrollIntoView({ block: "center", behavior: "instant" })`)
      await page.waitFor(`(() => {
        const button = ${choice}
        const { x, y, width, height } = button.getBoundingClientRect()
        return !button.disabled && width >= 44 && height >= 44 &&
          button.contains(document.elementFromPoint(x + width / 2, y + height / 2))
      })()`, `${label} Inbox part ${part} tappable`)
      await page.eval(`if (${choice}.getAttribute("aria-pressed") === "false") ${choice}.click()`)
      await page.waitFor(`${choice}.getAttribute("aria-pressed") === "true"`, `${label} Inbox part ${part} selected`)
    }
    await simulateInputAndComposition(page, qInput, "Keep focus steady while live updates arrive", 5, 19, "backward")
    const draft = await insert(page, qCard, qInput, "tap", label + " Inbox")
    assert.ok(await page.eval(`!!${el(qCard + " .gask-recommended")}`), label)
    assert.equal(stored(seed.multiQ.id)?.state, "open", label)
    await simulateInputAndComposition(page, qInput, draft, 5, 19, "backward")
    await page.waitFor(`document.querySelector(${JSON.stringify(qCard)})?.querySelectorAll('[data-option-btn][aria-pressed="true"]').length === 2`, `${label} Inbox choices selected`)
    const beforeInbox = await page.eval<Snapshot>(captureJs(qCard, qInput, ".ib-page"))
    if (vp.mobile) assert.ok(beforeInbox.scrollTop > 0, `${label} Inbox must be scrolled before testing reconnect`)
    if (SHOTS && engine === "chromium" && vp.width === 390) {
      await page.shot(join(SHOTS, "answer-stability-inbox-before-390.png"))
    }
    await runStorm(app, seed, vp.width + 1, { resolveOther: vp.width === 390 })
    assertSteady(`${label} Inbox live updates`, beforeInbox, await page.eval<Snapshot>(verifyJs(qCard, qInput, ".ib-page")))
    // The outage bar takes its own row until a fresh socket snapshot arrives.
    // Observe both transitions before comparing the two connected layouts.
    const offline = JSON.stringify(`${qCard} [data-answer-offline]`)
    await page.eval('window.dispatchEvent(new Event("offline"))')
    await page.waitFor(`!!document.querySelector(".gt-connection") && !!document.querySelector(${offline}) &&
      ${el(qCard + ' [aria-label="Send all answers"]')}?.disabled === true`, `${label} Inbox offline`)
    await page.eval('window.dispatchEvent(new Event("online"))')
    await page.waitFor(`!document.querySelector(".gt-connection") && !document.querySelector(${offline}) &&
      ${el(qCard + ' [aria-label="Send all answers"]')}?.disabled === false`, `${label} Inbox reconnected`, 20_000)
    const afterInbox = await page.eval<Snapshot>(verifyJs(qCard, qInput, ".ib-page"))
    assertSteady(`${label} Inbox`, beforeInbox, afterInbox)
    if (SHOTS && engine === "chromium" && vp.width === 390) {
      await page.shot(join(SHOTS, "answer-stability-inbox-after-390.png"))
    }
    console.log(`ok ${label} Inbox steady (same node, focus, sel ${afterInbox.selStart}-${afterInbox.selEnd} ${afterInbox.selDir}, choices=${afterInbox.choices}, scrollTop=${afterInbox.scrollTop})`)

    // 2. Open the same question from its quest, with the Inbox draft and choices.
    await page.gotoHash(origin, `w/${seed.project.id}/quest/${seed.mainQuest.id}`)
    const card = ".gq-scroll " + qCard, input = ".gq-scroll " + qInput
    await page.waitFor(`!!${el(input)}`, label + " quest question")
    await checkProtected(page, ".gq-scroll", seed.protectedQs, label)
    assert.equal(await page.eval(`${el(input)}.value`), draft, label + " cross-view draft")
    await simulateInputAndComposition(page, input, "On the quest.", 0, 4, "forward")
    const editedDraft = await insert(page, card, input, "key", label + " quest")
    await simulateInputAndComposition(page, input, editedDraft, 0, 10, "forward")
    const beforeQuestEdit = await page.eval<Snapshot>(captureJs(card, input, ".gq-scroll"))
    assert.equal(beforeQuestEdit.choices, 2, label + " cross-view choices")
    await runStorm(app, seed, vp.width + 2)
    assertSteady(label + " quest question", beforeQuestEdit, await page.eval<Snapshot>(verifyJs(card, input, ".gq-scroll")))

    // 3. BOARD: edit in the expanded quest row, then explicitly send the edited draft.
    await page.gotoHash(origin, `w/${seed.project.id}/board`)
    await page.waitFor(`!!document.querySelector(".board-quests")`, `${label} Board loaded`)
    const boardCard = `.board-quests .gb-questions [data-question="${board.id}"]`
    const boardInput = boardCard + " textarea"
    await page.waitFor(`!!${el(boardInput)}`, label + " board answer")
    await checkProtected(page, ".board-quests", seed.protectedQs, label)
    // WebKit can focus an offscreen field while rows above it still use their
    // estimated heights. Reach the editor the way a person would before typing.
    await page.eval(`${el(boardInput)}.scrollIntoView({ block: "center", behavior: "instant" })`)
    await page.waitFor(`(() => {
      const field = ${el(boardInput)}
      const { x, y, width, height } = field.getBoundingClientRect()
      return document.elementFromPoint(x + width / 2, y + height / 2) === field
    })()`, label + " board editor reachable")
    await simulateInputAndComposition(page, boardInput, "Note. ".repeat(3333), 0, 3, "forward")
    assert.ok(await page.eval(`Array.from(${el(boardCard)}.querySelectorAll("button")).some(b => b.textContent.includes("Use suggestion") && b.disabled)`), label + " over limit")
    await simulateInputAndComposition(page, boardInput, "For this week.", 2, 7, "forward")
    const edited = (await insert(page, boardCard, boardInput, "key", label + " board")) + " Add dates."
    await simulateInputAndComposition(page, boardInput, edited, 1, 8, "backward")
    const beforeBoard = await page.eval<Snapshot>(captureJs(boardCard, boardInput, ".gb-panel"))
    assert.ok(beforeBoard.scrollTop > 0 && beforeBoard.rect.top >= 0 && beforeBoard.rect.top + beforeBoard.rect.height <= vp.height,
      label + " board editor visible before live updates")
    await runStorm(app, seed, vp.width + 3)
    assertSteady(label + " board", beforeBoard, await page.eval<Snapshot>(verifyJs(boardCard, boardInput, ".gb-panel")))
    assert.equal(stored(board.id)?.state, "open", label + " insertion must not send")
    await page.eval(`${el(boardCard + ' button[type="submit"]')}.click()`)
    await page.waitFor(`!!${el(boardCard + " .gask-answered")}`, label + " board acknowledged")
    assert.equal(stored(board.id)?.by, "owner", label)
    assert.equal(stored(board.id)?.answer, edited, label)
    console.log(`ok ${label} Board survived live storm and stored only the edited answer`)

    // Resolve a different written answer remotely while the quest page still holds the editor.
    await page.gotoHash(origin, `w/${seed.project.id}/quest/${seed.mainQuest.id}`)
    const questCard = `.gq-scroll [data-question="${quest.id}"]`
    const questInput = questCard + " textarea"
    await page.waitFor(`!!${el(questInput)}`, label + " quest answer")
    await checkProtected(page, ".gq-scroll", seed.protectedQs, label)
    await simulateInputAndComposition(page, questInput, "My notes.", 1, 4, "forward")
    const local = await insert(page, questCard, questInput, "tap", label + " quest")
    // Remove the suggestion so duplicate detection cannot mask a stale control.
    await simulateInputAndComposition(page, questInput, local.replace(suggestion.text, "Use shorter headings."), 2, 6, "backward")
    const beforeRemote = await page.eval<Snapshot>(captureJs(questCard, questInput, ".gq-scroll"))
    app.ts.seed("quest", { ...current(), questions: current().questions!.map(q => q.id !== quest.id ? q :
      { ...q, state: "answered", answer: "Remote notes", by: "owner", ended: Date.now() }) })
    await page.waitFor(`${el(questCard + " .gask-status")}?.textContent.includes("changed or closed")`, label + " quest stale")
    await page.eval(`(() => {
      const card = ${el(questCard)};
      const use = Array.from(card.querySelectorAll("button")).find(b => b.textContent.includes("Use suggestion"));
      const send = card.querySelector('button[type="submit"]');
      if (!use?.disabled || !send.disabled) throw Error("Stale actions enabled");
      use.click();
      send.click();
    })()`)
    assertSteady(label + " remote", beforeRemote, await page.eval<Snapshot>(verifyJs(questCard, questInput, ".gq-scroll")))
    assert.equal(stored(quest.id)?.answer, "Remote notes", label)

    // 4. QUEST page: open HelpAnswer details ("Write a different answer"), type/compose, run storm
    await page.gotoHash(origin, `w/${seed.project.id}/quest/${seed.helpQuest.id}`)
    await page.waitFor(`!!document.querySelector(${JSON.stringify(helpCard)})`, `${label} Quest help answer`)
    await page.eval(`(() => {
      const det = document.querySelector(".help-answer details");
      if (det && !det.open) det.querySelector("summary")?.click();
    })()`)
    await page.waitFor(`!!document.querySelector(${JSON.stringify(helpInput)})`, `${label} Quest help textarea`)
    await simulateInputAndComposition(page, helpInput, "Try again with clean cache", 4, 15, "forward")
    const beforeQuest = await page.eval<Snapshot>(captureJs(helpCard, helpInput, ".gq-scroll", "details"))
    await runStorm(app, seed, vp.width + 4)
    const afterQuest = await page.eval<Snapshot>(verifyJs(helpCard, helpInput, ".gq-scroll", "details"))
    assertSteady(`${label} Quest help`, beforeQuest, afterQuest)
    console.log(`ok ${label} Quest help steady (details open=${afterQuest.detailsOpen})`)

    // 5. CHAT: Composer reply targeting a God question retains reply target during simulated dictation & incoming messages
    await page.gotoHash(origin, `w/${seed.project.id}/chat`)
    await page.waitFor(`!!document.querySelector(".say textarea")`, `${label} Chat composer`)
    // Choice questions have an inline card. Use the message's Reply shortcut
    // and verify the exact target instead of clicking the first unrelated banner.
    const ask = el(`.gchat-item[data-msg="${seed.askMsg.id}"]`)
    await page.waitFor(`${ask}?.querySelectorAll("[data-option-btn]").length === 2`, `${label} God choices`)
    await page.eval(`${ask}.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true, cancelable: true }))`)
    await page.waitFor(`document.querySelector(".say .composer-reply-text")?.textContent === ${JSON.stringify(seed.askMsg.text)}`, `${label} Reply target`)
    await simulateInputAndComposition(page, ".say textarea", "Answer main branch", 7, 11, "forward")
    const beforeChat = await page.eval<Snapshot>(captureJs(".say", ".say textarea", ".chat"))
    await runStorm(app, seed, vp.width + 5)
    const afterChat = await page.eval<Snapshot>(verifyJs(".say", ".say textarea", ".chat"))
    assertSteady(`${label} Chat composer reply`, beforeChat, afterChat, { checkReply: true })
    console.log(`ok ${label} Chat composer reply steady (target retained, scrollTop=${afterChat.scrollTop})`)
    await checkSuggestedChat({ page, app, seed, vp, origin })

    const god: Message = {
      ...seed.askMsg, id: `written-${engine}-${vp.width}`, at: Date.now(),
      text: "How should the notes look?", answers: undefined, suggestion,
    }
    const risk = { ...god, id: god.id + "-risk", text: "Approve this plan?" }
    app.ts.seed("message", god)
    app.ts.seed("message", risk)
    await showInbox(page, origin, risk.id)
    const godCard = `.ib-page [data-question="god:${god.id}"]`
    const godInput = godCard + " textarea"
    const riskCard = el(`.ib-page [data-question="god:${risk.id}"]`)
    await page.waitFor(`!!${el(godInput)} && !!${riskCard}`, label + " God questions")
    assert.equal(await page.eval(`${riskCard}.textContent.includes("Use suggestion")`), false, label)
    await simulateInputAndComposition(page, godInput, "My outline.", 1, 5, "forward")
    const reply = (await insert(page, godCard, godInput, "key", label + " God")) + " Group by week."
    await simulateInputAndComposition(page, godInput, reply, 3, 6, "forward")
    const replies = () => app.ts.docs<Message>("message").filter(m => m.from === "you" && m.re?.message === god.id)
    assert.equal(replies().length, 0, label)
    await page.eval(`${el(godCard + ' button[type="submit"]')}.click()`)
    for (let i = 0; i < 100 && !replies().length; i++) await Bun.sleep(40)
    assert.deepEqual(replies().map(m => m.text), [reply], label + " edited God reply")
    await page.waitFor(`!${el(godCard)}`, label + " God reply acknowledged")
    console.log(`ok ${label} written suggestions, protected omissions, reconnect, remote refusal and edited God reply`)
  }

  // 6. Remote resolution & stale-answer refusal + draft preservation check
  await showInbox(page, origin, seed.multiQ.id)
  await page.waitFor(`!!document.querySelector(${JSON.stringify(qInput)})`, `[${engine}] Remote resolution setup`)
  await simulateInputAndComposition(page, qInput, "Draft kept across remote resolution", 0, 5, "forward")
  await runStorm(app, seed, 999, { resolveTarget: true })
  await page.waitFor(`document.querySelector(${JSON.stringify(qCard + " .gask-status")})?.textContent.includes("changed or closed")`, `[${engine}] Stale answer warning`)
  assert.equal(await page.eval(`document.querySelector(${JSON.stringify(qCard + ' [aria-label="Send all answers"]')})?.disabled`), true, `[${engine}] Stale answer must be disabled`)
  const stillKept = await page.eval<string>(`document.querySelector(${JSON.stringify(qInput)})?.value || sessionStorage.getItem("ichor:qparts:${seed.multiQ.id}") || ""`)
  assert.ok(stillKept.includes("Draft kept across remote resolution"), `[${engine}] Draft was silently discarded on remote resolution`)
  // Check that the other device’s answer is still stored.
  const storedAfterRemote = app.ts.get<Quest>("quest", seed.mainQuest.id)?.questions?.find(q => q.id === seed.multiQ.id)
  assert.equal(storedAfterRemote?.state, "answered", `[${engine}] Remote resolution persisted`)
  assert.equal(storedAfterRemote?.answer, "1. Spacious\n2. Smoke\n3. Remote", `[${engine}] Remote resolution was not overwritten`)
  console.log(`ok [${engine}] Draft preserved and remote resolution protected against stale overwrite`)
}

const chromium = findChromium()
const wk = findWebKit()
if (!chromium) console.log("info [chromium] skipped (unavailable)")
if (!wk.bin) console.log(`info [webkit] skipped (unavailable: ${wk.why})`)
if (!chromium && !wk.bin) process.exit(0)

if (SHOTS) mkdirSync(SHOTS, { recursive: true })

console.log("NOTE: Speech composition (CompositionEvent/insertCompositionText), WebKit touch pointers, keyboard focus/selection, and viewport sizes are SIMULATED in headless engines. Physical iOS Safari keyboard, hardware microphone dictation, and touch haptics are NOT verified by this script.")

// Fresh proof trees without a lockfile skip package setup. The browser build
// needs local packages, including the diff worker loaded directly from disk.
const root = join(import.meta.dir, "../..")
if (process.env.ICHOR_PROOF && !existsSync(join(root, "node_modules/react/package.json"))) {
  const setup = Bun.spawnSync([process.execPath, "install", "--no-save", "--ignore-scripts"], {
    cwd: root, stdout: "inherit", stderr: "inherit",
  })
  assert.equal(setup.exitCode, 0, "Could not prepare browser dependencies")
}

const seed = makeSeed(Date.now(), "stab")
const app = await startIchor({
  docs: [
    { kind: "project", id: seed.project.id, doc: seed.project },
    { kind: "quest", id: seed.mainQuest.id, doc: seed.mainQuest },
    { kind: "quest", id: seed.helpQuest.id, doc: seed.helpQuest },
    { kind: "message", id: seed.qMsg.id, doc: seed.qMsg },
    { kind: "message", id: seed.askMsg.id, doc: seed.askMsg },
    { kind: "message", id: seed.normalMsg.id, doc: seed.normalMsg },
  ],
})

try {
  if (chromium) await withPage({ viewport: "phone" }, async (rawPage: Page) => {
    await app.signIn(rawPage, "inbox")
    const page: EnginePage = {
      engine: "chromium",
      eval: <T>(expr: string) => rawPage.eval<T>(expr),
      waitFor: (expr, label, ms) => rawPage.waitFor(expr, { label, timeout: ms }).then(() => undefined),
      setViewport: (width, height, mobile) => rawPage.setViewport({ width, height, mobile, touch: true }),
      tap: point => rawPage.tap(point),
      gotoHash: async (origin, hash) => {
        await rawPage.eval(`location.hash = ${JSON.stringify(hash)};`)
        await Bun.sleep(100)
        if (!(await rawPage.eval<boolean>(`location.origin === ${JSON.stringify(origin)}`))) {
          await rawPage.goto(`${origin}/#${hash}`)
        }
      },
      shot: name => rawPage.shot(name),
    }
    await runMatrixForEngine("chromium", page, app, seed)
  })

  if (wk.bin) {
    const wkSeed = makeSeed(Date.now(), "wk")
    app.ts.seed("project", wkSeed.project)
    app.ts.seed("quest", wkSeed.mainQuest)
    app.ts.seed("quest", wkSeed.helpQuest)
    app.ts.seed("message", wkSeed.qMsg)
    app.ts.seed("message", wkSeed.askMsg)
    app.ts.seed("message", wkSeed.normalMsg)
    const browser = await WebKitBrowser.launch(wk.bin)
    try {
      const rawWk = await browser.newPage()
      const login = await fetch(`${app.url}/open/${app.key}`, { redirect: "manual" })
      const cookie = login.headers.getSetCookie().find(c => c.startsWith("ichor="))
      if (!cookie) throw new Error(`WebKit sign-in failed (HTTP ${login.status})`)
      const { origin } = new URL(app.url)
      await rawWk.setCookie("ichor", cookie.slice("ichor=".length).split(";")[0]!, origin)
      await rawWk.setViewport(WIDTHS[0].width, WIDTHS[0].height, "dark", false, true)
      await rawWk.navigate(`${origin}/#inbox`)
      const page: EnginePage = {
        engine: "webkit",
        eval: <T>(expr: string) => rawWk.eval<T>(expr),
        waitFor: (expr, label, ms) => rawWk.waitFor(expr, label, ms),
        setViewport: (width, height, mobile) => rawWk.setViewport(width, height, "dark", false, mobile),
        gotoHash: async (_origin, hash) => {
          await rawWk.eval(`location.hash = ${JSON.stringify(hash)};`)
          await Bun.sleep(100)
        },
        shot: async () => {},
      }
      await runMatrixForEngine("webkit", page, app, wkSeed)
      await rawWk.close()
    } finally {
      await browser.close()
    }
  }
} finally {
  await app.close()
}
console.log("answer-stability: all active answer stability checks passed.")
