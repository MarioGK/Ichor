/** Look at the same live counts on a narrow rail, in All Gods and on the phone bar. */
import assert from "node:assert/strict"
import { join } from "node:path"
import { liveProof } from "../../src/live-proof.ts"
import { fakeLive, god, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

if (!findChromium()) {
  if (process.argv.includes("--require-browser")) throw new Error("Navigation layout needs Chrome")
  console.log("Navigation layout skipped without Chrome.")
  process.exit(0)
}

const shots = process.env.ICHOR_NAV_SHOTS
const ago = (minutes: number) => Date.now() - minutes * 60_000

// The incoming list moves by a few pixels. Measure it in its final position,
// whether screenshots are enabled or not.
const settled = (page: Page) => page.waitFor(`document.fonts.status === "loaded" &&
  !document.querySelector(".app[data-pending]") &&
  !document.getAnimations().some(a => a.id.startsWith("ichor-view-"))`)

async function activate(page: Page, selector: string, touch: boolean) {
  const target = `document.querySelector(${JSON.stringify(selector)})`
  if (touch) {
    const point = await page.eval<[number, number]>(`(() => {
      const button = ${target}
      button.scrollIntoView({ block: "center" })
      const r = button.getBoundingClientRect()
      return [r.x + r.width / 2, r.y + r.height / 2]
    })()`)
    await page.tap(point)
  } else {
    await page.eval(target + ".focus()")
    await page.press("Enter")
  }
}

const report = "Status report"
const deployed = ago(24)
const commit = "a".repeat(40)
const target = "https://example.invalid/"
const live = await fakeLive({
  user: [{ id: "me", name: "Olive", role: "owner", at: 1, feast: Date.now(), looked: { news: ago(60) } }],
  project: [
    god("bryta", { name: "Bryta" }),
    god("ichor", { name: "Ichor", live: target }),
    god("terra", { name: "TerraScale", repos: [{ id: "extra", name: "Accounting", url: "https://example.invalid/book.git", branch: "main" }] }),
    god("notes", { name: "Cinder Notes" }),
    god("old", { archived: ago(4) }),
  ],
  message: [
    { id: "question", project: "bryta", from: "god", text: "Use the new invoice layout?", at: ago(1), asks: true },
    { id: "note", project: "ichor", from: "you", text: "Save my drafts on reconnect.", at: ago(4) },
    { id: "report", project: "terra", from: "god", text: "Export finished.", at: ago(65) },
    { id: "latest", project: "notes", from: "god", text: "Files are ready to review.", at: ago(88) },
  ],
  quest: [
    ...Array.from({ length: 12 }, (_, i) => quest(i + 1, "bryta", i < 4 ? "working" : "paused")),
    quest(13, "ichor", "asking", { title: "Keep drafts after reconnecting" }),
    ...Array.from({ length: 3 }, (_, i) => quest(i + 14, "ichor", "paused")),
    quest(17, "terra", "delivered", { title: "Export the monthly ledger", ended: ago(61) }),
    quest(18, "terra", "delivered", { title: report, report, ended: ago(62) }),
    quest(19, "ichor", "delivered", { title: "Find a note by title", built: "Search now finds notes by title.",
      ended: deployed, commit, liveProof: liveProof(commit, deployed, target) }),
    quest(20, "ichor", "delivered", { title: "Refresh records", ended: ago(80), commit }),
  ],
  server: ["north", "east", "west"].map(id => ({ id, on: true, load: { online: true, at: Date.now() } })),
})
const issues: string[] = []
try {
  await withPage({}, async page => {
    const show = async (name: string, width: number) => {
      await settled(page)
      if (shots && name === "directory") await page.waitFor('document.querySelector(".nw-card .gk-art-img")?.naturalWidth')
      if (shots) await page.shot(join(shots, `${name}-${width}.png`))
      const faults = await page.eval<string[]>(`(() => {
        const problems = []
        const shell = ".mn-rail, .mn-scroll, .mn-foot, .wd-page, .wd-head, .wd-body, .wd-god-row, .mn-phonebar, .mn-ptab"
        for (const el of document.querySelectorAll(shell)) {
          if (!el.clientWidth) continue
          if (el.scrollWidth > el.clientWidth + 1) problems.push(el.className + " overflows")
        }
        for (const el of document.querySelectorAll(":is(.mn-rail,.mn-phonebar,.wd-page) :is(button,input,[role=button])")) {
          const r = el.getBoundingClientRect()
          if (r.width && (r.height < 44 || r.width < 44)) problems.push(el.className + " under 44px")
        }
        for (const el of document.querySelectorAll(".mn-ptab-badge")) {
          const r = el.getBoundingClientRect(), tab = el.parentElement
          const icon = tab.firstElementChild.getBoundingClientRect(), t = tab.getBoundingClientRect()
          if (r.width && (r.x < t.x || r.right > t.right || (r.x < icon.right && r.right > icon.x && r.y < icon.bottom))) problems.push("badge covers icon or spills out")
        }
        for (const label of document.querySelectorAll(".mn-foot-btn[data-nav=settings] span:last-child")) {
          if (label.offsetHeight > parseFloat(getComputedStyle(label).lineHeight) + 1) problems.push("Settings wraps")
        }
        const long = document.querySelector(".mn-row[data-god=p0]")
        if (long?.offsetHeight > 120) problems.push("long name pushes following workspaces off screen")
        return problems
      })()`)
      issues.push(...faults.map(f => `${name} ${width}: ${f}`))
    }
    for (const width of [360, 390, 1440]) {
      const phone = width < 760
      await page.setViewport({ width, height: phone ? 844 : 900, mobile: phone, touch: phone })
      await page.goto(live.url)
      await page.waitFor('document.querySelectorAll(".wd-god-row").length === 4 && !!document.querySelector(".nw-card")')
      await show("directory", width)
      const text = (selector: string) => page.eval<string>(`document.querySelector("${selector}").innerText.replace(/\\s+/g," ").trim()`)
      const terra = await text(".wd-god-row[data-god=terra]")
      if (/\d+ live\b/.test(terra) || !terra.includes("1 delivered") || !terra.includes("1 answered")) issues.push(`${width}: ${terra}`)
      const ichor = await text(".wd-god-row[data-god=ichor]")
      if (!/1 live\b/.test(ichor) || !/1 delivered\b/.test(ichor)) issues.push(`${width}: release labels in ${ichor}`)
      if (phone) {
        // When the keyboard leaves, the phone bar must not shift a tapped
        // result or Show all between touchend and the browser's click.
        await page.setViewport({ width, height: 380, mobile: true, touch: true })
        await activate(page, ".wd-search-input", true)
        await page.keys("cinder")
        await page.waitFor('document.querySelector(".wd-sec-label .gk-num")?.textContent === "1 of 4"')
        await page.keys("x")
        await page.waitFor('!!document.querySelector(".wd-empty-search button")')
        await activate(page, ".wd-empty-search button", true)
        await page.waitFor('document.querySelectorAll(".wd-god-row").length === 4', { label: "One tap on Show all clears the search" })
        await page.setViewport({ width, height: 844, mobile: true, touch: true })
        console.log(`${width}×380px · search result count and one-tap Show all passed.`)
        await activate(page, ".mn-ptab[data-nav=menu]", true)
        await page.waitFor('document.querySelector(".app[data-view=menu] .mn-scroll")?.clientWidth')
      }
      await show("menu", width)
      const row = await text(".mn-row[data-god=bryta]")
      const summary = await text(".mn-world-sub")
      const height = await page.eval<number>('document.querySelector(".mn-row[data-god=bryta]").offsetHeight')
      console.log(`${width}px · All Gods "${summary}" · Bryta ${height}px "${row}"`)
      if (row.match(/1 needs you/g)?.length !== 1 || !row.includes("4 running") || !row.includes("8 waiting")) issues.push(`${width}: duplicate or lost count in ${row}`)
      assert.match(await text(".mn-row[data-god=notes]"), /God: Files are ready to review\./)
      assert.match(await text(".mn-row[data-god=terra]"), /2 repos/)
      if (height > 90) issues.push(`${width}: short name occupies ${height}px`)
      const active = phone ? ".mn-ptab" : ".mn-rail button"
      const selected = (target: string) => page.waitFor(`document.querySelectorAll('${active}[aria-current=page]').length === 1 &&
        document.querySelector('${target}[aria-current=page]')?.clientWidth`)
      await selected(phone ? ".mn-ptab[data-nav=menu]" : ".mn-world-btn")
      await activate(page, phone ? ".mn-row[data-god=bryta]" : ".wd-god-row[data-god=bryta]", phone)
      const chat = phone ? '.mn-ptab[data-nav="w/bryta/chat"]' : ".mn-row[data-god=bryta]"
      await selected(chat)
      await page.reload()
      await selected(chat)
      await page.eval("history.back()")
      await selected(phone ? ".mn-ptab[data-nav=menu]" : ".mn-world-btn")
      console.log(`${width}px · workspace selection, direct reload and Back passed.`)
    }
    // Reconnect after a change that the open page did not receive.
    live.quietly("message", "question", { asks: false })
    live.cut()
    await page.waitFor('document.querySelector(".mn-inbox .mn-badge")?.textContent === "1" && !document.querySelector(".mn-row[data-god=bryta] [data-tone=you]")')
    console.log("Reconnected with one remaining Inbox decision and no stale Bryta badge.")

    for (let i = 0; i < 100; i++) live.say("project", god("p" + i, { name: "Studio " + i }))
    live.change("project", "p0", { name: "Architecture".repeat(10) })
    for (let i = 0; i < 125; i++) live.say("message", { id: "ask" + i, project: "p0", from: "god", text: "Confirm revision " + i + "?", asks: true, at: ago(5) })
    await page.waitFor(`document.querySelectorAll(".wd-god-row").length === 104 &&
      document.querySelector(".mn-inbox .mn-badge")?.textContent === "126" &&
      document.querySelector(".wd-god-row[data-god=p0] .wd-god-badge")?.textContent === "125"`)
    for (const width of [1440, 760, 640, 390, 360, 320]) {
      await page.setViewport({ width, height: 844, mobile: width < 760, touch: width < 760 })
      await show("busy", width)
    }
    console.log("104 workspaces, 126 decisions and an unbroken name at 320, 360, 390, 640, 760 and 1440px.")
  })
} finally { live.close() }

// Leave the old quest permissions in place while the project role changes.
const member = await fakeLive({
  user: [{ id: "me", name: "Olive", role: "member", at: 1, feast: Date.now() }],
  project: [
    god("amber", { members: ["me"], projectOwner: true, repos: [{ id: "extra", url: "https://example.invalid/secret.git", branch: "main" }] }),
    god("cobalt", { members: ["me"] }),
  ],
  quest: [quest(1, "amber", "push?", { may: ["push"] })],
  message: [{ id: "ask", project: "cobalt", from: "god", text: "Release now?", at: ago(1), asks: true }],
})
try {
  await withPage({}, async page => {
    await page.setViewport({ width: 360, height: 700, mobile: true, touch: true })
    await page.goto(member.url)
    const fourTabs = 'document.querySelector(".mn-phonebar")?.dataset.cols === "4" && document.querySelector(".mn-ptab[data-nav=inbox] .mn-ptab-badge")?.textContent === "1"'
    await page.waitFor(fourTabs + ' && document.querySelectorAll(".wd-god-row").length === 2')
    assert.equal(await page.eval('document.querySelectorAll(".wd-need-row").length'), 1)
    assert.equal(await page.eval(`document.querySelectorAll('.mn-agents, .mn-add, [data-plan-open=grand], .mn-ptab[data-nav="menu/agents"]').length`), 0)
    assert(!await page.eval('document.querySelector(".wd-page").innerText.includes("Add God") || document.querySelector(".wd-page").innerText.includes("2 repos")'))
    await activate(page, ".mn-ptab[data-nav=menu]", true)
    await page.waitFor('document.querySelector(".mn-row[data-god=amber] [data-ask]")?.clientWidth')
    await settled(page)
    if (shots) await page.shot(join(shots, "project-owner-360.png"))
    member.change("project", "amber", { projectOwner: false })
    await page.waitFor('document.querySelector(".mn-phonebar")?.dataset.cols === "3" && !document.querySelector("[data-nav=inbox]")')
    const demoted = await page.eval<string>('document.querySelector(".mn-row[data-god=amber]").innerText')
    if (!demoted.includes("1 waiting") || await page.eval('!!document.querySelector(".mn-row [data-ask]")')) {
      issues.push("Old release decision after demotion: " + demoted)
    }
    if (shots) await page.shot(join(shots, "member-360.png"))
    member.quietly("project", "amber", { projectOwner: true })
    member.cut()
    await page.waitFor(fourTabs + ' && document.querySelector(".mn-row[data-god=amber] [data-ask]")?.clientWidth')
    console.log("Scoped Inbox and reconnect (4 → 3 → 4 tabs). After demotion: " + demoted.replace(/\s+/g, " "))
  })
} finally { member.close() }

assert.deepEqual(issues, [])
console.log("Navigation counts, delivery labels, taps, badge clearance and overflow passed.")
