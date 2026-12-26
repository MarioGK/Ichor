/**
 * Reproducible real-browser verification and screenshot generator for agent questions (Quest 14 Task 15).
 * Seeds a fake TerraScale store (`deploy/fake-ts.ts`) from deploy/made-up.ts,
 * starts Ichor via process.execPath with ICHOR_EMPTY=1, verifies conversation, quest card and quest page
 * (open and answered) at 360, 390 and 1440 px in dark and light OS color schemes (checking zero horizontal
 * overflow, >= 44 px targets, >= 16 px text inputs and dark-only styling), and writes composite PNGs
 * to $HOME/ichor/shots/.
 *
 * Usage: bun deploy/question-shots.ts [--out <folder>] [--no-shots]
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { fakeTs } from "./fake-ts.ts"
import { findChromium } from "./logo-shots.ts"
import { byKey, leaders, project, tasks } from "./made-up.ts"
import { freePort } from "./side.ts"

const REPO = resolve(import.meta.dir, "..")

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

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
  async shot(file: string) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" })
    writeFileSync(file, Buffer.from(data, "base64"))
  }
  close() { this.ws.close() }
}

export async function verifyQuestionsInBrowser(opts: { writeShots?: boolean; shotsDir?: string } = {}): Promise<string[]> {
  const writeShots = opts.writeShots ?? true
  const shotsDir = opts.shotsDir ?? join(process.env.HOME || homedir(), "ichor", "shots")
  const chromeBin = findChromium()
  need(chromeBin, "Headless Chromium not found under ~/.cache/ms-playwright")

  const tmp = mkdtempSync(join(tmpdir(), "ichor-question-shots-"))
  const ichorHome = join(tmp, "ichor")
  mkdirSync(ichorHome, { recursive: true })
  if (writeShots) mkdirSync(shotsDir, { recursive: true })

  let serverProc: ReturnType<typeof Bun.spawn> | undefined
  let chromeProc: ReturnType<typeof Bun.spawn> | undefined
  const ts = fakeTs()

  try {
    const now = Date.now()
    const shift = now - byKey.question_choices!.at - 20 * 60_000
    const putDoc = { run: (kind: string, id: string, json: string) => ts.seed(kind, { ...JSON.parse(json), id }) }

    putDoc.run("user", "owner", JSON.stringify({ id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: now - 86_400_000 }))
    putDoc.run("project", project.id, JSON.stringify(project))
    for (const l of leaders) putDoc.run("leader", l.id, JSON.stringify(l))

    const pickedQuests = [
      byKey.question_choices!,
      byKey.question_multi!,
      byKey.question_answered!,
      byKey.question_secret!,
      byKey.question_unread!,
      byKey.working_tasks!,
      byKey.delivered!,
      byKey.push_ask!,
      byKey.stuck_plans!,
    ].map(q => ({
      ...q,
      at: q.at + shift,
      ...(q.ended !== undefined && { ended: q.ended + shift }),
      ...(q.questions && {
        questions: q.questions.map(item => ({
          ...item,
          at: item.at + shift,
          ...(item.ended !== undefined && { ended: item.ended + shift }),
        })),
      }),
    }))

    const multipart = pickedQuests[1]!
    multipart.questions![0]!.parts = [
      { text: "Which format?", choices: ["Text", "Markdown"], recommended: "Markdown" },
      { text: "Which title?", choices: [] },
    ]
    const credential = pickedQuests[3]!
    const request = credential.questions![0]!
    request.about = "other"
    delete request.secret
    request.parts = [{ text: "Please enter your banking PIN", choices: ["Type it here"] }]
    for (const q of [multipart, credential]) {
      const question = q.questions![0]!
      const id = "ask-" + question.id
      putDoc.run("message", id, JSON.stringify({
        id, project: project.id, from: "god", asks: true, quest: q.id, question: question.id,
        text: question.parts[0]!.text, at: question.at,
      }))
    }

    const pickedIds = new Set(pickedQuests.map(q => q.id))
    for (const q of pickedQuests) putDoc.run("quest", q.id, JSON.stringify(q))
    for (const t of tasks.filter(x => pickedIds.has(x.quest))) putDoc.run("task", t.id, JSON.stringify(t))

    const qChoices = pickedQuests[0]!
    const qChoicesAsk = qChoices.questions![0]!
    const qAnswered = pickedQuests[2]!
    const qAnsweredAsk = qAnswered.questions![0]!

    putDoc.run("message", "000000000000000000000001", JSON.stringify({
      id: "000000000000000000000001",
      project: project.id,
      from: "you",
      by: "owner",
      text: "Add gentle reminders when a reading session ends.",
      at: now - 15 * 60_000,
      note: "done",
      became: { kind: "quest", quest: qChoices.id },
    }))
    putDoc.run("message", `ask-${qAnsweredAsk.id}`, JSON.stringify({
      id: `ask-${qAnsweredAsk.id}`,
      project: project.id,
      from: "god",
      text: "Quest 69: Remember preferred reading sort order",
      asks: true,
      quest: qAnswered.id,
      question: qAnsweredAsk.id,
      at: now - 10 * 60_000,
    }))
    putDoc.run("message", `ask-${qChoicesAsk.id}`, JSON.stringify({
      id: `ask-${qChoicesAsk.id}`,
      project: project.id,
      from: "god",
      text: "Quest 67: Add gentle reminders when a reading session ends",
      asks: true,
      quest: qChoices.id,
      question: qChoicesAsk.id,
      at: now - 4 * 60_000,
    }))
    const godQuestionIds = ["000000000000000000000002", "000000000000000000000003"]
    for (const [i, id] of godQuestionIds.entries()) {
      putDoc.run("message", id, JSON.stringify({
        id, project: project.id, from: "god", asks: true, at: now - (i + 1) * 60_000,
        text: i === 0 ? "Readers can share reports in two formats. Which export format?\nRecommended answer: Markdown" : "Which summary length?",
        answers: i === 0 ? ["Plain text", "Markdown"] : ["One sentence", "One paragraph"],
      }))
    }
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
        const r = await fetch(`${baseUrl}/health`)
        if (r.ok) { healthy = true; break }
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

    async function setView(width: number, height: number, scheme: "dark" | "light") {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 2,
        mobile: width < 900,
      })
      await cdp.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: scheme }],
      })
    }

    async function nav(url: string) {
      await cdp.send("Page.navigate", { url })
      await Bun.sleep(250)
    }

    async function waitFor(expr: string, label: string, ms = 12_000) {
      const end = Date.now() + ms
      while (Date.now() < end) {
        if (await cdp.eval<boolean>(`Boolean(${expr})`)) return
        await Bun.sleep(80)
      }
      throw new Error(`Timed out waiting for: ${label}`)
    }

    async function checkLayout(label: string) {
      const m = await cdp.eval<{
        overflow: boolean
        scrollW: number
        innerW: number
        bg: string
        badBtns: number
        badInputs: number
        cardOverflow: boolean
      }>(`(() => {
        const card = document.querySelector('[data-question="${qChoicesAsk.id}"]');
        const btns = card ? [...card.querySelectorAll('button')] : [];
        const inputs = card ? [...card.querySelectorAll('textarea, input')] : [];
        const cardRect = card ? card.getBoundingClientRect() : null;
        return {
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
          scrollW: document.documentElement.scrollWidth,
          innerW: window.innerWidth,
          bg: getComputedStyle(document.body).backgroundColor,
          badBtns: btns.filter(b => b.getBoundingClientRect().height < 43.5).length,
          badInputs: inputs.filter(i => parseFloat(getComputedStyle(i).fontSize) < 16).length,
          cardOverflow: cardRect ? cardRect.right > window.innerWidth + 1 : false,
        };
      })()`)
      need(!m.overflow && !m.cardOverflow, `${label}: wider than page (${m.scrollW} > ${m.innerW}, cardOverflow=${m.cardOverflow})`)
      need(m.bg === "rgb(16, 13, 21)", `${label}: page must stay dark, got ${m.bg}`)
      need(m.badBtns === 0, `${label}: found ${m.badBtns} question buttons shorter than 44px`)
      need(m.badInputs === 0, `${label}: found ${m.badInputs} text inputs smaller than 16px`)
    }

    // Sign in once via /open/<key>
    await setView(390, 844, "dark")
    await nav(`${baseUrl}/open/${key}`)
    await waitFor(`document.querySelector(".rail, .gchat, .gb-shell, .atlas-shell")`, "app loaded")

    const saved: string[] = []
    for (const width of [360, 390, 1440]) {
      await setView(width, width === 360 ? 800 : width === 390 ? 844 : 900, "dark")
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: width < 900 })
      for (const q of [multipart, credential]) {
        const secret = q === credential
        for (const surface of ["inbox", "chat", "quest"]) {
          const label = `q14-44-${surface}-${secret ? "settings" : "multipart"}-${width}`
          const route = surface === "chat" ? "chat" : "quest/" + q.id
          await nav(surface === "inbox" ? `${baseUrl}/#inbox` : `${baseUrl}/#w/${project.id}/${route}`)
          const selector = `[data-question="${q.questions![0]!.id}"]`
          await waitFor(`document.querySelector('${selector} .gask-quest')`, label)
          await cdp.eval(`document.querySelector('${selector}').scrollIntoView({ block: "center" })`)
          await Bun.sleep(300)
          const metrics = await cdp.eval(`(() => {
            const card = document.querySelector('${selector}')
            // Cached views remain mounted but have no layout box.
            const links = [...document.querySelectorAll("a.gask-quest")].filter(a => a.getClientRects().length)
            const rect = card.getBoundingClientRect()
            return {
              height: links.length ? Math.min(...links.map(a => a.getBoundingClientRect().height)) : 0,
              fits: rect.width > 0 && rect.left >= -1 && rect.right <= innerWidth + 1 && card.scrollWidth <= card.clientWidth + 1,
              fields: card.querySelectorAll("input, textarea").length,
              warnings: card.innerText.split("Never type keys or passwords here. Put them in Settings.").length - 1,
              settings: !!card.querySelector(".gask-secret-note") && !card.innerText.includes("Type it here"),
              choices: [...card.querySelectorAll("button")].map(b => b.innerText.trim()),
            }
          })()`)
          console.log(label, JSON.stringify(metrics))
          need(metrics.fits && metrics.height >= 44, label + " overflow or short quest link")
          if (secret) {
            need(metrics.settings && !metrics.fields && metrics.choices.length === 2, label + " needs Settings choices only")
          } else {
            need(metrics.fields === 2 && metrics.warnings === 1, label + " must show only the structured answer and its warning")
            const alternate = `document.querySelector('${selector} .gask-custom')`
            need(await cdp.eval(`!${alternate}.open && ${alternate}.innerText.includes("Or answer in your own words")`), label + " needs a folded alternate reply")
          }
          if (writeShots) {
            const path = join(shotsDir, label + ".png")
            await cdp.shot(path)
            saved.push(path)
          }
        }
      }
    }
    async function press(selector: string, touch: boolean) {
      const { x, y } = await cdp.eval<{ x: number; y: number }>(`(() => {
        const button = [...document.querySelectorAll(${JSON.stringify(selector)})].find(el => el.getClientRects().length)
        button.scrollIntoView({ block: "nearest" })
        const r = button.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })()`)
      if (touch) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] })
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      } else {
        await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 })
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 })
      }
    }

    const atlasQuestions = [
      { id: multipart.id, panel: `[data-question="${multipart.questions![0]!.id}"]`, mark: ".gask-recommended", label: "Agent" },
      { id: "ask:" + godQuestionIds[0], panel: `[data-question="god:${godQuestionIds[0]}"]`, mark: ".gask-recommended", label: "God" },
    ]
    for (const width of [360, 390, 1440]) {
      const touch = width < 900
      await setView(width, width === 360 ? 800 : width === 390 ? 844 : 900, "dark")
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: touch })
      for (const { id, panel, mark, label } of atlasQuestions) {
        await nav(`${baseUrl}/#w/${project.id}`)
        await waitFor('document.querySelector(".atlas-needs-bar")', "Atlas with pending questions")
        const action = `.atlas-need[data-place="${id}"] .atlas-need-act`
        const visible = `[...document.querySelectorAll(${JSON.stringify(action)})].some(el => el.getClientRects().length)`
        if (!await cdp.eval(visible)) await press(".atlas-needs-more", touch)
        await waitFor(visible, `${label} question action in Atlas`)
        await press(action, touch)
        const active = `.atlas-sheet-body ${panel}`
        await waitFor(`document.querySelector(${JSON.stringify(active + " " + mark)})?.getClientRects().length`, `${label} recommendation in Atlas`)
        const fits = await cdp.eval(`(() => {
          const card = document.querySelector(${JSON.stringify(active)})
          const r = card.getBoundingClientRect()
          const marker = card.querySelector(${JSON.stringify(mark)})
          const button = marker.closest("button") || marker.parentElement.querySelector("button")
          return r.left >= -1 && r.right <= innerWidth + 1 && card.scrollWidth <= card.clientWidth + 1 &&
            /Recommended/.test(marker.textContent) && /Markdown/i.test(button.innerText) &&
            button.getBoundingClientRect().height >= 44 && !button.disabled &&
            [...card.querySelectorAll("textarea, input")].every(field => parseFloat(getComputedStyle(field).fontSize) >= 16)
        })()`)
        need(fits, `${label} recommendation at ${width}px must fit and offer a 44px answer target and 16px reply text`)
        if (writeShots) {
          const path = join(shotsDir, `answer-${label}-${width}.png`)
          await Bun.sleep(280)
          await cdp.shot(path)
          saved.push(path)
        }
        await press(".atlas-sheet-close", touch)
        await waitFor(`!document.querySelector(${JSON.stringify(active)})`, `${label} question closed in Atlas`)
        console.log(`${width}px Atlas opened ${label} question with the recommended answer and reply controls.`)
      }
    }
    await setView(390, 844, "dark")

    // Leave the document so the new card can only recover drafts from session storage.
    const draftRoute = `${baseUrl}/#w/${project.id}/quest/${multipart.id}`
    const card = `[data-question="${multipart.questions![0]!.id}"]`
    const field = (selector: string) => `document.querySelector('${card} ${selector}')`
    await nav(draftRoute)
    await waitFor(field(".gask-part-input:enabled"), "editable multipart question")
    await cdp.eval(`${field(".gask-choice")}.click()`)
    await cdp.eval(`${field(".gask-part-input")}.focus()`)
    await cdp.send("Input.insertText", { text: "日本語の見出し" })
    await cdp.eval(`${field(".gask-custom summary")}.click()`)
    need(await cdp.eval(`${field(".gask-custom")}.innerText.includes("Never type keys or passwords here.")`), "Missing custom reply warning")
    await cdp.eval(`${field("textarea")}.focus()`)
    const dummy = "sk_test_" + "1234567890".repeat(3)
    await cdp.send("Input.insertText", { text: dummy })
    await waitFor(`${field("textarea")}.value === "${dummy}"`, "dummy reply entered")
    await cdp.eval(`${field(".gask-form button")}.click()`)
    await waitFor(field(".gask-status-err"), "secret refused")
    need(await cdp.eval(`!JSON.stringify(sessionStorage).includes("${dummy}")`), "Secret kept in session storage")
    await nav("about:blank")
    await nav(draftRoute)
    await waitFor(field(".gask-part-input:enabled"), "multipart question after reload")
    need(await cdp.eval(`${field(".gask-part-input")}.value === "日本語の見出し" &&
      ${field(".gask-choice")}.getAttribute("aria-pressed") === "true" &&
      ${field("textarea")}.value === ""`), "Reload lost ordinary drafts or restored a secret")
    console.log("Reload kept the Japanese draft and selection and discarded the refused secret.")

    // 1. Open question in conversation at 390px (dark & light) and 360px (dark)
    await nav(`${baseUrl}/#w/${project.id}/chat`)
    await waitFor(`document.querySelector('[data-question="${qChoicesAsk.id}"] .gask-choice')`, "open question in conversation")
    await cdp.eval(`document.querySelector('[data-question="${qChoicesAsk.id}"]')?.scrollIntoView({ block: "center" })`)
    await Bun.sleep(200)
    await checkLayout("chat-open-390-dark")
    const chat390Dark = join(tmp, "chat-390-dark.png")
    if (writeShots) await cdp.shot(chat390Dark)

    await setView(390, 844, "light")
    await Bun.sleep(200)
    await checkLayout("chat-open-390-light")
    const chat390Light = join(tmp, "chat-390-light.png")
    if (writeShots) await cdp.shot(chat390Light)

    await setView(360, 800, "dark")
    await Bun.sleep(200)
    await checkLayout("chat-open-360-dark")
    const chat360Dark = join(tmp, "chat-360-dark.png")
    if (writeShots) await cdp.shot(chat360Dark)

    // 2. Open question on quest page at 390px (dark & light) and 360px (dark)
    await setView(390, 844, "dark")
    await nav(`${baseUrl}/#w/${project.id}/quest/${qChoices.id}`)
    await waitFor(`document.querySelector('[data-question="${qChoicesAsk.id}"] .gask-choice')`, "open question on quest page")
    await Bun.sleep(200)
    await checkLayout("quest-open-390-dark")
    const quest390Dark = join(tmp, "quest-390-dark.png")
    if (writeShots) await cdp.shot(quest390Dark)

    await setView(390, 844, "light")
    await Bun.sleep(200)
    await checkLayout("quest-open-390-light")
    const quest390Light = join(tmp, "quest-390-light.png")
    if (writeShots) await cdp.shot(quest390Light)

    await setView(360, 800, "dark")
    await Bun.sleep(200)
    await checkLayout("quest-open-360-dark")

    // 3. Open question on quest card at 1440px (dark & light), then tap a choice button to answer it live!
    await setView(1440, 900, "dark")
    await nav(`${baseUrl}/#w/${project.id}/board/${qChoices.id}`)
    await waitFor(`document.querySelector('[data-question="${qChoicesAsk.id}"] .gask-choice')`, "open question on 1440 board card")
    await cdp.eval(`document.querySelector('[data-quest="${qChoices.id}"]')?.scrollIntoView({ block: "start" })`)
    await Bun.sleep(200)
    await checkLayout("card-open-1440-dark")
    const card1440Open = join(tmp, "card-1440-open.png")
    if (writeShots) await cdp.shot(card1440Open)

    await setView(1440, 900, "light")
    await Bun.sleep(150)
    await checkLayout("card-open-1440-light")

    // Tap the first choice button on the quest card and verify buttons vanish & answer appears!
    await setView(1440, 900, "dark")
    await cdp.eval(`document.querySelector('[data-question="${qChoicesAsk.id}"] .gask-choice').click()`)
    await waitFor(
      `document.querySelector('[data-question="${qChoicesAsk.id}"][data-state="answered"]') && document.querySelectorAll('[data-question="${qChoicesAsk.id}"] button').length === 0`,
      "question answered on board card with buttons gone",
    )
    await Bun.sleep(200)
    await checkLayout("card-answered-1440-dark")
    const card1440Answered = join(tmp, "card-1440-answered.png")
    if (writeShots) await cdp.shot(card1440Answered)

    // 4. Answered question on quest page (1440px) and in conversation (360px)
    await nav(`${baseUrl}/#w/${project.id}/quest/${qChoices.id}`)
    await waitFor(
      `document.querySelector('[data-question="${qChoicesAsk.id}"][data-state="answered"]') && document.querySelectorAll('[data-question="${qChoicesAsk.id}"] button').length === 0`,
      "answered question on quest page",
    )
    await Bun.sleep(200)
    await checkLayout("quest-answered-1440-dark")
    const quest1440Answered = join(tmp, "quest-1440-answered.png")
    if (writeShots) await cdp.shot(quest1440Answered)

    await setView(360, 800, "dark")
    await nav(`${baseUrl}/#w/${project.id}/chat`)
    await waitFor(
      `document.querySelector('[data-question="${qChoicesAsk.id}"][data-state="answered"]') && document.querySelectorAll('[data-question="${qChoicesAsk.id}"] button').length === 0`,
      "answered question in conversation",
    )
    await cdp.eval(`document.querySelector('[data-question="${qChoicesAsk.id}"]')?.scrollIntoView({ block: "center" })`)
    await Bun.sleep(200)
    await checkLayout("chat-answered-360-dark")
    const chat360Answered = join(tmp, "chat-360-answered.png")
    if (writeShots) await cdp.shot(chat360Answered)

    await nav(`${baseUrl}/#inbox`)
    await waitFor(`document.querySelector('.ib-page ${card} .gask-part-input')`, "multipart in Inbox")
    await cdp.eval(`${field(".gask-part-input")}.focus()`)
    await cdp.send("Input.insertText", { text: "Inbox title" })
    await cdp.eval(`document.querySelector('${card} .gask-choice[aria-pressed="false"]')?.click()`)
    await cdp.eval(`[...document.querySelectorAll('${card} button')].find(el => el.textContent.trim() === "Send")?.click()`)
    await waitFor(`!document.querySelector('.ib-page ${card}')`, "answered item leaves Inbox")
    await nav(draftRoute)
    await waitFor(field(".gask-answered-text"), "Inbox answer on quest")
    await cdp.eval(`${field(".gask-answered-text")}.closest("details:not([open])")?.querySelector(":scope > summary")?.click()`)
    await waitFor(`${field(".gask-answered-text")}?.innerText.includes("Inbox title")`, "Inbox answer text")
    console.log("Inbox reply reached the quest and cleared the open question.")

    await nav(`${baseUrl}/#inbox`)
    const godCard = `document.querySelectorAll(".ib-item")`
    const selectGod = (heading: string) => `[...${godCard}].find(el => el.querySelector(".ib-message p")?.textContent === ${JSON.stringify(heading)})`
    const exportCard = selectGod("Which export format?")
    const lengthCard = selectGod("Which summary length?")
    await waitFor(`${exportCard} && ${lengthCard}`, "God questions in Inbox")
    for (const width of [360, 390, 1440]) {
      await setView(width, 800, "dark")
      const layout = await cdp.eval(`(() => {
        const card = ${exportCard};
        const choices = [...card.querySelectorAll(".gask-choices button")].map(e => e.getBoundingClientRect());
        const questions = [...document.querySelectorAll(".ib-item:not([data-decision])")].map(e => e.getBoundingClientRect());
        const decisions = [...document.querySelectorAll(".ib-item[data-decision] > article")].map(e => e.getBoundingClientRect());
        return {
          viewport: innerWidth,
          overflow: document.documentElement.scrollWidth - innerWidth,
          buttonHeight: Math.min(...[...card.querySelectorAll("button, a, summary")].map(e => e.getBoundingClientRect().height)),
          fieldSize: parseFloat(getComputedStyle(card.querySelector("textarea")).fontSize),
          folded: !card.querySelector("details").open,
          choicesShareRow: choices.length === 2 && choices[0].top === choices[1].top,
          questionsShareRow: questions.length >= 2 && questions[0].top === questions[1].top,
          decisionsShareRow: decisions.length >= 2 && decisions[0].top === decisions[1].top,
          decisions: decisions.length,
        }
      })()`)
      need(layout.viewport === width && layout.overflow === 0 && layout.buttonHeight >= 44 && layout.fieldSize >= 16 &&
        layout.folded && layout.choicesShareRow && layout.questionsShareRow === (width === 1440) &&
        layout.decisions >= 2 && layout.decisionsShareRow === (width === 1440),
        `God question layout at ${width}px: ${JSON.stringify(layout)}`)
      console.log("Inbox God question layout", JSON.stringify(layout))
    }
    await cdp.eval(`[...${exportCard}.querySelectorAll("button")].find(b => b.textContent.trim() === "Plain text").click()`)
    await waitFor(`!(${exportCard}) && ${lengthCard}`, "only the answered God question leaves Inbox")
    console.log("Inbox choice answered the selected God question and kept the other open.")
    await setView(390, 844, "dark")
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true })
    await cdp.eval(`${lengthCard}.querySelector("textarea").focus()`)
    await cdp.send("Input.insertText", { text: "One paragraph." })
    const tab = (label: string) => `[...document.querySelectorAll('.ib-filters [role="tab"]')].find(b => b.textContent.includes("${label}"))`
    await cdp.eval(`${tab("Decisions")}.click()`)
    await waitFor(`!(${lengthCard}) && document.querySelector(".ib-item[data-decision]")`, "show only decisions")
    await cdp.eval(`${tab("Questions")}.click()`)
    await waitFor(`${lengthCard}?.querySelector("textarea")?.value === "One paragraph." && !document.querySelector(".ib-item[data-decision]")`, "draft restored on switching back")
    await cdp.eval(`(() => {
      const field = ${lengthCard}.querySelector("textarea")
      field.focus()
      field.setSelectionRange(field.value.length, field.value.length)
    })()`)
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" })
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 })
    await cdp.send("Input.insertText", { text: "Lead with the decision." })
    need(await cdp.eval(`${lengthCard}?.querySelector("textarea")?.value === "One paragraph.\\nLead with the decision."`),
      "Return on a phone must insert a newline and keep the question open")
    await cdp.eval(`${lengthCard}.querySelector(".gask-form button").click()`)
    await waitFor(`!(${lengthCard})`, "custom multiline reply leaves Inbox")
    console.log("Phone Return added a new line. Send answer cleared the question.")

    if (writeShots) {
      const compose = async (outFile: string, title: string, panels: { label: string; file: string; w: number; h: number }[], cols: number) => {
        const gap = 20, pad = 24, headH = 44, labelH = 26
        const rows = Math.ceil(panels.length / cols)
        const maxW = Math.max(...panels.map(p => p.w))
        const maxH = Math.max(...panels.map(p => p.h))
        const totalW = pad * 2 + cols * maxW + (cols - 1) * gap
        const totalH = pad * 2 + headH + rows * (maxH + labelH) + (rows - 1) * gap
        const html = `<!doctype html><meta charset="utf-8"><style>
          * { box-sizing: border-box; margin: 0; padding: 0; }
          html, body { background: #111318; color: #eceef3; font: 14px/1.3 system-ui, sans-serif; overflow: hidden; }
          body { width: ${totalW}px; height: ${totalH}px; padding: ${pad}px; display: grid; gap: 12px; align-content: start; }
          h1 { font-size: 16px; font-weight: 650; height: 32px; display: flex; align-items: center; }
          .grid { display: grid; grid-template-columns: repeat(${cols}, ${maxW}px); gap: ${gap}px; }
          figure { display: grid; gap: 6px; }
          figcaption { font-size: 12.5px; color: #969cab; font-weight: 600; height: 20px; }
          img { width: ${maxW}px; height: ${maxH}px; object-fit: cover; object-position: top; border-radius: 12px; border: 1px solid #2b2f3a; display: block; }
        </style><body><h1>${title}</h1><div class="grid">${panels.map(p =>
          `<figure><figcaption>${p.label}</figcaption><img src="${pathToFileURL(p.file).href}"></figure>`
        ).join("")}</div></body>`
        const f = join(tmp, `sheet-${Math.random().toString(36).slice(2)}.html`)
        writeFileSync(f, html)
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: totalW, height: totalH, deviceScaleFactor: 1, mobile: false })
        await cdp.send("Page.navigate", { url: pathToFileURL(f).href })
        await Bun.sleep(300)
        await cdp.shot(outFile)
        saved.push(outFile)
      }

      await compose(
        join(shotsDir, "q14-15-phone-390.png"),
        "Agent question with buttons — Conversation & Quest page at 390 px (dark & light OS)",
        [
          { label: "Conversation — Dark (390 px)", file: chat390Dark, w: 390, h: 844 },
          { label: "Conversation — Light OS (390 px)", file: chat390Light, w: 390, h: 844 },
          { label: "Quest page — Dark (390 px)", file: quest390Dark, w: 390, h: 844 },
          { label: "Quest page — Light OS (390 px)", file: quest390Light, w: 390, h: 844 },
        ],
        4,
      )

      await compose(
        join(shotsDir, "q14-15-card-1440.png"),
        "Same question open and answered on the quest card at 1440 px",
        [
          { label: "Open with choice buttons (1440 px)", file: card1440Open, w: 1120, h: 700 },
          { label: "Answered — buttons gone (1440 px)", file: card1440Answered, w: 1120, h: 700 },
        ],
        1,
      )

      await compose(
        join(shotsDir, "q14-15-360-and-answered.png"),
        "Narrow phone (360 px) open & answered in conversation, and answered quest page (1440 px)",
        [
          { label: "Conversation open (360 px)", file: chat360Dark, w: 360, h: 800 },
          { label: "Conversation answered (360 px)", file: chat360Answered, w: 360, h: 800 },
          { label: "Quest page answered (1440 px)", file: quest1440Answered, w: 960, h: 600 },
        ],
        3,
      )
    }

    cdp.close()
    return saved
  } finally {
    chromeProc?.kill()
    serverProc?.kill()
    ts.close()
    await Bun.sleep(100)
    rmSync(tmp, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  let outDir: string | undefined
  let writeShots = true
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i]!
    if (a === "--out" && process.argv[i + 1]) outDir = process.argv[++i]
    else if (a.startsWith("--out=")) outDir = a.slice(6)
    else if (a === "--no-shots") writeShots = false
  }
  const shots = await verifyQuestionsInBrowser({ writeShots, shotsDir: outDir })
  console.log("Question browser checks passed (conversation, card, quest page, open & answered, 360/390/1440 px, dark & light, zero overflow). Real iPhone Safari was not tested here.")
  if (shots.length) console.log("Saved shots:\n" + shots.join("\n"))
}
