import assert from "node:assert/strict"
import type { Quest } from "../../src/types.ts"
import { findChromium, startIchor, withPage, type IchorServer } from "../page-kit.ts"
import { findWebKit, WebKitBrowser } from "../phone.ts"

type BrowserPage = {
  eval<T = unknown>(expression: string): Promise<T>
  waitFor(expression: string, label: string): Promise<void>
  reload(): Promise<void>
}

const sizes = [[360, 740], [390, 844], [1440, 900]] as const
const projects = ["Atlas", "Beacon", "Cedar", "Delta", ...Array.from({ length: 24 },
  (_, i) => `Workspace ${i} ${"LongProjectName".repeat(8)}`)].map((name, i) => ({
  id: "p" + i, name, branch: "main", url: `https://example.invalid/p${i}.git`, rule: "any",
  servers: [], models: { god: "", leader: "", party: "", judge: "", helper: "" }, push: "ask",
}))

function quest(n: number, project: string, question: boolean): Quest {
  const at = Date.now() - 60_000 + n
  const base = { id: "k" + n, n, project, round: 1, at, title: "Review " + n, goal: "Confirm scope" }
  return question ? {
    ...base, state: "working", questions: [{
      id: "q" + n, n: 1, who: "leader", thread: "t" + n, server: "test", at,
      kind: "asked", about: "other", state: "open", parts: [{ text: "What should ship?", choices: [] }],
    }],
  } : {
    ...base, state: "asking", plan: { summary: "Review the scope", tests: ["Check"], assumed: [], risks: [] },
  }
}

const initial = [quest(1, "p0", true), quest(2, "p0", false), quest(3, "p1", true),
  quest(4, "p1", false), quest(5, "p2", true)]

// Read fresh nodes on each poll, including across full page reloads.
const dom = `
  const one = s => document.querySelector(s), all = s => [...document.querySelectorAll(s)];
  const picker = one("select.ib-project"), root = one(".ib-page"), head = one(".ib-head");
  const tabs = all(".ib-filters [role=tab]"), cards = all(".ib-item");
  const editor = one('[data-entry="q1"] textarea.gask-input');
  const option = id => [...picker.options].find(o => o.value === id)?.text;
  const badges = all('[data-nav="inbox"] [data-tone="you"]');
`

async function journey(page: BrowserPage, app: IchorServer, width: number) {
  const run = (body: string) => page.eval(`(() => { ${dom} ${body} })()`)
  const wait = (condition: string, label: string) =>
    page.waitFor(`(() => { ${dom} return !!picker && (${condition}); })()`, label)
  const choose = async (id: string) => {
    await run(`picker.click(); picker.focus(); picker.value = "${id}"; picker.dispatchEvent(new Event("change", { bubbles: true }));`)
    await wait(`picker.value === "${id}"`, "selected project " + id)
  }
  const items = async (ids: number[], counts?: number[], selected = 0) => {
    const expected = ids.map(n => "k" + n).sort().join()
    await wait(`cards.map(c => c.dataset.quest).sort().join() === "${expected}" && ${counts
      ? `tabs.length === 3 && tabs[${selected}].getAttribute("aria-selected") === "true" &&
         tabs.map(t => t.querySelector(".gk-tab-count")?.textContent).join() === "${counts.join()}"`
      : '!one(".ib-filters")'}`, `cards [${expected}], tabs [${counts ?? ""}], selected ${selected}`)
  }
  // On phones the bottom bar and rail hide while a text field has focus, so the badge
  // elements stay in the DOM with their counts but have no visible rect.
  const badge = (n: number, whileTyping = false) => wait(`option("") === "All projects (${n})" && ${n
    ? `${whileTyping ? "badges.length > 0" : "badges.some(b => b.getClientRects().length)"} &&
       badges.every(b => b.textContent === "${n}")`
    : "badges.length === 0"}`, "global Inbox count " + n)
  const key = async (key: string, index: number) => {
    await run(`const tab = one('.ib-filters [aria-selected=true]'); tab.focus();
      tab.dispatchEvent(new KeyboardEvent("keydown", { key: "${key}", bubbles: true, cancelable: true }));`)
    await wait(`document.activeElement === tabs[${index}] && tabs[${index}].getAttribute("aria-selected") === "true"`,
      "keyboard focus and selection " + key)
  }
  const fits = `[document.documentElement, root, head].every(e => e.scrollWidth <= e.clientWidth + 1) &&
    [picker, ...tabs].every(e => {
      const r = e.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth + 1 && r.height >= 44 && r.width >= 44;
    })`
  const clear = `cards[0].getBoundingClientRect().top >= head.getBoundingClientRect().bottom - 1 &&
    cards[0].getBoundingClientRect().top < root.getBoundingClientRect().bottom - 44`
  const mixed = [2, 1, 1], total = [5, 3, 2]
  // Both the old and new Inbox render these cards. Wait for them first, then assert
  // the new picker exists, so the old Inbox fails cleanly instead of timing out.
  await page.waitFor(`(() => { ${dom}
    return cards.length === 5 && cards.map(c => c.dataset.quest).sort().join() === "k1,k2,k3,k4,k5"; })()`,
    "Inbox cards ready")
  assert.equal(await run("return !!picker"), true, "Inbox project picker is missing")
  await items([1, 2, 3, 4, 5], total)
  await badge(5)
  await wait(`innerWidth === ${width} && document.querySelector(".app > main")?.getAnimations().length === 0`,
    "viewport and page transition")
  assert.deepEqual(await run(`return [...picker.options].map(o => [o.value, o.text]).sort()`),
    [["", "All projects (5)"], ...projects.map(({ id, name }, i) => [id, `${name} (${[2, 2, 1][i] ?? 0})`])].sort())
  assert.deepEqual(await run("return tabs.map(t => t.querySelector('span').textContent)"), ["All", "Questions", "Decisions"])
  await run("picker.focus()")
  await wait(`document.activeElement === picker && picker.tabIndex >= 0 &&
    (picker.getAttribute("aria-label") === "Project" || [...picker.labels].some(l => l.innerText.trim() === "Project")) &&
    parseFloat(getComputedStyle(picker).fontSize) >= 16 && ${fits} && ${clear}`, "accessible picker and first card")
  // Five cards fit in two desktop columns, so add temporary height to prove the
  // sticky header against a real overflow instead of assuming the list scrolls.
  await run(`const spacer = document.createElement("div"); spacer.dataset.proof = "sticky";
    spacer.style.height = "1200px"; root.append(spacer); root.scrollTop = 160`)
  await wait(`root.scrollTop > 40 && getComputedStyle(head).position === "sticky" &&
    Math.abs(head.getBoundingClientRect().top - root.getBoundingClientRect().top) < 24`, "sticky filter after scrolling")
  await run('one("[data-proof=sticky]")?.remove(); root.scrollTop = 0')
  await key("ArrowRight", 1)
  await items([1, 3, 5], total, 1)
  await key("ArrowRight", 2)
  await items([2, 4], total, 2)
  await choose("p1")
  await items([4], mixed, 2)
  await badge(5)
  await key("Home", 0)
  await items([3, 4], mixed)
  await key("ArrowRight", 1)
  await items([3], mixed, 1)
  await choose("p0")
  await items([1], mixed, 1)
  await wait('option("p0") === "Atlas (2)" && option("p1") === "Beacon (2)"', "totals independent of kind")
  await key("End", 2)
  await items([2], mixed, 2)
  await choose("p2")
  await items([5])
  await choose("p27")
  await items([])
  await wait(`one(".ib-empty")?.innerText.includes("All projects") && ${fits}`, "long name and empty project recovery")
  await badge(5)
  await choose("")
  await items([1, 2, 3, 4, 5], total)
  await choose("p0")
  await items([1, 2], mixed)
  await key("ArrowRight", 1)
  await wait("editor && !editor.disabled && !editor.readOnly", "ready to answer")
  await run(`window.original = editor; editor.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, "Keep this draft");
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, data: "Keep this draft" }));
    editor.setSelectionRange(5, 9);`)
  const draft = 'editor?.value === "Keep this draft"'
  const steady = `${draft} && editor === window.original && document.activeElement === editor &&
    editor.selectionStart === 5 && editor.selectionEnd === 9 && picker.value === "p0"`
  const incoming = quest(6, "p0", true)
  app.ts.seed("quest", incoming)
  // The background count sees the new item while an answer is active; the page keeps its
  // snapshot until the editor lets go, so its node, focus, selection and filters stay.
  await wait('document.title === "(6) Ichor"', "live count 6 behind the active editor")
  await badge(5, true)
  await items([1], mixed, 1)
  await wait(steady, "live insertion preserves editor, focus and selection")
  await choose("p1")
  await items([3], mixed, 1)
  await badge(6)
  await choose("p0")
  await items([1, 6], [3, 2, 1], 1)
  await wait(draft, "draft after switching projects")
  await run(`window.original = editor; editor.focus(); editor.setSelectionRange(5, 9);`)
  await wait(`editor === window.original && document.activeElement === editor &&
    editor.selectionStart === 5 && editor.selectionEnd === 9`, "ready for live resolution")
  app.ts.seed("quest", { ...incoming, questions: incoming.questions!.map(q => ({
    ...q, state: "answered", answer: "Done", by: "owner", ended: Date.now(),
  })) })
  await wait('document.title === "(5) Ichor"', "live resolution behind the active editor")
  await badge(6, true)
  await items([1, 6], [3, 2, 1], 1)
  await wait(steady, "live resolution preserves editor, focus and selection")
  await choose("p1")
  await items([3], mixed, 1)
  await badge(5)
  await choose("p0")
  await items([1], mixed, 1)
  await wait(draft, "draft after switching projects and live resolution")
  await key("End", 2)
  await items([2], mixed, 2)
  await key("ArrowLeft", 1)
  await items([1], mixed, 1)
  await wait(draft, "draft after switching kinds")
  await page.reload()
  await items([1, 2], mixed)
  await wait(`picker.value === "p0" && ${draft}`, "project and draft after reload")

  const reveal = async () => {
    await key("End", 2)
    await items([2], mixed, 2)
    await run('location.hash = "inbox/q3"')
    await wait(`picker.value === "" && cards[0]?.dataset.entry === "q3" &&
      cards[0].contains(document.activeElement) && ${clear}`, "linked question above conflicting filters")
    await items([1, 2, 3, 4, 5], total)
  }
  await reveal()
  await run('all(`[data-nav="inbox"]`).find(b => b.getClientRects().length).click()')
  await wait('picker.value === "p0"', "temporary reveal retained the saved choice")
  await items([1, 2], mixed)
  await reveal()
  await choose("p2")
  await items([5])
  await run('all(`[data-nav="inbox"]`).find(b => b.getClientRects().length).click()')
  await wait('!location.hash && location.pathname.endsWith("/inbox")', "ordinary Inbox route")
  await page.reload()
  await items([5])
  await wait('picker.value === "p2"', "manual choice after reveal persisted")
  app.ts.remove("project", "p2")
  await wait('picker.value === "" && !option("p2")', "removed project forgotten")
  await items([1, 2, 3, 4], [4, 2, 2])
  app.ts.remove("quest", "k5")
  await badge(4)
  app.ts.seed("project", projects[2]!)
  await wait('option("p2") === "Cedar (0)" && picker.value === ""', "regaining access keeps All projects")
  for (const q of initial.slice(0, 4)) app.ts.seed("quest", { ...q, state: "stopped" })
  await badge(0)
  await items([])
  await wait('one(".ib-empty")?.innerText.includes("Nothing waits for you.")', "globally empty Inbox")
}

async function matrix(engine: "chromium" | "webkit", browser?: WebKitBrowser) {
  for (const [width, height] of sizes) {
    const mobile = width < 600
    const label = `[${engine} ${width}x${height}]`
    console.log(label, "Inbox project journey")
    const app = await startIchor({ docs: [
      ...projects.map(doc => ({ kind: "project", id: doc.id, doc })),
      ...initial.map(doc => ({ kind: "quest", id: doc.id, doc })),
    ] })
    try {
      if (browser) {
        const raw = await browser.newPage()
        try {
          const login = await fetch(`${app.url}/open/${app.key}`, { redirect: "manual" })
          const cookie = login.headers.getSetCookie().find(c => c.startsWith("ichor="))
          assert.ok(cookie, `WebKit login failed (HTTP ${login.status})`)
          await raw.setCookie("ichor", cookie.slice("ichor=".length).split(";")[0]!, app.url)
          await raw.setViewport(width, height, "dark", false, mobile)
          await raw.navigate(app.url + "/#inbox")
          // WebKit's navigate restores fixedLayout: true. Reapply the desktop viewport
          // after load so the page keeps full height at 1440 instead of zero-height app layout.
          if (!mobile) await raw.setViewport(width, height, "dark", false, mobile)
          await journey({
            ...raw,
            async reload() {
              await raw.eval("window.leavingInbox = true; setTimeout(() => location.reload(), 0)")
              await raw.waitFor("!window.leavingInbox && document.readyState === 'complete'", "new Inbox document")
            },
          }, app, width)
        } finally {
          await raw.close()
        }
      } else {
        await withPage({ viewport: { width, height, mobile, touch: mobile } }, async raw => {
          await app.signIn(raw, "inbox")
          await journey({
            eval: <T>(expr: string) => raw.eval<T>(expr),
            waitFor: async (expr, label) => { await raw.waitFor(expr, { label }) },
            reload: () => raw.reload(),
          }, app, width)
        })
      }
      console.log("ok", label, "projects, kinds, keyboard, layout, badges, live edits, drafts, links, removal and empty states")
    } finally {
      await app.close()
    }
  }
}

const args = process.argv.slice(2)
const requested = args.find(arg => !arg.startsWith("--"))
if (requested && requested !== "chromium" && requested !== "webkit") throw new Error("Expected chromium or webkit")
function unavailable(reason: string, required: boolean) {
  if (required) throw new Error(reason)
  console.log("skipped", reason)
}
if (!requested || requested === "chromium") {
  if (findChromium()) await matrix("chromium")
  else unavailable("Chromium unavailable", args.includes("--require-chromium"))
}
if (!requested || requested === "webkit") {
  const wk = findWebKit()
  if (!wk.bin) unavailable("WebKit unavailable: " + wk.why, args.includes("--require-webkit"))
  else {
    const browser = await WebKitBrowser.launch(wk.bin)
    try { await matrix("webkit", browser) } finally { await browser.close() }
  }
}
