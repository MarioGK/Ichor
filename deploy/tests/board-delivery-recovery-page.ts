/** Overlay this file on the comparison checkout for --capture=before.
 * Run --capture=after on the joined candidate. Without flags the old board must fail. */
import assert from "node:assert/strict"
import { homedir } from "node:os"
import { join } from "node:path"
import { moves } from "../../src/rights.ts"
import { questHref } from "../../src/web/places.ts"
import { fakeLive } from "../fake-live.ts"
import { byKey, project } from "../made-up.ts"
import { withPage, type Page } from "../page-kit.ts"

const capture = process.argv.find(arg => arg.startsWith("--capture="))?.slice(10)
assert.ok(capture === undefined || capture === "before" || capture === "after")
const before = capture === "before"
const target = {
  ...byKey.stuck_send!, tries: 2, commit: "a".repeat(40),
  title: "Keep the weekly reading list available on the train when the connection drops between stations",
}
const second = { ...byKey.stuck_live!, tries: 1, commit: "b".repeat(40) }
const twin = { ...target, id: "beacon-send", project: "beacon", title: "Update the harbor timetable" }
const unrelated = byKey.stuck_rounds!
const pending = byKey.push_ask!
const draft = "Check the branch before retrying"
const chat = ".gchat .write textarea"
const row = (id: string) => `article.gb-row[data-quest="${id}"]`
const shortcut = 'a[data-recovery="delivery"]'
const card = row(target.id)
const direct = card + " " + shortcut
const lv = `.gb-progress-recovery [data-quest="${target.id}"] a`
const href = (q: typeof target | typeof second) => questHref({ at: "w", id: q.project }, q.id)
const select = (css: string) => `document.querySelector(${JSON.stringify(css)})`
const visible = (css: string) => `[...document.querySelectorAll(${JSON.stringify(css)})].find(e => e.getClientRects().length)`

async function exercise(page: Page, width: number) {
  const live = await fakeLive({
    project: [{ ...project }, { ...project, id: twin.project, name: "Beacon" }],
    quest: structuredClone([twin, second, unrelated, pending, target]),
  })
  const quests = [target, second, twin, unrelated, pending]
  // Viewer permissions change between sessions. Compare every stored quest field.
  const snapshot = () => quests.map(q => {
    const { may, ...stored } = live.get("quest", q.id)
    return stored
  })
  const original = structuredClone(snapshot())
  const ready = (css: string) => page.waitFor(`!!${visible(css)}`, { label: css })
  const open = async (path: string, css: string) => {
    await page.goto(live.url + path)
    await ready(css)
  }
  const checkState = async (stage: string) => {
    assert.deepEqual(snapshot(), original, stage + " changed attempts, approval or history")
    // Opening the quest reads the current viewer's watch. A watch toggle,
    // deadline change or even a read of the same-numbered twin is a failure.
    const orders = live.orders.map(packet => {
      const { order, ack, ...body } = packet
      // Desktop also opens chat, which subscribes to this workspace's history.
      if (packet.admin) {
        const { requestId } = packet.admin as { requestId?: string }
        assert.ok(requestId && typeof requestId === "string")
        assert.deepEqual(packet, { admin: { kind: "history", project: target.project, requestId } }, stage)
        return ["admin.history", target.project]
      }
      // The menu reads unfinished plans. Starting or editing one is a write.
      if (order === "brainstorm") {
        assert.ok(typeof ack === "string" && ack.length > 0, stage + " missing plan acknowledgement")
        assert.deepEqual(body, { action: "resume", include: "unfinished", ticket: ack }, stage + " unexpected plan action")
        return ["brainstorm", "resume"]
      }
      if (order === "quest.watch") {
        assert.deepEqual(body, { id: target.id }, stage + " changed watch settings or selected a different quest")
        assert.ok(typeof ack === "string" && ack.length > 0, stage + " missing watch acknowledgement id")
      } else assert.ok(["look", "older", "feast", "typing"].includes(String(order)), stage + " sent " + String(order))
      return [order, packet.what]
    })
    assert.ok(await page.eval(`Object.values(localStorage).some(value => value.includes(${JSON.stringify(draft)}))`), stage + " lost draft")
    console.log({ width, stage, orders, recoveryMutations: 0, tries: target.tries, approval: pending.state, events: target.events?.length, draft: "preserved" })
  }
  const frame = async (scene: string, css: string) => {
    await ready(css)
    await page.eval(`${visible(css)}.scrollIntoView({block:"center",behavior:"instant"})`)
    await page.waitFor(`document.fonts.status === "loaded"`)
    await Bun.sleep(250)
    const metrics = await page.eval<{
      x: number; y: number; height: number; width: number; clearance: number; overflow: number
      focused: boolean; reachable: boolean; titleHeight?: number; titleWidth?: number; titleScrollWidth?: number
    }>(`(() => {
      const el = ${visible(css)}, r = el.getBoundingClientRect()
      const x = r.left+r.width/2, y = r.top+r.height/2
      const bar = document.querySelector(".mn-phonebar")?.getBoundingClientRect()
      const title = ${select(card + " .gb-row-title")}
      return { x, y, height:r.height, width:r.width, clearance:(bar?.height ? bar.top : innerHeight)-r.bottom,
        overflow:document.documentElement.scrollWidth-innerWidth, focused:el === document.activeElement,
        reachable:el.contains(document.elementFromPoint(x,y)), titleHeight:title?.offsetHeight, titleScrollHeight:title?.scrollHeight,
        titleLineHeight:title && getComputedStyle(title).lineHeight,
        titleWidth:title?.clientWidth, titleScrollWidth:title?.scrollWidth }
    })()`)
    console.log(width, scene, JSON.stringify(metrics))
    if (capture) {
      const file = join(homedir(), "ichor/shots", `delivery-${capture}-${width}-${scene}.png`)
      await page.shot(file)
      console.log(file)
    }
    assert.ok(metrics.overflow <= 1, scene + " horizontal overflow")
    return metrics
  }
  const activate = async (css: string, scene: string) => {
    const keyboard = width === 1440
    if (keyboard) {
      await page.eval(`${visible(css)}.focus()`)
      if (css === direct) {
        await page.press("Tab", { shift: true })
        await page.press("Tab")
      }
    }
    const box = await frame(scene, css)
    assert.ok(box.reachable && box.clearance >= -1, scene + " covered")
    if (css === direct) assert.ok(box.height >= 44 && box.width >= 44, "card touch target")
    if (keyboard) {
      assert.ok(box.focused, scene + " keyboard focus")
      await page.press("Enter")
    } else await page.tap(box)
  }
  const destination = `.gq-page[data-quest="${target.id}"][data-state="stuck"]`
  const visit = async (css: string, scene: string) => {
    assert.equal(await page.eval(`${select(css)}.getAttribute("href")`), href(target))
    await activate(css, scene)
    await ready(destination)
    assert.equal(await page.eval("location.pathname"), `/${target.project}/${target.n}`)
    assert.equal(await page.eval(`${select(destination + " h1")}.textContent`), target.title)
    console.log(width, scene, "selected", await page.eval(`[location.pathname, ${select(destination)}.dataset.quest]`))
    await page.waitFor(`[...${select(destination)}.querySelectorAll("button")].some(b =>
      b.getClientRects().length && !b.disabled && b.textContent.trim() === "Try again")`, { label: "visible recovery control" })
    await frame(scene + "-quest", destination + " .gk-you-moves")
    await checkState(scene + " opened")
    const details = destination + " .gq-dev-details"
    await activate(details + " > summary", scene + "-details")
    await ready(details + " .gq-timeline")
    assert.ok(await page.eval(`${visible(details)}.innerText.includes("non-fast-forward")`))
    await frame(scene + "-history", details + " .gq-timeline")
    if (css === direct) await page.eval("history.back()")
    else await activate(destination + ' button[aria-label="Back to the quest board"]', "back")
    await ready(card)
    assert.equal(await page.eval("location.pathname"), "/lantern/board")
    await checkState(scene + " Back")
  }
  try {
    await open("/lantern/chat", chat)
    await page.eval(`${select(chat)}.focus()`)
    await page.cdp("Input.insertText", { text: draft })
    await page.waitFor(`${select(chat)}.value === ${JSON.stringify(draft)}`)
    await open("/lantern/board", card)
    await checkState("baseline")
    await ready(row(second.id))
    await ready(card + ' .gb-row-main[aria-expanded="false"]')
    assert.equal(await page.eval(`${select(".gb-progress")}.open`), false)
    for (const q of [pending, unrelated]) {
      await ready(row(q.id))
      assert.equal(await page.eval(`!!${select(row(q.id) + " " + shortcut)}`), false)
    }
    if (before) {
      assert.equal(await page.eval(`!!${select(".gb-row " + shortcut)}`), false)
      await frame("board", card)
    } else {
      for (const q of [target, second]) {
        const link = row(q.id) + " " + shortcut
        assert.deepEqual(await page.eval(`[...document.querySelectorAll(${JSON.stringify(link)})].map(a =>
          [a.textContent.trim(), a.getAttribute("href"), a.tabIndex])`), [["Recover delivery", href(q), 0]], q.title)
      }
      await visit(direct, "board")
    }
    await activate(".gb-progress > summary", "level")
    await ready(lv)
    assert.equal(await page.eval(`${select(lv)}.textContent.trim()`), "Recover delivery")
    await visit(lv, "lv")
    await open("/lantern/chat", chat)
    await page.waitFor(`${select(chat)}.value === ${JSON.stringify(draft)}`, { label: "restored unsent draft" })

    for (const role of ["member", "projectOwner", "guest"]) {
      live.quietly("user", "me", { role: role === "guest" ? "guest" : "member" })
      live.quietly("project", project.id, { projectOwner: role === "projectOwner" })
      for (const q of quests) live.quietly("quest", q.id, {
        may: role === "guest" ? [] : moves(q, "me", role === "projectOwner" && q.project === project.id),
      })
      const board = role === "guest" ? "main.center" : card
      await open("/lantern/board", board)
      await frame(role, board)
      assert.equal(await page.eval(`!!${select(".gb-row " + shortcut)}`), false, role)
      assert.equal(await page.eval(`[...document.querySelectorAll(".gb-row")].some(r => r.innerText.includes("Recover delivery"))`), false, role)
      await open(`/lantern/${target.n}`, role === "guest" ? "main.center" : destination)
      assert.equal(await page.eval(`!!${select(destination)}`), role !== "guest", role)
      console.log(width, role, "shortcut denied, ordinary quest access", role !== "guest")
    }
    await checkState("viewer checks")
  } finally {
    live.close()
  }
}

for (const [width, height] of [[360, 740], [390, 844], [1440, 900]] as const) {
  await withPage({ viewport: { width, height, mobile: width < 700 } }, page => exercise(page, width))
}
