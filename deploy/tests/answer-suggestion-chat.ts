import assert from "node:assert/strict"
import type { Message, Question, Quest } from "../../src/types.ts"
import type { AnswerSuggestionChatContext } from "./answer-stability.ts"

export async function checkSuggestedChat({ page, app, seed, vp, origin }: AnswerSuggestionChatContext): Promise<void> {
  const tag = `${page.engine}-${vp.width}`
  const project = { ...seed.project, id: `written-${tag}`, name: `Written ${tag}` }
  const at = Date.now() - 5000
  const part = { text: "Which headings fit the report?", choices: [], suggestion: { text: "Use short headings." } }
  const question: Question = { ...seed.multiQ, id: `heading-${tag}`, thread: `thread-${tag}`, at, parts: [part] }
  const quest: Quest = { ...seed.mainQuest, project: project.id, id: `report-${tag}`, questions: [question], at }
  const god: Message = {
    id: `format-${tag}`, project: project.id, from: "god", asks: true, at: at + 1,
    text: "Which format fits the report?", suggestion: { text: "Use Markdown.", why: "It keeps the headings." },
  }
  const protectedAsk: Message = { ...god, id: `risk-${tag}`, text: "Delete the report?", at: at + 2 }
  const linked: Message = { ...god, id: `linked-${tag}`, quest: quest.id, question: question.id,
    text: part.text, suggestion: undefined, at: at + 3 }
  const scoped: Message = { ...god, id: `outline-${tag}`, questChat: quest.id, ownerOnly: true, at: at + 4,
    text: "How should the outline start?", suggestion: { text: "Start with the findings." } }
  app.ts.seed("project", project)
  app.ts.seed("quest", quest)
  for (const m of [god, protectedAsk, linked, scoped]) app.ts.seed("message", m)

  const workspace = `w/${project.id}/chat`
  const field = 'document.querySelector(".say textarea")'
  const button = `[...document.querySelectorAll(".say button")].find(b => b.textContent.includes("Use suggestion"))`
  const row = (m: Message) => `document.querySelector('[data-msg="${m.id}"]')`
  const wait = (expr: string, label: string) => page.waitFor(expr, `${tag} ${label}`)
  const ready = () => wait(`${button}?.disabled === false`, "suggestion ready")
  const replies = () => app.ts.docs<Message>("message").filter(m => m.project === project.id && m.from === "you")
  async function target(m: Message) {
    await wait(`!!${row(m)}`, m.id)
    if (m.question) {
      await page.eval(`${row(m)}.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true, cancelable: true }))`)
    } else {
      await wait(`!!${row(m)}.querySelector(".gchat-ask-reply")`, "Reply")
      await page.eval(`${row(m)}.querySelector(".gchat-ask-reply").click()`)
    }
    await wait(`document.querySelector(".say .composer-reply-text")?.textContent === ${JSON.stringify(m.text)}`, "reply target")
  }
  async function write(text: string) {
    await page.eval(`(() => {
      const t = ${field}
      t.focus()
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(t, ${JSON.stringify(text)})
      t.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }))
    })()`)
    await wait(`${field}.value === ${JSON.stringify(text)}`, "manual edit")
  }
  const key = (init = 'key: ">", code: "Period", ctrlKey: true, shiftKey: true') =>
    page.eval<boolean>(`${field}.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ${init} }))`)
  const blocked = async (why: string) => {
    const before = await page.eval<string>(`${field}.value`)
    assert.equal(await key(), true, `${tag} ${why} shortcut consumed`)
    await page.eval(`${button}?.click()`)
    assert.equal(await page.eval(`${field}.value`), before, `${tag} ${why} changed draft`)
  }
  async function send(text: string, m: Message) {
    assert.equal(await page.eval(`${field}.value`), text)
    assert.ok(!replies().some(r => r.re?.message === m.id))
    await page.eval('document.querySelector(".say .send").click()')
    for (let i = 0; i < 100 && !replies().some(r => r.re?.message === m.id); i++) await Bun.sleep(50)
    const received = replies().filter(r => r.re?.message === m.id)
    assert.deepEqual(received.map(r => [r.text, r.questChat]), [[text, m.questChat]])
    await wait(`!!${row(received[0]!)}`, "edited reply")
  }

  await page.gotoHash(origin, "inbox")
  await wait('!!document.querySelector(".ib-page")', "left previous editor")
  // The throwaway server has no speech service. Advertise dictation on one
  // real reconnect, then hold microphone permission open without using hardware.
  await page.eval(`(() => {
    const Socket = window.WebSocket
    window.dispatchEvent(new Event("offline"))
    window.WebSocket = class extends Socket {
      constructor(...args) {
        super(...args)
        this.addEventListener("message", e => {
          const frame = JSON.parse(e.data)
          if ("hello" in frame) Object.defineProperty(e, "data", { value: JSON.stringify({ ...frame, speech: true }) })
        }, { once: true })
      }
    }
    try { window.dispatchEvent(new Event("online")) } finally { window.WebSocket = Socket }
  })()`)
  await page.gotoHash(origin, workspace)
  await wait(`!!${row(god)} && !!document.querySelector('.say [aria-label="Dictate"]')`, "workspace and dictation")
  await wait('document.querySelector(".app > main")?.getAnimations().length === 0', "chat slide finished")
  assert.equal(await page.eval(`!!${row(scoped)} || !!${button}`), false)
  await target(protectedAsk)
  assert.equal(await page.eval(`!!${button}`), false)
  await blocked("protected")
  await write("Keep tables.")
  await target(god)
  await ready()
  assert.ok(await page.eval('document.querySelector(".say").textContent.includes("It keeps the headings.")'))
  assert.equal(await key('key: " ", code: "Space"'), true)
  // A dictation/input event may still be on its way to React.
  await page.eval(`Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(${field}, "Keep tables and charts.")`)
  await blocked("intervening text")
  await page.eval(`${field}.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }))`)
  await page.eval(`${field}.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))`)
  await wait(`${button}?.disabled === true`, "composition")
  await blocked("composition")
  await page.eval(`${field}.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))`)
  await ready()
  await page.eval(`(() => {
    const old = Object.getOwnPropertyDescriptor(navigator, "mediaDevices")
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
      getUserMedia: () => new Promise((_, reject) => { window.__denyMic = reject })
    } })
    try { document.querySelector('.say [aria-label="Dictate"]').click() }
    finally {
      if (old) Object.defineProperty(navigator, "mediaDevices", old)
      else delete navigator.mediaDevices
    }
  })()`)
  await wait(`!!document.querySelector('.say .dictation[data-state="asking"]') && ${button}?.disabled`, "recording guard")
  await blocked("recording")
  await page.eval(`document.querySelector(".say .voice-cancel").click(); window.__denyMic(new Error("Cancelled")); delete window.__denyMic`)
  await ready()
  await page.eval(`(() => {
    const b = ${button}, r = b.getBoundingClientRect()
    if (r.height < 44 || r.left < 0 || r.right > innerWidth || r.bottom > innerHeight || r.top < 0 ||
        !b.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))) throw Error("Suggestion outside touch area")
    for (const type of ["pointerdown", "pointerup"]) b.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "touch" }))
    b.click()
  })()`)
  await wait(`${field}.value.startsWith("Keep tables and charts.") && ${field}.value.endsWith("Use Markdown.")`, "appended")
  const draft = (await page.eval<string>(`${field}.value`)).replace("Use Markdown.", "Use Markdown with dates.")
  await write(draft)
  await ready()
  await page.eval(`(() => {
    window.__written = ${field}
    window.__written.setSelectionRange(1, 4)
    window.__writtenScroll = document.querySelector(".chat").scrollTop
    window.dispatchEvent(new Event("offline"))
  })()`)
  await wait(`${button}?.disabled === true`, "offline")
  await blocked("offline")
  assert.ok(await page.eval('Math.abs(document.querySelector(".chat").scrollTop - window.__writtenScroll) <= 2'),
    `${tag} connection banner moved the conversation while editing`)
  await page.eval('window.dispatchEvent(new Event("online"))')
  await ready()
  assert.ok(await page.eval(`window.__written === ${field} && document.activeElement === window.__written &&
    window.__written.selectionStart === 1 && window.__written.selectionEnd === 4 &&
    window.__written.value === ${JSON.stringify(draft)} &&
    Math.abs(document.querySelector(".chat").scrollTop - window.__writtenScroll) <= 2 &&
    document.querySelector(".say .composer-reply-text")?.textContent === ${JSON.stringify(god.text)}`))
  assert.deepEqual(replies(), [])
  await send(draft, god)

  await target(linked)
  await ready()
  assert.equal(await key(), false)
  await wait(`${field}.value === "Use short headings."`, "quest shortcut")
  await write("Use short headings for results.")
  await ready()
  app.ts.seed("quest", { ...quest, questions: [{ ...question, state: "answered", answer: "Remote", ended: Date.now() }] })
  await wait(`${button}?.disabled === true`, "remote resolution")
  await blocked("resolved")
  assert.equal(await page.eval(`${field}.value`), "Use short headings for results.")
  assert.equal(await page.eval(`document.querySelector(".say .composer-reply-text").textContent`), linked.text)

  await page.gotoHash(origin, `w/${project.id}/quest/${quest.id}/chat`)
  await wait(`!!${row(scoped)} && !!${field}`, "private chat")
  assert.equal(await page.eval(`!!${row(god)} || !!${button} || !!${field}.value || !!document.querySelector(".say .composer-reply")`), false)
  await target(scoped)
  await ready()
  assert.equal(await key('key: ">", code: "Period", shiftKey: true, metaKey: true'), false)
  await wait(`${field}.value === "Start with the findings."`, "private shortcut")
  await write("Start with the findings and a chart.")
  await send("Start with the findings and a chart.", scoped)
  assert.equal(replies().length, 2)
  await page.gotoHash(origin, workspace)
  await wait(`!!${row(god)} && ${field}?.value === "Use short headings for results."`, "workspace draft retained")
  assert.equal(await page.eval(`document.querySelector(".say .composer-reply-text").textContent`), linked.text)
  await page.gotoHash(origin, "inbox")
  app.ts.seed("project", { ...project, archived: Date.now() })
  console.log(`ok ${tag} targeted chat, simulated touch, keyboard, composition, recording, reconnect, remote answer and edited delivery`)
}
