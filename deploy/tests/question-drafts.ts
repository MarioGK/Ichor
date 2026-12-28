/**
 * Regression test for agent question drafts (Quest 14 Task 15):
 * 1. Secret-looking drafts (recognized by looksSecret, e.g. sk_test_...) are never stored in sessionStorage,
 *    erase any previously kept copy, and are cleared when rejected as a secret (verified in unit checks
 *    and in a real Chromium browser across Page.reload).
 * 2. Non-secret multipart free-text drafts (e.g. "Markdown" + "夜の読書") survive Page.reload in Chromium
 *    with Send still enabled, and are cleared from sessionStorage once the question is answered.
 */
import { fakeTs } from "../fake-ts.ts"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { findChromium } from "../logo-shots.ts"
import { byKey, leaders, project, tasks } from "../made-up.ts"
import { freePort } from "../side.ts"
import { SECRET_NOTICE } from "../../src/ask-risk.ts"
import { looksSecret } from "../../src/secret.ts"

const REPO = resolve(import.meta.dir, "../..")
const DUMMY_SECRET = "sk_test_" + "1234567890abcdef123456"

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

function eq<T>(actual: T, expected: T, msg: string) {
  if (actual !== expected) {
    throw new Error(`${msg}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

need(looksSecret(DUMMY_SECRET), "Test dummy secret must be recognized by production looksSecret")

// =========================================================================
// 1. Direct sessionStorage checks for question drafts
// =========================================================================
{
  need(existsSync(join(REPO, "src/web/game/question.tsx")), "Missing src/web/game/question.tsx")
  const qMod = await import("../../src/web/game/question.tsx")

  const store = new Map<string, string>()
  const fakeStorage: Storage = {
    get length() { return store.size },
    clear() { store.clear() },
    getItem(k: string) { return store.has(k) ? store.get(k)! : null },
    key(i: number) { return [...store.keys()][i] ?? null },
    removeItem(k: string) { store.delete(k) },
    setItem(k: string, v: string) { store.set(k, String(v)) },
  }
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage")
  Object.defineProperty(globalThis, "sessionStorage", { value: fakeStorage, configurable: true, writable: true })

  try {
    const qid = "q-draft-unit-1"
    qMod.clearQuestionDraft(qid)

    // Non-secret draft is retained in sessionStorage.
    qMod.setQuestionDraft(qid, "Keep the border dark")
    eq(fakeStorage.getItem(`ichor:qdraft:${qid}`), "Keep the border dark", "Non-secret draft must persist in sessionStorage")

    // Secret-looking draft must NOT be retained and must erase any prior non-secret copy.
    qMod.setQuestionDraft(qid, DUMMY_SECRET)
    eq(fakeStorage.getItem(`ichor:qdraft:${qid}`), null, "Secret-looking draft must not be stored in sessionStorage")
    eq(qMod.getQuestionDraft(qid), "", "Secret-looking draft must not be returned by getQuestionDraft")

    // Pre-existing secret left in sessionStorage must be scrubbed on read.
    fakeStorage.setItem(`ichor:qdraft:${qid}`, DUMMY_SECRET)
    eq(qMod.getQuestionDraft(qid), "", "getQuestionDraft must refuse and scrub stored secrets")
    eq(fakeStorage.getItem(`ichor:qdraft:${qid}`), null, "getQuestionDraft must remove scrubbed secret from sessionStorage")

    // Multipart free-text helper persists non-secret Unicode text and refuses secrets.
    if ("setQuestionPartDrafts" in qMod && "getQuestionPartDrafts" in qMod) {
      const mId = "q-draft-unit-multi"
      qMod.clearQuestionDraft(mId)
      qMod.setQuestionPartDrafts(mId, { 1: "夜の読書" })
      eq(fakeStorage.getItem(`ichor:qparts:${mId}`), JSON.stringify({ 1: "夜の読書" }), "Non-secret multipart draft must persist in sessionStorage")
      eq(qMod.getQuestionPartDrafts(mId)[1], "夜の読書", "getQuestionPartDrafts must return saved Unicode text")

      qMod.setQuestionPartDrafts(mId, { 1: DUMMY_SECRET })
      eq(fakeStorage.getItem(`ichor:qparts:${mId}`), null, "Secret multipart draft must not persist in sessionStorage")
      eq(qMod.getQuestionPartDrafts(mId)[1], undefined, "Secret multipart draft must not be returned")

      qMod.setQuestionPartDrafts(mId, { 1: "夜の読書" })
      qMod.clearQuestionDraft(mId)
      eq(fakeStorage.getItem(`ichor:qparts:${mId}`), null, "clearQuestionDraft must remove multipart drafts from sessionStorage")

      // A draft restored from storage can be shared with an in-memory editor.
      const key = `ichor:qparts:${mId}`
      const safe = { 1: "夜の読書" }
      fakeStorage.setItem(key, JSON.stringify(safe))
      const restored = qMod.getQuestionPartDrafts(mId)
      restored[2] = DUMMY_SECRET
      fakeStorage.setItem(key, JSON.stringify(restored))
      const reread = qMod.getQuestionPartDrafts(mId)
      eq(reread[2], undefined, "A stale secret in cached multipart text must be scrubbed")
      eq(reread[1], safe[1], "Scrubbing must preserve unrelated answers")
      eq(fakeStorage.getItem(key), JSON.stringify(safe), "Scrubbing must repair the stored copy")
      qMod.clearQuestionDraft(mId)
    }
  } finally {
    if (prevStorage) Object.defineProperty(globalThis, "sessionStorage", prevStorage)
    else delete (globalThis as { sessionStorage?: Storage }).sessionStorage
  }
}

// =========================================================================
// 2. Real Chromium browser checks across Page.reload on the board
// =========================================================================

class CDP {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  constructor(wsUrl: string) {
    this.ws = new WebSocket(wsUrl)
    this.ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if (msg.error) p.fail(new Error(`${msg.error.code}: ${msg.error.message}`))
        else p.ok(msg.result)
      }
    }
  }
  async ready() {
    if (this.ws.readyState === 1) return
    await new Promise<void>((ok, fail) => {
      this.ws.onopen = () => ok()
      this.ws.onerror = () => fail(new Error("CDP WS error"))
    })
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++
    return new Promise((ok, fail) => {
      this.pending.set(id, { ok, fail })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval<T = any>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description ?? ""}`)
    }
    return res.result?.value as T
  }
  close() { this.ws.close() }
}

const chromeBin = findChromium()
need(chromeBin, "Headless Chromium not found under ~/.cache/ms-playwright")
need(byKey.question_choices && byKey.question_multi, "deploy/made-up.ts missing question fixtures")

const tmp = mkdtempSync(join(tmpdir(), "ichor-question-drafts-"))
const ichorHome = join(tmp, "ichor")
mkdirSync(ichorHome, { recursive: true })

let serverProc: ReturnType<typeof Bun.spawn> | undefined
let chromeProc: ReturnType<typeof Bun.spawn> | undefined
const ts = fakeTs()

try {
  const now = Date.now()
  const shift = now - byKey.question_choices.at - 20 * 60_000
  const putDoc = { run: (kind: string, id: string, json: string) => ts.seed(kind, { ...JSON.parse(json), id }) }

  putDoc.run("user", "owner", JSON.stringify({ id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: now - 86_400_000 }))
  putDoc.run("project", project.id, JSON.stringify(project))
  for (const l of leaders) putDoc.run("leader", l.id, JSON.stringify(l))

  const qChoices = {
    ...byKey.question_choices,
    at: byKey.question_choices.at + shift,
    questions: byKey.question_choices.questions!.map(item => ({
      ...item, at: item.at + shift,
      parts: item.parts.map(part => ({ ...part, recommended: part.choices[1] })),
    })),
  }
  const qMulti = {
    ...byKey.question_multi,
    at: byKey.question_multi.at + shift,
    questions: byKey.question_multi.questions!.map(item => ({
      ...item,
      at: item.at + shift,
      parts: [
        { text: "Which format?", choices: ["Text", "Markdown"] },
        { text: "Which title?", choices: [] },
      ],
    })),
  }
  const qMultiSecret = {
    ...qMulti,
    id: "q-question-multi-secret",
    n: 79,
    title: "Multipart secret draft check",
    questions: [
      {
        ...qMulti.questions[0]!,
        id: "q-question-multi-secret-q1",
        thread: "th-qms-1",
      },
    ],
  }

  for (const q of [qChoices, qMulti, qMultiSecret]) {
    putDoc.run("quest", q.id, JSON.stringify(q))
    const ask = q.questions[0]!
    putDoc.run("message", `ask-${ask.id}`, JSON.stringify({
      id: `ask-${ask.id}`,
      project: project.id,
      from: "god",
      asks: true,
      quest: q.id,
      question: ask.id,
      text: ask.parts[0]!.text,
      at: ask.at,
    }))
  }
  const pickedIds = new Set([qChoices.id, qMulti.id])
  for (const t of tasks.filter(x => pickedIds.has(x.quest))) putDoc.run("task", t.id, JSON.stringify(t))

  const qChoicesAsk = qChoices.questions[0]!
  const qMultiAsk = qMulti.questions[0]!
  const qMultiSecretAsk = qMultiSecret.questions[0]!

  const port = freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  serverProc = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: REPO,
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: ichorHome,
      ICHOR_EMPTY: "1",
      ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1",
      ...ts.env,
    },
    stdout: "pipe",
    stderr: "pipe",
  })

  let healthy = false
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(`${baseUrl}/health`)).ok) { healthy = true; break }
    } catch {}
    await Bun.sleep(100)
  }
  need(healthy, "Ichor did not become healthy")
  const key = readFileSync(join(ichorHome, "key"), "utf8").trim()

  const cdpPort = freePort()
  const isShell = chromeBin.includes("headless-shell") || chromeBin.endsWith("headless_shell")
  chromeProc = Bun.spawn([
    chromeBin,
    ...(isShell ? [] : ["--headless=new"]),
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--mute-audio",
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${join(tmp, "chrome-profile")}`,
    "about:blank",
  ], { stdout: "ignore", stderr: "pipe" })

  let pageWs = ""
  for (let i = 0; i < 120; i++) {
    try {
      const list = await fetch(`http://127.0.0.1:${cdpPort}/json/list`).then(r => r.json()) as { type: string; webSocketDebuggerUrl?: string }[]
      const page = list.find(t => t.type === "page" && t.webSocketDebuggerUrl)
      if (page?.webSocketDebuggerUrl) { pageWs = page.webSocketDebuggerUrl; break }
    } catch {}
    await Bun.sleep(100)
  }
  need(pageWs, `Could not connect to Chromium CDP (${chromeBin})`)

  const cdp = new CDP(pageWs)
  await cdp.ready()
  await cdp.send("Page.enable")
  await cdp.send("Runtime.enable")
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false })

  async function waitFor(expr: string, label: string, ms = 12_000) {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await cdp.eval<boolean>(`Boolean(${expr})`)) return
      await Bun.sleep(80)
    }
    throw new Error(`Timed out waiting for: ${label}`)
  }

  async function reloadAndWait(selector: string, label: string) {
    await cdp.eval(`window.__ichorReloadMarker = 1`)
    await cdp.send("Page.reload")
    await waitFor(`!window.__ichorReloadMarker && document.querySelector(${JSON.stringify(selector)})`, label)
  }

  // Simulate a stricter server by changing only the outgoing answer after client validation.
  // The real order handler must refuse it while the card still has a persisted pending draft.
  async function checkServerRefusal(id: string, selector: string, multipart: boolean) {
    const key = JSON.stringify(`ichor:${multipart ? "qparts" : "qdraft"}:${id}`)
    const field = `document.querySelector(${JSON.stringify(selector)})`
    const card = `document.querySelector('.gb-shell [data-question="${id}"]')`
    await waitFor(`!${field}.disabled`, "connected answer field")
    await cdp.eval(`${field}.focus()`)
    await cdp.send("Input.insertText", { text: "Pending reply" })
    await waitFor(`sessionStorage.getItem(${key})?.includes("Pending reply")`, "pending draft saved")
    const sent = await cdp.eval<boolean>(`(() => {
      const send = WebSocket.prototype.send
      let intercepted = false
      WebSocket.prototype.send = function(data) {
        if (typeof data === "string" && data.startsWith("{")) {
          const msg = JSON.parse(data)
          if (msg.order === "answer" && msg.question === ${JSON.stringify(id)} && msg.text.includes("Pending reply")) {
            intercepted = true
            data = JSON.stringify({ ...msg, text: ${JSON.stringify(DUMMY_SECRET)} })
          }
        }
        return send.call(this, data)
      }
      try {
        const button = [...${card}.querySelectorAll("button")].find(b => b.textContent.trim() === "${multipart ? "Send" : "Send answer"}")
        button.click()
        return intercepted
      } finally {
        WebSocket.prototype.send = send
      }
    })()`)
    need(sent, "Pending reply must reach the answer socket")
    await waitFor(`${card}.querySelector(".gask-status-err")?.textContent.includes(${JSON.stringify(SECRET_NOTICE)})`, "server secret refusal")
    eq(await cdp.eval(`${field}.value`), "", "Server refusal must clear the pending field")
    eq(await cdp.eval(`sessionStorage.getItem(${key})`), null, "Server refusal must erase the pending draft")
    await reloadAndWait(selector, "question still open after server refusal")
    eq(await cdp.eval(`${field}.value`), "", "Reload must not restore a server-rejected draft")
  }

  // Sign in once via /open/<key>
  await cdp.send("Page.navigate", { url: `${baseUrl}/open/${key}` })
  await waitFor(`document.querySelector(".rail, .gchat, .gb-shell")`, "app loaded")

  // 2a. Secret draft in single-part answer field: erases any prior prefix in sessionStorage, never kept, cleared on rejection, empty after reload.
  await cdp.send("Page.navigate", { url: `${baseUrl}/#w/${project.id}/board/${qChoices.id}` })
  const boardQuestion = `.gb-shell [data-question="${qChoicesAsk.id}"]`
  const freeSel = `${boardQuestion} textarea.gask-input`
  await waitFor(`document.querySelector(${JSON.stringify(freeSel)})`, "single-part textarea on board")
  const recommendation = `${boardQuestion} .gask-recommended`
  for (const width of [360, 390, 1440]) {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 844, deviceScaleFactor: 1, mobile: width < 1000 })
    // The board skips painting offscreen rows and can show cached questions before the socket enables their controls.
    await waitFor(`(() => {
      const badge = document.querySelector(${JSON.stringify(recommendation)})
      const button = badge?.closest("button")
      const visible = !!badge?.getClientRects().length
      window.__recommendLayout = { innerWidth, innerHeight, visible, disabled: button?.disabled }
      if (innerWidth !== ${width} || !button || button.disabled) return false
      if (!visible) {
        button.closest(".gb-row")?.scrollIntoView({ block: "start", behavior: "instant" })
        return false
      }
      button.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" })
      const bounds = button.getBoundingClientRect()
      const hit = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)
      Object.assign(window.__recommendLayout, { bounds: bounds.toJSON(), hit: hit?.tagName })
      return bounds.width >= 44 && bounds.height >= 44 && bounds.left >= 0 &&
        bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight && button.contains(hit)
    })()`, "recommended answer is visible, enabled and tappable at " + width + "px").catch(async e => {
      throw new Error(e.message + " " + JSON.stringify(await cdp.eval("window.__recommendLayout")))
    })
  }
  console.log("Recommended choices are visible and tappable at 360, 390 and 1440 px.")

  await cdp.eval(`(() => { const el = document.querySelector(${JSON.stringify(freeSel)}); el.focus(); })()`)
  await cdp.send("Input.insertText", { text: "Draft prefix " })
  await waitFor(`sessionStorage.getItem(${JSON.stringify(`ichor:qdraft:${qChoicesAsk.id}`)}) === "Draft prefix "`, "non-secret prefix saved in sessionStorage")

  await cdp.send("Input.insertText", { text: DUMMY_SECRET })
  const expectedTyped = "Draft prefix " + DUMMY_SECRET
  await waitFor(`document.querySelector(${JSON.stringify(freeSel)}).value === ${JSON.stringify(expectedTyped)}`, "dummy secret typed")

  const storedAfterSecret = await cdp.eval<string | null>(`sessionStorage.getItem(${JSON.stringify(`ichor:qdraft:${qChoicesAsk.id}`)})`)
  eq(storedAfterSecret, null, "sessionStorage must erase prior draft once secret-looking text is entered")
  const leakWhileTyping = await cdp.eval<boolean>(`Object.values(sessionStorage).some(v => String(v).includes("sk_test_"))`)
  need(!leakWhileTyping, "sessionStorage retained secret-looking free-text draft while typing")

  await cdp.eval(`document.querySelector('.gb-shell [data-question="${qChoicesAsk.id}"] form.gask-form button[type="submit"]').click()`)
  await waitFor(
    `document.querySelector('.gb-shell [data-question="${qChoicesAsk.id}"] .gask-status')?.textContent?.includes("settings")`,
    "secret refusal message after submit",
  )

  const leakAfterSubmit = await cdp.eval<boolean>(`Object.values(sessionStorage).some(v => String(v).includes("sk_test_"))`)
  need(!leakAfterSubmit, "sessionStorage retained secret-looking draft after rejection")

  await reloadAndWait(freeSel, "single-part textarea after reload")
  const afterReloadFree = await cdp.eval<string>(`document.querySelector(${JSON.stringify(freeSel)}).value`)
  eq(afterReloadFree, "", "Reload must not restore rejected secret draft in answer field")

  await checkServerRefusal(qChoicesAsk.id, freeSel, false)

  // 2b. Non-secret multipart draft ("Markdown" + "夜の読書") survives reload with Send enabled, then clears when answered.
  await cdp.send("Page.navigate", { url: `${baseUrl}/#w/${project.id}/board/${qMulti.id}` })
  const multiInputSel = `.gb-shell [data-question="${qMultiAsk.id}"] input.gask-part-input`
  await waitFor(`document.querySelector(${JSON.stringify(multiInputSel)})`, "multipart input on board")

  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('.gb-shell [data-question="${qMultiAsk.id}"] button[data-option-btn]')]
      .find(b => b.textContent.trim() === "Markdown");
    btn.click();
    document.querySelector(${JSON.stringify(multiInputSel)}).focus();
  })()`)
  await cdp.send("Input.insertText", { text: "夜の読書" })
  await waitFor(`document.querySelector(${JSON.stringify(multiInputSel)}).value === "夜の読書"`, "Japanese title typed")

  const beforeReloadState = await cdp.eval<{ pressed: string | null; title: string; sendDisabled: boolean }>(`(() => {
    const card = document.querySelector('.gb-shell [data-question="${qMultiAsk.id}"]');
    const md = [...card.querySelectorAll('button[data-option-btn]')].find(b => b.textContent.trim() === "Markdown");
    const send = [...card.querySelectorAll('button')].find(b => b.textContent.trim() === "Send");
    return {
      pressed: md.getAttribute("aria-pressed"),
      title: card.querySelector('input.gask-part-input').value,
      sendDisabled: send.disabled,
    };
  })()`)
  eq(beforeReloadState.pressed, "true", "Markdown must be selected before reload")
  eq(beforeReloadState.title, "夜の読書", "Multipart title must be entered before reload")
  eq(beforeReloadState.sendDisabled, false, "Send must be enabled before reload")

  await reloadAndWait(multiInputSel, "multipart input after reload")
  const afterReloadState = await cdp.eval<{ pressed: string | null; title: string; sendDisabled: boolean }>(`(() => {
    const card = document.querySelector('.gb-shell [data-question="${qMultiAsk.id}"]');
    const md = [...card.querySelectorAll('button[data-option-btn]')].find(b => b.textContent.trim() === "Markdown");
    const send = [...card.querySelectorAll('button')].find(b => b.textContent.trim() === "Send");
    return {
      pressed: md.getAttribute("aria-pressed"),
      title: card.querySelector('input.gask-part-input').value,
      sendDisabled: send.disabled,
    };
  })()`)
  eq(afterReloadState.pressed, "true", "Reload must preserve Markdown selection")
  eq(afterReloadState.title, "夜の読書", "Reload must preserve multipart free-text draft")
  eq(afterReloadState.sendDisabled, false, "Send must remain enabled after reload")

  // Submit the restored multipart answer and verify all draft storage keys are cleared once answered.
  await cdp.eval(`(() => {
    const card = document.querySelector('.gb-shell [data-question="${qMultiAsk.id}"]');
    const send = [...card.querySelectorAll('button')].find(b => b.textContent.trim() === "Send");
    send.click();
  })()`)
  await waitFor(
    `document.querySelector('.gb-shell [data-question="${qMultiAsk.id}"][data-state="answered"]') && Object.keys(sessionStorage).filter(k => k.includes(${JSON.stringify(qMultiAsk.id)})).length === 0`,
    "multipart question answered and all sessionStorage draft keys cleared",
  )

  // 2c. Secret typed into multipart free-text input is never persisted in sessionStorage and stays empty after reload.
  await cdp.send("Page.navigate", { url: `${baseUrl}/#w/${project.id}/board/${qMultiSecret.id}` })
  const multiSecretSel = `.gb-shell [data-question="${qMultiSecretAsk.id}"] input.gask-part-input`
  await waitFor(`document.querySelector(${JSON.stringify(multiSecretSel)})`, "multipart secret input on board")
  await cdp.eval(`(() => {
    const btn = [...document.querySelectorAll('.gb-shell [data-question="${qMultiSecretAsk.id}"] button[data-option-btn]')]
      .find(b => b.textContent.trim() === "Markdown");
    btn.click();
    document.querySelector(${JSON.stringify(multiSecretSel)}).focus();
  })()`)
  await cdp.send("Input.insertText", { text: DUMMY_SECRET })
  await waitFor(`document.querySelector(${JSON.stringify(multiSecretSel)}).value === ${JSON.stringify(DUMMY_SECRET)}`, "dummy secret in multipart input")

  const multiSecretLeak = await cdp.eval<boolean>(`Object.values(sessionStorage).some(v => String(v).includes("sk_test_"))`)
  need(!multiSecretLeak, "sessionStorage retained secret-looking multipart draft")

  await cdp.eval(`(() => {
    const card = document.querySelector('.gb-shell [data-question="${qMultiSecretAsk.id}"]');
    const send = [...card.querySelectorAll('button')].find(b => b.textContent.trim() === "Send");
    send.click();
  })()`)
  await waitFor(
    `document.querySelector('.gb-shell [data-question="${qMultiSecretAsk.id}"] .gask-status')?.textContent?.includes("settings")`,
    "multipart secret refusal status",
  )

  await reloadAndWait(multiSecretSel, "multipart secret input after reload")
  const afterReloadMultiSecret = await cdp.eval<string>(`document.querySelector(${JSON.stringify(multiSecretSel)}).value`)
  eq(afterReloadMultiSecret, "", "Reload must not restore secret multipart draft")

  await checkServerRefusal(qMultiSecretAsk.id, multiSecretSel, true)

  // Older clients stored parts independently. Neither half alone looks like a credential.
  const split = ["Bearer", "1234567890abcdef"]
  need(!split.some(looksSecret) && looksSecret(split.join("\n")), "Split fixture must only match together")
  const staleKey = JSON.stringify(`ichor:qparts:${qMultiSecretAsk.id}`)
  await cdp.eval(`sessionStorage.setItem(${staleKey}, ${JSON.stringify(JSON.stringify({ 0: split[0], 1: split[1] }))})`)
  await reloadAndWait(multiSecretSel, "multipart question with stale split credential")
  eq(await cdp.eval(`document.querySelector(${JSON.stringify(multiSecretSel)}).value`), "", "Split credential must not return to the editor")
  eq(await cdp.eval(`sessionStorage.getItem(${staleKey})`), null, "Split credential must be erased from storage")

  cdp.close()
  console.log("Question drafts passed: stale secrets, multipart reload, local and WebSocket refusals (unit + Chromium).")
} finally {
  chromeProc?.kill()
  serverProc?.kill()
  ts.close()
  await Bun.sleep(100)
  rmSync(tmp, { recursive: true, force: true })
}
