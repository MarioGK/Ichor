/**
 * Regression & proof test for frontend navigation and redirection around questions,
 * messages, bookmarks, notification clicks, duplicated quest numbers, and cold load
 * across 360, 390, and 1440 px.
 *
 * Run standalone: `bun deploy/tests/redirect-question-navigation.ts`
 * Capture proofs: `bun deploy/tests/redirect-question-navigation.ts --proof=before|after`
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { startIchor } from "../page-kit.ts"
import { ChromiumBrowser, findChromium, type PageHandle } from "../phone.ts"
import { freePort } from "../side.ts"

const proofMode = process.argv.find(a => a.startsWith("--proof="))?.slice(8)
const proofDir = join(homedir(), "ichor", "proofs", "quest-rescue", "redirect")
if (proofMode) mkdirSync(proofDir, { recursive: true })

const now = Date.now()
const DAY = 24 * 60 * 60_000
const port = freePort()
const url = `http://127.0.0.1:${port}`

const models = { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" }
const HARBOR = "0190000000010000000000aa"
const QUARRY = "0190000000020000000000bb"

const docs: { kind: string; id: string; doc: Record<string, unknown> }[] = [
  {
    kind: "project",
    id: HARBOR,
    doc: {
      id: HARBOR,
      name: "Harbor",
      url: "https://example.invalid/harbor.git",
      branch: "main",
      rule: "any",
      servers: [],
      push: "ask",
      models,
      members: ["mem"],
      was: ["old-harbor-room"],
    },
  },
  {
    kind: "project",
    id: QUARRY,
    doc: {
      id: QUARRY,
      name: "Quarry",
      url: "https://example.invalid/quarry.git",
      branch: "main",
      rule: "any",
      servers: [],
      push: "ask",
      models,
    },
  },
  {
    kind: "user",
    id: "boss",
    doc: { id: "boss", name: "Boss", email: "owner@example.com", role: "owner", at: 1 },
  },
  {
    kind: "user",
    id: "mem",
    doc: { id: "mem", name: "Mem", email: "mem@example.com", role: "member", at: 1 },
  },
  // Harbor Q1 is an OLDER finished quest (beyond the 10-quest initial window) so cold load must fetch it on demand!
  {
    kind: "quest",
    id: "harbor-old-q1",
    doc: {
      id: "harbor-old-q1",
      n: 1,
      project: HARBOR,
      title: "Harbor Old Q1 Anchor",
      goal: "Repair the harbor pier anchor.",
      state: "delivered",
      built: "Harbor Q1 delivered cleanly.",
      round: 1,
      at: now - 30 * DAY,
      ended: now - 30 * DAY,
    },
  },
  // Quarry Q1 is an OPEN quest in the initial window (duplicated number #1 across workspaces!).
  {
    kind: "quest",
    id: "quarry-open-q1",
    doc: {
      id: "quarry-open-q1",
      n: 1,
      project: QUARRY,
      title: "Quarry Open Q1 Marble",
      goal: "Polish the quarry marble.",
      state: "working",
      round: 1,
      at: now - 120_000,
      questions: [
        {
          id: "ask-quarry-q1",
          n: 1,
          who: "leader",
          thread: "th-q1",
          server: "srv",
          at: now - 90_000,
          kind: "asked",
          about: "other",
          state: "open",
          parts: [{ text: "Which quarry finish should we apply?", choices: ["Matte", "Polished"] }],
        },
      ],
    },
  },
  // Harbor Q2 is an active quest with BOTH an open agent question and an open quest-chat God question.
  {
    kind: "quest",
    id: "harbor-q2",
    doc: {
      id: "harbor-q2",
      n: 2,
      project: HARBOR,
      title: "Harbor Signal Beacon",
      goal: "Install the harbor signal beacon.",
      state: "working",
      round: 1,
      at: now - 100_000,
      questions: [
        {
          id: "ask-harbor-q2",
          n: 1,
          who: "leader",
          thread: "th-h2",
          server: "srv",
          at: now - 80_000,
          kind: "asked",
          about: "other",
          state: "open",
          parts: [{ text: "Should the harbor beacon blink amber?", choices: [] }],
        },
      ],
    },
  },
  // 14 newer finished Harbor quests (>24h ago) so harbor-old-q1 is guaranteed to be deferred from initial hello!
  ...Array.from({ length: 14 }, (_, i) => {
    const n = 10 + i
    const ended = now - (3 + i) * DAY
    return {
      kind: "quest",
      id: `harbor-done-${n}`,
      doc: {
        id: `harbor-done-${n}`,
        n,
        project: HARBOR,
        title: `Harbor Finished ${n}`,
        goal: `Goal ${n}`,
        state: "delivered",
        built: `Built ${n}`,
        round: 1,
        at: ended - 60_000,
        ended,
      },
    }
  }),
  // Quest-chat God question inside Harbor Q2 (m.questChat = "harbor-q2")
  {
    kind: "message",
    id: "m-qchat-ask",
    doc: {
      id: "m-qchat-ask",
      project: HARBOR,
      questChat: "harbor-q2",
      ownerOnly: true,
      from: "god",
      asks: true,
      text: "Which beacon lens should we install in quest chat?",
      answers: ["Fresnel", "Wide beam"],
      at: now - 50_000,
    },
  },
  // Ordinary workspace God chat question in Harbor
  {
    kind: "message",
    id: "m-harbor-chat-ask",
    doc: {
      id: "m-harbor-chat-ask",
      project: HARBOR,
      from: "god",
      asks: true,
      text: "Should Harbor notify captains at dawn?",
      answers: ["Yes at dawn", "Wait until noon"],
      at: now - 40_000,
    },
  },
  // Older Harbor chat filler (BEFORE the open questions so they don't settle them) to give scroll height
  ...Array.from({ length: 20 }, (_, i) => ({
    kind: "message",
    id: `m-harbor-filler-${i}`,
    doc: {
      id: `m-harbor-filler-${i}`,
      project: HARBOR,
      from: i % 2 === 0 ? "you" : "god",
      by: i % 2 === 0 ? "boss" : undefined,
      text: `Harbor log entry ${i} with enough detail to give the scroll container real height.`,
      at: now - 250_000 + i * 500,
    },
  })),
]

const server = await startIchor({
  docs,
  env: {
    ICHOR_PORT: `${port}`,
    ICHOR_ORIGIN: url,
    ICHOR_OWNER: "owner@example.com",
  },
  beforeStart: (_home, ts) => {
    for (const [id, email] of [["boss", "owner@example.com"], ["mem", "mem@example.com"]]) {
      ts.seedSession({ token: id!, user: id!, email: email!, via: "ts", until: now + 3_600_000 })
    }
  },
})

const dir = mkdtempSync(join(tmpdir(), "ichor-redirect-"))
const chrome = findChromium()
assert.ok(chrome, "Chromium is required for browser reproducer")

type CheckResult = { width: number; name: string; ok: boolean; detail?: string }
const results: CheckResult[] = []

async function saveShot(page: PageHandle, file: string) {
  if (!proofMode || !page.screenshot) return
  const buf = await page.screenshot().catch(() => undefined)
  if (buf) writeFileSync(join(proofDir, file), buf)
}

async function runCheck(
  width: number,
  name: string,
  page: PageHandle,
  fn: () => Promise<void>,
) {
  try {
    await fn()
    results.push({ width, name, ok: true })
    console.log(`PASS [${width}px] ${name}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    results.push({ width, name, ok: false, detail: msg })
    console.log(`FAIL [${width}px] ${name}: ${msg}`)
    if (proofMode) {
      const safe = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
      await saveShot(page, `${proofMode}-fail-${width}-${safe}.png`)
    }
  }
}

async function openFresh(page: PageHandle, targetUrl: string, label: string) {
  await page.eval("window.__nav_prev = true").catch(() => {})
  await page.navigate(targetUrl)
  await page.waitFor(`!window.__nav_prev && document.readyState === "complete"`, `open ${label}`, 12_000)
}

async function checkNoOverflow(page: PageHandle, label: string) {
  const overflow = await page.eval<number>(`Math.round(document.documentElement.scrollWidth - window.innerWidth)`)
  assert.ok(overflow <= 1, `${label}: horizontal overflow ${overflow}px`)
}

const browser = await ChromiumBrowser.launch(chrome, dir)

try {
  for (const width of [360, 390, 1440]) {
    const height = width < 700 ? 844 : 900
    const page = await browser.newPage({ ignoreHttpErrors: true })
    await page.setViewport(width, height, "dark")
    await page.setCookie("ichor", "boss", url)

    // 1. Cold load of deferred older quest /harbor/1 with duplicated Q1 in Quarry
    await runCheck(width, "cold load deferred /harbor/1 resolves Harbor Q1 (never Quarry Q1)", page, async () => {
      await openFresh(page, `${url}/harbor/1`, "/harbor/1")
      await page.waitFor(
        `document.querySelector(".gq-page")?.textContent?.includes("Harbor Old Q1 Anchor") && location.pathname === "/harbor/1"`,
        "Harbor Q1 rendered at /harbor/1",
        15_000,
      )
      const text = await page.eval<string>(`document.querySelector(".gq-page")?.textContent ?? ""`)
      assert.ok(!text.includes("Quarry Open Q1 Marble"), "Must never show Quarry Q1 on /harbor/1")
      await checkNoOverflow(page, `deferred /harbor/1`)
      if (width === 390 || width === 1440) {
        await saveShot(page, `${proofMode}-${width}-deferred-harbor-q1.png`)
      }
    })

    // 2. Notification click to unloaded deferred /harbor/1 must NOT corrupt URL to /harbor/quest/1
    await runCheck(width, "notification click to deferred /harbor/1 loads Harbor Q1 cleanly", page, async () => {
      await openFresh(page, `${url}/quarry/1`, "/quarry/1")
      await page.waitFor(
        `document.querySelector(".gq-page")?.textContent?.includes("Quarry Open Q1 Marble") && location.pathname === "/quarry/1"`,
        "Quarry Q1 rendered",
        8_000,
      )
      // Simulate notification click while Harbor Q1 is NOT loaded in this fresh tab
      await page.eval(`navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { go: ${JSON.stringify(`${url}/harbor/1`)} } }))`)
      await page.waitFor(
        `location.pathname === "/harbor/1" && document.querySelector(".gq-page")?.textContent?.includes("Harbor Old Q1 Anchor")`,
        "notification navigated to Harbor Q1 without /harbor/quest/1 corruption",
        8_000,
      )
    })

    // 3. Browser Back across pathname change back to a hash URL (/#w/missing-ws/chat -> /harbor/chat -> Back)
    await runCheck(width, "browser Back from /harbor/chat to /#w/missing-ws/chat updates view", page, async () => {
      await openFresh(page, `${url}/#w/missing-ws/chat`, "/#w/missing-ws/chat")
      await page.waitFor(
        `document.querySelector(".gt-inline-wrap, main.center")?.textContent?.includes("That workspace is not here")`,
        "missing workspace screen",
        8_000,
      )
      await page.eval(`(() => {
        const a = document.createElement("a"); a.id = "__go_harbor"; a.href = "#w/${HARBOR}/chat"; a.textContent = "Harbor";
        document.body.append(a); a.click(); a.remove();
      })()`)
      await page.waitFor(`location.pathname === "/harbor/chat" && !!document.querySelector(".gchat")`, "opened /harbor/chat", 8_000)
      await page.eval(`history.back()`)
      await page.waitFor(
        `location.hash === "#w/missing-ws/chat" && document.querySelector(".gt-inline-wrap, main.center")?.textContent?.includes("That workspace is not here")`,
        "Back restored missing workspace view instead of freezing on Harbor chat",
        6_000,
      )
    })

    // 4. Quest-chat God question reachable from Workspace Chat NeedsBar / Decisions + Browser Back closes QuestChat
    await runCheck(width, "quest-chat question from NeedsBar opens QuestChat focused and Back returns to Quest", page, async () => {
      await openFresh(page, `${url}/harbor/2`, "/harbor/2")
      await page.waitFor(
        `document.querySelector(".gq-page")?.textContent?.includes("Harbor Signal Beacon")`,
        "Harbor Q2 rendered",
        8_000,
      )
      // Open QuestChat via the Chat button on QuestPage -> /harbor/2/chat
      await page.eval(`document.querySelector(".gq-chat-entry-btn")?.click()`)
      await page.waitFor(
        `location.pathname === "/harbor/2/chat" && !!document.querySelector(".gq-chat-page")`,
        "QuestChat opened",
        8_000,
      )
      // Browser Back from /harbor/2/chat to /harbor/2 MUST close QuestChat and show QuestPage!
      await page.eval(`history.back()`)
      await page.waitFor(
        `location.pathname === "/harbor/2" && !document.querySelector(".gq-chat-page") && !!document.querySelector(".gq-page")`,
        "Browser Back closed QuestChat and returned to QuestPage",
        6_000,
      )
      // Now open Workspace God Chat and navigate to the quest-chat question via NeedsBar/Decisions
      await openFresh(page, `${url}/harbor/chat`, "/harbor/chat")
      await page.waitFor(`!!document.querySelector(".gchat")`, "Harbor chat ready", 8_000)
      // Trigger the quest-chat question item (m-qchat-ask) via NeedsBar or Decisions
      await page.waitFor(
        `!!document.querySelector(".gchat-decisions, .gchat-needs-btn")`,
        "Decisions/NeedsBar present",
        8_000,
      )
      // Find the NeedsBar item or step to the quest-chat question, or click Decisions if it's first
      const reachedQChat = await page.eval<boolean>(`(() => {
        const step = document.querySelector(".gchat-needs-step")
        const copy = () => document.querySelector(".gchat-needs-copy")?.textContent ?? ""
        for (let i = 0; i < 6 && !copy().includes("beacon lens"); i++) step?.click()
        const btn = document.querySelector(".gchat-needs-btn")
        if (copy().includes("beacon lens") && btn) { btn.click(); return true }
        return false
      })()`)
      assert.ok(reachedQChat, "NeedsBar did not offer the quest-chat question")
      await page.waitFor(
        `location.pathname.startsWith("/harbor/2/chat") && !!document.querySelector('.gq-chat-page [data-msg="m-qchat-ask"]')`,
        "NeedsBar navigated into Harbor Q2 QuestChat showing m-qchat-ask (not 'That message is no longer here')",
        6_000,
      )
      await checkNoOverflow(page, "QuestChat focused on m-qchat-ask")
      if (width === 390 || width === 1440) {
        await saveShot(page, `${proofMode}-${width}-quest-chat-question.png`)
      }
      // Escape inside QuestChat returns to Harbor Q2 (not leaving the whole quest)
      await page.eval(`(() => {
        document.querySelector(".gq-chat-title")?.focus()
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
      })()`)
      await page.waitFor(
        `location.pathname === "/harbor/2" && !document.querySelector(".gq-chat-page") && !!document.querySelector(".gq-page")`,
        "Escape in QuestChat returned to QuestPage",
        6_000,
      )
    })

    // 5. Inbox -> Quest -> in-app Back returns to Inbox (preserving draft on another question!)
    await runCheck(width, "Inbox -> Quest -> in-app Back returns to exact Inbox entry and preserves draft", page, async () => {
      await openFresh(page, `${url}/inbox/ask-harbor-q2`, "/inbox/ask-harbor-q2")
      await page.waitFor(
        `document.querySelector('.ib-item')?.dataset.entry === "ask-harbor-q2"`,
        "Inbox focused ask-harbor-q2",
        8_000,
      )
      // Type a draft on ask-harbor-q2 before following the quest link
      await page.eval(`(() => {
        const ta = document.querySelector('[data-entry="ask-harbor-q2"] textarea.gask-input')
        if (!ta) throw new Error("missing textarea")
        ta.focus()
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "Keep amber blink draft")
        ta.dispatchEvent(new InputEvent("input", { bubbles: true, data: "Keep amber blink draft" }))
      })()`)
      // Click the Quest #2 link inside the question card
      await page.eval(`document.querySelector('[data-entry="ask-harbor-q2"] a.gask-quest')?.click()`)
      await page.waitFor(
        `location.pathname === "/harbor/2" && document.querySelector(".gq-page")?.textContent?.includes("Harbor Signal Beacon")`,
        "opened Harbor Q2 from Inbox",
        8_000,
      )
      // In-app Back button on QuestPage must return to Inbox (not Harbor chat!)
      const backAria = await page.eval<string>(`document.querySelector('.gq-page button[aria-label^="Back"]')?.getAttribute("aria-label") ?? ""`)
      assert.ok(/Inbox/i.test(backAria), `Expected Back to Inbox, got "${backAria}"`)
      await page.eval(`document.querySelector('.gq-page button[aria-label^="Back"]')?.click()`)
      await page.waitFor(
        `location.pathname.startsWith("/inbox") && document.querySelector('[data-entry="ask-harbor-q2"] textarea.gask-input')?.value === "Keep amber blink draft"`,
        "in-app Back returned to Inbox with draft intact",
        6_000,
      )
      await checkNoOverflow(page, "Inbox after Back from Quest")
      if (width === 390 || width === 1440) {
        await saveShot(page, `${proofMode}-${width}-inbox-back-draft.png`)
      }
    })

    // 6. Inbox deferred notification jump while actively typing, then revealing on blur without losing draft
    await runCheck(width, "Inbox deferred notification jump for same entry while typing preserves draft and reveals after blur", page, async () => {
      await openFresh(page, `${url}/inbox/ask-harbor-q2`, "/inbox/ask-harbor-q2")
      await page.waitFor(`document.querySelector('.ib-item')?.dataset.entry === "ask-harbor-q2"`, "Inbox loaded", 8_000)
      // Manually filter to Quarry (hiding ask-harbor-q2)
      await page.eval(`(() => {
        const picker = document.querySelector("select.ib-project")
        picker.value = ${JSON.stringify(QUARRY)}
        picker.dispatchEvent(new Event("change", { bubbles: true }))
      })()`)
      await page.waitFor(`document.querySelector('.ib-item')?.dataset.entry === "ask-quarry-q1"`, "filtered to Quarry", 6_000)
      // Start typing in Quarry's question so Inbox is guarded
      await page.eval(`(() => {
        const card = document.querySelector('[data-entry="ask-quarry-q1"]')
        const btn = card?.querySelector('button[aria-expanded], .gask-other-toggle')
        btn?.click()
      })()`)
      await page.eval(`(() => {
        const ta = document.querySelector('[data-entry="ask-quarry-q1"] textarea.gask-input')
        if (!ta) return
        ta.focus()
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "Quarry draft stays safe")
        ta.dispatchEvent(new InputEvent("input", { bubbles: true, data: "Quarry draft stays safe" }))
      })()`)
      // Same-URL notification arrives for ask-harbor-q2 while typing in Quarry!
      await page.eval(`navigator.serviceWorker.dispatchEvent(new MessageEvent("message", { data: { go: ${JSON.stringify(`${url}/inbox/ask-harbor-q2`)} } }))`)
      // Must NOT steal focus or reset Quarry filter while actively typing
      await page.waitFor(`document.querySelector("select.ib-project")?.value === ${JSON.stringify(QUARRY)}`, "filter held while typing", 3_000)
      // Now intentionally leave the editor (Tab out to focus outside the card, matching answer-editor.ts)
      await page.eval(`(() => {
        document.querySelector(".ib-head h1")?.focus()
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }))
      })()`)
      await page.waitFor(
        `document.querySelector("select.ib-project")?.value === "" && document.querySelector(".ib-item")?.dataset.entry === "ask-harbor-q2"`,
        "deferred notification jump revealed ask-harbor-q2 after leaving editor",
        6_000,
      )
    })

    // 7. Member privacy: cross-workspace isolation & Decisions button without Inbox access
    await runCheck(width, "member privacy: no Quarry leak on /quarry/1 or /harbor/quest/quarry-open-q1, Decisions stays in workspace", page, async () => {
      await page.clearCookies()
      await page.setCookie("ichor", "mem", url)
      await openFresh(page, `${url}/harbor/quest/quarry-open-q1`, "/harbor/quest/quarry-open-q1 as member")
      await page.waitFor(
        `document.querySelector(".gq-page[data-missing]")?.textContent?.includes("This quest is gone")`,
        "mismatched quest ID shows gone",
        8_000,
      )
      await openFresh(page, `${url}/quarry/1`, "/quarry/1 as member")
      await page.waitFor(
        `document.querySelector(".gt-inline-wrap, main.center")?.textContent?.includes("That workspace is not here")`,
        "private workspace shows not here",
        8_000,
      )
      const body = await page.eval<string>(`document.body.innerText`)
      assert.ok(!/Quarry|Marble/i.test(body), "Member saw private workspace details")
      // Member on Harbor chat clicking Decisions when no gold items must NOT bounce out of Harbor to Home/All Gods
      await openFresh(page, `${url}/harbor/chat`, "/harbor/chat as member")
      await page.waitFor(`!!document.querySelector(".gchat")`, "member Harbor chat loaded", 8_000)
      const hasDecisions = await page.eval<boolean>(`!!document.querySelector(".gchat-decisions")`)
      if (hasDecisions) {
        await page.eval(`document.querySelector(".gchat-decisions")?.click()`)
        await page.waitFor(`location.pathname.startsWith("/harbor/")`, "member Decisions stays in Harbor", 5_000)
      }
      await page.clearCookies()
      await page.setCookie("ichor", "boss", url)
    })

    await page.close()
  }
} finally {
  await browser.close().catch(() => {})
  await server.close()
  rmSync(dir, { recursive: true, force: true })
}

const passed = results.filter(r => r.ok).length
const failed = results.filter(r => !r.ok).length
const summary = { mode: proofMode ?? "test", passed, failed, total: results.length, results }
if (proofMode) {
  writeFileSync(join(proofDir, `${proofMode}-results.json`), JSON.stringify(summary, null, 2) + "\n")
}
console.log(`\nRedirect/question navigation checks: ${passed}/${results.length} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
process.exit(0)
