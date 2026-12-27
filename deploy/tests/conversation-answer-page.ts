/**
 * Browser verification for conversation question answer attribution in game chat:
 *   bun deploy/tests/conversation-answer-page.ts --require-browser
 *   bun deploy/tests/conversation-answer-page.ts --require-browser --shots <dir>
 *
 * Covers:
 * - Inbox reply submission via replyToGod (outbox boundary & draft isolation)
 * - Accepted reply arriving in chat with conversationAnswer (Project Owner, Member, Global owner)
 * - Long Project Owner name, targeted Member grouped reply, Global owner own answer
 * - Replay & reconnect deduplication (one name, one role, one action, one timestamp)
 * - Unmarked automation & reply quotes receive no human attribution
 * - Preserved composer drafts and keyboard stability at 360px, 390px and 1440px
 * - Deterministic DOM geometry, accessibility checks, and screenshots for review
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { basename, join, resolve } from "node:path"
import { findChromium } from "../logo-shots.ts"

const REPO = resolve(import.meta.dir, "../..")
const requireBrowser = process.argv.includes("--require-browser")

let shotsDir: string | undefined = process.env.ICHOR_CONVERSATION_ANSWER_SHOTS
  || (process.env.HOME ? join(process.env.HOME, "ichor", "shots", "conversation-answer") : undefined)
for (let i = 2; i < process.argv.length; i++) {
  if (process.argv[i] === "--shots" && process.argv[i + 1]) {
    shotsDir = process.argv[++i]
  } else if (process.argv[i]?.startsWith("--shots=")) {
    shotsDir = process.argv[i]!.slice("--shots=".length)
  }
}

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const chromeBin = findChromium()
if (!chromeBin) {
  if (requireBrowser) {
    throw new Error("Chromium is required (--require-browser) but was not found.")
  }
  console.log("Chromium not installed; skipping browser checks in conversation-answer-page.ts.")
  process.exit(0)
}

const tmp = mkdtempSync("/tmp/ichor-conversation-answer-test-")
const procs: Bun.Subprocess[] = []
let server: ReturnType<typeof Bun.serve> | undefined

async function cleanup() {
  try { server?.stop(true) } catch {}
  for (const p of procs) { try { p.kill("SIGTERM") } catch {} }
  await Bun.sleep(150)
  for (const p of procs) { try { if (p.exitCode === null) p.kill("SIGKILL") } catch {} }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

try {
  symlinkSync(join(REPO, "node_modules"), join(tmp, "node_modules"))
  const entryTsx = join(tmp, "harness.tsx")
  writeFileSync(
    entryTsx,
    `
import React, { useMemo, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import {
  buildChatStream,
  DayMark,
  GodHead,
  Message,
  StreamRows,
  Working,
} from ${JSON.stringify(join(REPO, "src/web/game/chat.tsx"))}
import { replyToGod } from ${JSON.stringify(join(REPO, "src/web/game/god-question.tsx"))}
import { getQuestionDraft, setQuestionDraft } from ${JSON.stringify(join(REPO, "src/web/game/question.tsx"))}
import { attach, onClose, onGot, onHello } from ${JSON.stringify(join(REPO, "src/web/outbox.ts"))}
import { Icon } from ${JSON.stringify(join(REPO, "src/web/ui.tsx"))}
import { project as baseProject } from ${JSON.stringify(join(REPO, "deploy/made-up.ts"))}

const NOW = Date.now()
const ago = (m: number) => NOW - m * 60_000

const globalOwner = { id: "u-owner", name: "Mario", email: "mario@example.com", role: "owner" as const, at: ago(10000), seen: ago(5) }
const projectOwner = { id: "u-rafael", name: "Rafael Maximiliano Albuquerque-Monteiro", email: "rafael@example.com", role: "member" as const, at: ago(9000), seen: ago(2) }
const member = { id: "u-elena", name: "Elena", email: "elena@example.com", role: "member" as const, at: ago(8000), seen: ago(1) }
const users = [globalOwner, projectOwner, member]
const lantern = { ...baseProject, god: undefined, reading: undefined }

const askShared = {
  id: "ask-shared",
  project: lantern.id,
  from: "god" as const,
  asks: true,
  text: "Which release window should we hold for Lantern?",
  answers: ["Friday morning", "Monday afternoon"],
  at: ago(18),
}
const askMember = {
  id: "ask-member",
  project: lantern.id,
  from: "god" as const,
  asks: true,
  to: member.id,
  text: "Elena, should we keep the school checklist short?",
  at: ago(14),
}
const askOwner = {
  id: "ask-owner",
  project: lantern.id,
  from: "god" as const,
  asks: true,
  text: "Should we retain yesterday's archive snapshot?",
  at: ago(10),
}

const initialMessages: any[] = [
  askShared,
  {
    id: "unmarked-quote",
    project: lantern.id,
    from: "you" as const,
    by: member.id,
    text: "Checking the calendar before anyone commits.",
    re: { message: askShared.id, from: "god" as const, text: askShared.text },
    at: ago(17),
  },
  {
    id: "auto-god-fake",
    project: lantern.id,
    from: "god" as const,
    text: "Automated status summary ready.",
    conversationAnswer: { name: "Rafael", role: "project-owner" as const },
    at: ago(16),
  },
  {
    id: "auto-habit",
    project: lantern.id,
    from: "you" as const,
    by: globalOwner.id,
    habit: "morning-check",
    text: "Daily check ran.",
    conversationAnswer: { name: "Mario", role: "global-owner" as const },
    at: ago(15),
  },
  askMember,
  {
    id: "member-before",
    project: lantern.id,
    from: "you" as const,
    by: member.id,
    text: "I reviewed the printed sheets.",
    at: ago(13),
  },
  {
    id: "ans-member",
    project: lantern.id,
    from: "you" as const,
    by: member.id,
    text: "Yes, keep it short for the morning class.",
    re: { message: askMember.id, from: "god" as const, text: askMember.text },
    note: "done" as const,
    became: { kind: "answer" as const },
    conversationAnswer: { name: "Elena", role: "member" as const },
    at: ago(12),
  },
  askOwner,
  {
    id: "ans-owner",
    project: lantern.id,
    from: "you" as const,
    by: globalOwner.id,
    text: "Retain the snapshot for 30 days.",
    re: { message: askOwner.id, from: "god" as const, text: askOwner.text },
    note: "done" as const,
    became: { kind: "answer" as const },
    conversationAnswer: { name: "Mario", role: "global-owner" as const },
    at: ago(8),
  },
]

function Harness() {
  const [messages, setMessages] = useState<any[]>(initialMessages)
  const [draft, setDraft] = useState("Keep my composer draft safe")
  const [wireLog, setWireLog] = useState<any[]>([])
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const scrollerRef = useRef<HTMLDivElement>(null)

  ;(window as any).__submitInboxReply = () => {
    const captured: any[] = []
    setQuestionDraft("god:unrelated-ask", "Keep unrelated Inbox draft")
    attach(payload => { captured.push(payload); return true }, () => {})
    onHello(projectOwner.id)
    try {
      const ok = replyToGod(projectOwner.id, askShared, "The God of Lantern", "Monday afternoon")
      const wire = captured[0]
      if (wire?.id) onGot(wire.id)
      setWireLog(captured)
      return { ok, wire, unrelatedDraft: getQuestionDraft("god:unrelated-ask") }
    } finally {
      onClose()
    }
  }

  ;(window as any).__deliverAcceptedReply = () => {
    const accepted = {
      id: "ans-inbox-po",
      project: lantern.id,
      from: "you" as const,
      by: projectOwner.id,
      text: "Monday afternoon",
      projectAnswerTo: askShared.id,
      re: { message: askShared.id, from: "god" as const, text: askShared.text },
      note: "done" as const,
      became: { kind: "answer" as const },
      conversationAnswer: { name: projectOwner.name, role: "project-owner" as const },
      at: ago(2),
    }
    setMessages(prev => {
      const byId = new Map(prev.map(m => [m.id, m]))
      byId.set(accepted.id, accepted)
      return [...byId.values()]
    })
  }

  ;(window as any).__replayReconnect = () => {
    setMessages(prev => {
      const duplicated = [...prev, ...prev.map(m => ({ ...m }))]
      const byId = new Map(duplicated.map(m => [m.id, m]))
      return [...byId.values()]
    })
  }

  ;(window as any).__getWireCount = () => wireLog.length
  ;(window as any).__getComposerDraft = () => composerRef.current?.value ?? ""
  ;(window as any).__getUnrelatedDraft = () => getQuestionDraft("god:unrelated-ask")

  const built = useMemo(() => buildChatStream({
    messages,
    quests: [],
    projects: [lantern],
    users,
    guest: false,
    meId: globalOwner.id,
  }), [messages])

  const renderEntry = (it: (typeof built.stream)[number]) => {
    if (it.kind === "day") return <DayMark key={it.key} at={it.at} count={it.count} />
    if (it.kind === "msg") {
      return (
        <div key={it.key} className={\`gchat-item gchat-item-msg\${it.follows ? " gchat-item-follows" : ""}\`} data-msg={it.message.id}>
          <Message
            m={it.message}
            users={users}
            projects={[lantern]}
            quests={[]}
            media={[]}
            messages={messages}
            meId={globalOwner.id}
            names={["Lantern", "Elena", "Rafael"]}
            follows={it.follows}
            needsAnswer={it.needsAnswer}
            connected
            onReplyAsk={() => composerRef.current?.focus()}
          />
        </div>
      )
    }
    return null
  }

  return (
    <div className="app" data-page="chat" data-view="chat">
      <nav className="rail" aria-label="Gods">
        <header><span style={{ fontWeight: 700, letterSpacing: "0.08em", paddingLeft: 8 }}>ICHOR</span></header>
        <div className="rail-list">
          <ul>
            <li><button type="button" className="row-chat" aria-current="page"><b>Lantern</b><small>Ready</small></button></li>
          </ul>
        </div>
      </nav>
      <main className="chatpane gchat">
        <GodHead
          project={lantern}
          gods={[lantern]}
          members={[
            { id: globalOwner.id, name: "Mario", here: true, isMe: true },
            { id: projectOwner.id, name: "Rafael", here: true, isMe: false },
            { id: member.id, name: "Elena", here: true, isMe: false },
          ]}
          quests={[]}
          tasks={[]}
          thinking={[]}
          waiting={0}
          onBack={() => {}}
          onBoard={() => {}}
        />
        <div className="scroller">
          <div ref={scrollerRef} className="chat" role="log" aria-label="Messages" tabIndex={0}>
            <div className="gchat-stream">
              <StreamRows entries={built.stream} renderEntry={renderEntry} />
              <Working thinking={[]} typing={[]} />
            </div>
          </div>
        </div>
        <form className="say" onSubmit={e => e.preventDefault()}>
          <div className="write">
            <textarea
              ref={composerRef}
              rows={1}
              value={draft}
              onChange={e => setDraft(e.target.value)}
              placeholder="Write to Lantern"
              aria-label="Message"
            />
            <button type="submit" className="send" aria-label="Send"><Icon name="send" size={16} /></button>
          </div>
        </form>
        <TipAnnouncerPlaceholder />
      </main>
      <aside aria-label="Quest board" style={{ padding: 14, color: "var(--dim)", fontSize: 13 }}>
        <div style={{ fontWeight: 700, color: "var(--text)", marginBottom: 8 }}>Quest board</div>
        <div>Conversation answers</div>
      </aside>
      <footer className="tabbar">
        <button type="button"><Icon name="list" />Gods</button>
        <button type="button" aria-current="page"><Icon name="chat" />God</button>
        <button type="button"><Icon name="quests" />Quests</button>
      </footer>
    </div>
  )
}

function TipAnnouncerPlaceholder() {
  return null
}

createRoot(document.getElementById("app")!).render(<Harness />)
`,
  )

  const builtJs = await Bun.build({
    entrypoints: [entryTsx],
    target: "browser",
    format: "esm",
    minify: true,
    publicPath: "/",
    define: { "process.env.NODE_ENV": '"production"' },
  })
  need(builtJs.success, `Harness build failed: ${builtJs.logs.map(l => l.message).join("\n")}`)
  const assets = new Map<string, { body: ArrayBuffer; type: string }>()
  let mainJs = ""
  for (const out of builtJs.outputs) {
    const buf = await out.arrayBuffer()
    const name = basename(out.path)
    if (out.kind === "entry-point") mainJs = new TextDecoder().decode(buf)
    else assets.set(`/${name}`, { body: buf, type: out.type || "application/octet-stream" })
  }
  const cssBundle = [
    readFileSync(join(REPO, "src/web/design/tokens.css"), "utf8"),
    readFileSync(join(REPO, "src/web/style.css"), "utf8"),
    readFileSync(join(REPO, "src/web/game/kit.css"), "utf8"),
    readFileSync(join(REPO, "src/web/game/golive.css"), "utf8"),
    readFileSync(join(REPO, "src/web/game/chat.css"), "utf8"),
    readFileSync(join(REPO, "src/web/game/chat/notice.css"), "utf8"),
    readFileSync(join(REPO, "src/web/effects.css"), "utf8"),
  ].join("\n")

  const indexHtml = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<title>Ichor Conversation Answer Test</title>
<link rel="stylesheet" href="/app.css">
</head>
<body><div id="app"></div><script type="module" src="/app.js"></script></body>
</html>`

  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const p = new URL(req.url).pathname
      if (p === "/app.js") return new Response(mainJs, { headers: { "content-type": "application/javascript; charset=utf-8" } })
      if (p === "/app.css") return new Response(cssBundle, { headers: { "content-type": "text/css; charset=utf-8" } })
      const asset = assets.get(p)
      if (asset) return new Response(asset.body, { headers: { "content-type": asset.type } })
      return new Response(indexHtml, { headers: { "content-type": "text/html; charset=utf-8" } })
    },
  })
  const baseUrl = `http://127.0.0.1:${server.port}`

  const profileDir = join(tmp, "chrome")
  mkdirSync(profileDir, { recursive: true })
  const isHeadlessShell = basename(chromeBin).includes("headless")
  const chrome = Bun.spawn([
    chromeBin,
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    "--remote-debugging-port=0",
    "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars",
    "--no-first-run", "--no-default-browser-check",
    `--user-data-dir=${profileDir}`,
  ], { stdout: "pipe", stderr: "pipe" })
  procs.push(chrome)

  const wsUrl = await new Promise<string>((res, rej) => {
    let buf = ""
    const dec = new TextDecoder()
    const timer = setTimeout(() => rej(new Error("CDP timeout")), 15_000)
    ;(async () => {
      const reader = chrome.stderr.getReader()
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value)
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (m) { clearTimeout(timer); res(m[1]!); return }
      }
      clearTimeout(timer); rej(new Error(`Chrome exited: ${buf}`))
    })()
  })

  const ws = new WebSocket(wsUrl)
  let nextId = 1
  const pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  const pageErrors: string[] = []
  ws.onmessage = ev => {
    const m = JSON.parse(String(ev.data))
    if (m.method === "Runtime.exceptionThrown") {
      pageErrors.push(m.params?.exceptionDetails?.exception?.description ?? m.params?.exceptionDetails?.text ?? "Unknown exception")
    }
    if (typeof m.id === "number" && pending.has(m.id)) {
      const p = pending.get(m.id)!
      pending.delete(m.id)
      if (m.error) p.fail(new Error(m.error.message))
      else p.ok(m.result)
    }
  }
  await new Promise<void>((ok, fail) => { ws.onopen = () => ok(); ws.onerror = () => fail(new Error("WS failed")) })
  const send = <T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> =>
    new Promise((ok, fail) => { const id = nextId++; pending.set(id, { ok, fail }); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })) })

  const { targetId } = await send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
  const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
  const cdp = <T = any>(m: string, p: Record<string, unknown> = {}) => send<T>(m, p, sessionId)
  await cdp("Page.enable")
  await cdp("Runtime.enable")

  const evalPage = async <T = any>(expression: string): Promise<T> => {
    const r = await cdp<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result?.value as T
  }
  const waitFor = async (expr: string, label: string, ms = 10_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await evalPage<boolean>(`Boolean(${expr})`)) return
      await Bun.sleep(30)
    }
    throw new Error(`Timed out waiting for: ${label}`)
  }
  const setViewport = async (width: number, height: number, mobile: boolean) => {
    await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile })
    await cdp("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
    await cdp("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "dark" },
        { name: "prefers-reduced-motion", value: "no-preference" },
      ],
    })
    await Bun.sleep(80)
  }
  const captureShot = async (file: string) => {
    if (!shotsDir) return
    mkdirSync(shotsDir, { recursive: true })
    const res = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
    writeFileSync(join(shotsDir, file), Buffer.from(res.data, "base64"))
    console.log("Shot:", join(shotsDir, file))
  }

  await setViewport(390, 844, true)
  await cdp("Page.navigate", { url: baseUrl })
  await waitFor(`document.querySelector(".gchat-head")`, "chat harness loaded")

  // 1. Submit an Inbox reply via the real replyToGod outbox boundary.
  const inboxRes = await evalPage<{ ok: boolean; wire: { id: string; order: string; project: string; text: string; re: { message: string } }; unrelatedDraft: string }>(
    `window.__submitInboxReply()`,
  )
  assert.equal(inboxRes.ok, true, "replyToGod must queue the Inbox reply")
  assert.equal(inboxRes.wire.order, "say")
  assert.equal(inboxRes.wire.project, "lantern")
  assert.equal(inboxRes.wire.text, "Monday afternoon")
  assert.deepEqual(inboxRes.wire.re, { message: "ask-shared" })
  assert.equal(inboxRes.unrelatedDraft, "Keep unrelated Inbox draft")

  // 2. Deliver the server-accepted reply with conversationAnswer, then replay/reconnect.
  await evalPage(`window.__deliverAcceptedReply()`)
  await waitFor(`document.querySelector('[data-msg="ans-inbox-po"]')`, "accepted Inbox reply visible")
  await evalPage(`window.__replayReconnect()`)
  await Bun.sleep(80)

  // Verify attribution counts, unmarked automation, drafts, and accessibility.
  const checkDomAndGeometry = async (label: string, mobile: boolean, keyboard = false) => {
    const res = await evalPage<{
      overflow: string[]
      clipped: string[]
      badTargets: string[]
      smallInput: string[]
      marked: Record<string, { answers: number; times: number; dateTime: string | null; text: string; role: string | null }>
      unmarkedWithAnswer: string[]
      a11yIssues: string[]
      draftValue: string
      unrelatedDraft: string
      keyboardFits: boolean
    }>(`(async () => {
      const overflow = [];
      const ta = document.querySelector(".say textarea");
      const scroller = document.querySelector(".chat");
      const composer = document.querySelector(".say");
      const bottom = window.innerHeight - 280;
      if (${mobile && keyboard}) {
        document.documentElement.style.setProperty("--vv-height", bottom + "px");
        ta?.focus();
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        if (scroller) scroller.scrollTop = scroller.scrollHeight;
        await new Promise(requestAnimationFrame);
      }
      for (const el of [document.documentElement, document.body, document.querySelector(".app"), document.querySelector(".gchat"), scroller, document.querySelector(".gchat-stream"), ...document.querySelectorAll(".gchat-msg")]) {
        if (!el || getComputedStyle(el).display === "none") continue;
        if (el.scrollWidth > el.clientWidth + 1) overflow.push((el.getAttribute("data-msg") || el.className || el.tagName) + "(" + el.scrollWidth + ">" + el.clientWidth + ")");
      }
      const clipped = [];
      for (const msg of document.querySelectorAll('[data-msg="ans-inbox-po"] .gchat-msg, [data-msg="ans-member"] .gchat-msg, [data-msg="ans-owner"] .gchat-msg')) {
        const mr = msg.getBoundingClientRect();
        for (const inner of msg.querySelectorAll(".gchat-msg-answer, .gchat-msg-time")) {
          const ir = inner.getBoundingClientRect();
          if (ir.left < mr.left - 1 || ir.right > mr.right + 1) clipped.push(inner.className + " outside msg");
        }
      }
      const badTargets = [];
      const smallInput = [];
      if (${mobile}) {
        for (const el of document.querySelectorAll(".gchat-icon-btn, .gchat-head-id, .send")) {
          const cs = getComputedStyle(el);
          if (cs.display === "none" || cs.visibility === "hidden") continue;
          const r = el.getBoundingClientRect();
          if (r.width && r.height && r.height < 43.5) badTargets.push((el.getAttribute("aria-label") || el.className) + ":" + Math.round(r.height));
        }
        for (const inp of document.querySelectorAll("textarea, input")) {
          const fs = parseFloat(getComputedStyle(inp).fontSize);
          if (fs < 15.9) smallInput.push(inp.tagName + ":" + fs);
        }
      }
      const marked = {};
      for (const id of ["ans-inbox-po", "ans-member", "ans-owner"]) {
        const item = document.querySelector('[data-msg="' + id + '"]');
        const ans = item?.querySelectorAll(".gchat-msg-answer") || [];
        const times = item?.querySelectorAll("time.gchat-msg-time") || [];
        marked[id] = {
          answers: ans.length,
          times: times.length,
          dateTime: times[0]?.getAttribute("datetime") || null,
          text: (ans[0]?.textContent || "").trim(),
          role: ans[0]?.getAttribute("data-conversation-answer") || null,
        };
      }
      const unmarkedWithAnswer = [];
      for (const id of ["unmarked-quote", "auto-god-fake", "auto-habit"]) {
        const item = document.querySelector('[data-msg="' + id + '"]');
        if (item?.querySelector("[data-conversation-answer]")) unmarkedWithAnswer.push(id);
      }
      const a11yIssues = [];
      const log = document.querySelector('[role="log"]');
      if (!log || !log.getAttribute("aria-label")) a11yIssues.push("missing role=log aria-label");
      if (!ta || !ta.getAttribute("aria-label")) a11yIssues.push("missing composer aria-label");
      for (const sep of document.querySelectorAll('.gchat-msg-answer span[aria-hidden="true"]')) {
        if (!sep.textContent?.includes("·")) a11yIssues.push("unexpected hidden separator");
      }
      let keyboardFits = true;
      if (${mobile && keyboard}) {
        const cr = composer?.getBoundingClientRect();
        const sr = scroller?.getBoundingClientRect();
        keyboardFits = !!cr && !!sr && sr.bottom <= cr.top + 1 && cr.bottom <= bottom + 1;
      }
      return {
        overflow, clipped, badTargets, smallInput, marked, unmarkedWithAnswer, a11yIssues,
        draftValue: window.__getComposerDraft(),
        unrelatedDraft: window.__getUnrelatedDraft(),
        keyboardFits,
      };
    })()`)
    need(res.overflow.length === 0, `[${label}] Overflow: ${res.overflow.join(", ")}`)
    need(res.clipped.length === 0, `[${label}] Clipped attribution/time: ${res.clipped.join(", ")}`)
    need(res.badTargets.length === 0, `[${label}] Touch targets < 44px: ${res.badTargets.join(", ")}`)
    need(res.smallInput.length === 0, `[${label}] Phone input font-size < 16px: ${res.smallInput.join(", ")}`)
    need(res.unmarkedWithAnswer.length === 0, `[${label}] Unmarked items got attribution: ${res.unmarkedWithAnswer.join(", ")}`)
    need(res.a11yIssues.length === 0, `[${label}] Accessibility issues: ${res.a11yIssues.join(", ")}`)
    need(res.draftValue === "Keep my composer draft safe", `[${label}] Composer draft lost: ${res.draftValue}`)
    need(res.unrelatedDraft === "Keep unrelated Inbox draft", `[${label}] Unrelated Inbox draft lost: ${res.unrelatedDraft}`)
    need(res.keyboardFits, `[${label}] Composer/scroller overlapped with simulated keyboard`)

    assert.equal(res.marked["ans-inbox-po"]!.answers, 1)
    assert.equal(res.marked["ans-inbox-po"]!.times, 1)
    assert.equal(res.marked["ans-inbox-po"]!.role, "project-owner")
    assert.equal(res.marked["ans-inbox-po"]!.text, "Rafael Maximiliano Albuquerque-Monteiro · Project Owner · Answered")
    assert.ok(res.marked["ans-inbox-po"]!.dateTime, "Missing ISO dateTime on project-owner answer")

    assert.equal(res.marked["ans-member"]!.answers, 1)
    assert.equal(res.marked["ans-member"]!.times, 1)
    assert.equal(res.marked["ans-member"]!.role, "member")
    assert.equal(res.marked["ans-member"]!.text, "Elena · Member · Answered")
    assert.ok(res.marked["ans-member"]!.dateTime, "Missing ISO dateTime on member answer")

    assert.equal(res.marked["ans-owner"]!.answers, 1)
    assert.equal(res.marked["ans-owner"]!.times, 1)
    assert.equal(res.marked["ans-owner"]!.role, "global-owner")
    assert.equal(res.marked["ans-owner"]!.text, "Mario · Global owner · Answered")
    assert.ok(res.marked["ans-owner"]!.dateTime, "Missing ISO dateTime on global-owner answer")
  }

  for (const [w, h, mobile] of [[360, 740, true], [390, 844, true], [1440, 900, false]] as const) {
    await setViewport(w, h, mobile)
    await evalPage(`(() => { const c = document.querySelector(".chat"); if (c) c.scrollTop = c.scrollHeight; })()`)
    await Bun.sleep(100)
    await checkDomAndGeometry(`conversation-answer-${w}`, mobile, false)
    await captureShot(`conversation-answer-${w}.png`)
    if (w === 360) {
      await checkDomAndGeometry(`conversation-answer-${w}-keyboard`, true, true)
      await captureShot(`conversation-answer-${w}-keyboard.png`)
      await evalPage(`(() => { document.querySelector(".say textarea")?.blur(); document.documentElement.style.removeProperty("--vv-height"); })()`)
      await Bun.sleep(80)
    }
  }

  need(pageErrors.length === 0, `Page runtime errors: ${pageErrors.join("\n")}`)
  console.log("Conversation answer browser checks passed at 360, 390 and 1440 px.")
} finally {
  await cleanup()
}
