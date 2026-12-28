/** Production page, sockets and private storage. Seed finished God replies so no live provider or real workspace is needed. */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import type { PlanDraft, PlanReply } from "../../src/plan-draft.ts"
import { project } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage } from "../page.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.env.ICHOR_TEST !== "1") throw new Error("Planning proof needs Chrome.")
  console.log("Planning browser checks skipped because Chrome is unavailable.")
  process.exit(0)
}
const projects = [{ ...project, id: "ichor", name: "Ichor" }, { ...project, id: "terra", name: "TerraScale", push: "alone" }]
const owner = { id: "owner", role: "owner", email: "owner@example.com", name: "Owner", at: 1 }
const app = await startIchor({
  docs: [{ kind: "user", doc: owner }, ...projects.map(doc => ({ kind: "project", doc }))],
  sessions: [{ token: "planning", user: owner.id, email: owner.email }],
})
const browser = await startBrowser({ chromeBin })
const dir = process.env.ICHOR_PLAN_SHOTS
if (dir) mkdirSync(dir, { recursive: true })
const question: PlanReply = {
  phase: "research", text: "I’d measure first. The SDK already supports replay, and we haven’t measured the delay.",
  question: "Where should the fix live?", choices: [
    { label: "Measure first", detail: "Compare reconnect times before changing the product.", recommended: true },
    { label: "Keep the SDK feature", detail: "Let other clients use it too." },
  ],
}
const review: PlanReply = {
  phase: "review", text: "Keep the SDK feature and verify recovery in Ichor.",
  briefs: [
    { project: "ichor", title: "Measure reconnect delays", goal: "Run the baseline.", proof: "Repeat the same outage.", after: [], reviewOnly: true },
    { project: "terra", title: "Expose when catch-up finishes", goal: "Support a completion signal.", proof: "Prove missing history is detected.", after: [] },
    { project: "ichor", title: "Avoid unnecessary reloads", goal: "Adopt the signal.", proof: "Verify a missed deletion on a phone.", after: [0, 1] },
  ],
  proof: "A phone shows the right quests after a disconnect.",
}
const seed = (n: number, text: string, reply: PlanReply) => {
  const d: PlanDraft = { id: String(n).padStart(24, "0"), by: owner.id, updated: Date.now(), version: 10,
    projects: ["ichor", "terra"], turns: reply.phase === "review"
      ? [{ text, reply: question }, { text: "Keep the SDK feature", reply }]
      : [{ text, reply }] }
  app.ts.seedPrivate("planning", d.id, { ...d, ownerContext: true })
}
const wait = (page: BrowserPage, exp: string) => page.waitFor(exp, exp, 15_000)
async function click(page: BrowserPage, selector: string, label = "") {
  const find = '[...document.querySelectorAll(' + JSON.stringify(selector) + ')].find(x=>x.textContent.includes(' + JSON.stringify(label) + ') && !x.disabled)'
  await wait(page, '!!' + find)
  const point = await page.eval<{x:number;y:number}>(`(async()=>{
    const el=${find}
    el.scrollIntoView({block:"center",behavior:"instant"})
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))
    const r=el.getBoundingClientRect()
    const x=r.left+r.width/2, y=r.top+r.height/2
    if(!el.contains(document.elementFromPoint(x,y))) throw new Error(el.textContent+" is covered")
    return {x,y}
  })()`)
  await page.touchTap(point.x, point.y)
}
try {
  seed(1, "Make Ichor faster", question)
  seed(2, "Better reconnects", review)
  await app.restart()
  for (const width of [360, 390, 1440]) {
    const page = await browser.newPage({ width, height: width === 360 ? 740 : 844, mobile: true, isolated: true })
    const shot = async (step: string) => {
      await Bun.sleep(250)
      const sizes = await page.eval(`[...document.querySelectorAll(".brainstorm, .brainstorm textarea, .brainstorm button, .brain-start button, .brainstorm summary")].filter(el => el.getBoundingClientRect().height).filter(el => {
        const r=el.getBoundingClientRect()
        return r.x < -1 || r.right > innerWidth+1 || r.height < 43.9 || el.scrollWidth > el.clientWidth + 1 || (el.matches('textarea') && parseFloat(getComputedStyle(el).fontSize)<16)
      }).map(el=>[el.tagName,el.className,el.clientWidth,el.scrollWidth,el.getBoundingClientRect().height])`)
      if (dir) await page.screenshot(dir + "/" + width + "-" + step + ".png")
      assert.deepEqual(sizes, [], width+" "+step+" "+JSON.stringify(sizes))
    }
    const enter = async () => {
      await page.goto(app.url + "/")
      await click(page, "[data-plan-open=grand]")
      await wait(page, '!!document.querySelector(".brainstorm [data-plan-project]")')
    }
    try {
      await page.setCookie({ name: "ichor", value: "planning", url: app.url })
      await enter()
      await click(page, "[data-plan-project=ichor]")
      await click(page, "[data-plan-project=terra]")
      await shot("projects")
      await click(page, ".brainstorm summary", "Saved plans")
      await click(page, ".brainstorm button", "Make Ichor faster")
      await wait(page, '!!document.querySelector(".brain-round [data-recommend]")')
      await shot("challenge")
      await page.reload()
      await click(page, "[data-plan-open=grand]")
      await click(page, ".brainstorm summary", "Saved plans")
      await click(page, ".brainstorm button", "Better reconnects")
      await wait(page, '!!document.querySelector(".brain-start button")')
      await shot("review")
      if (width === 360) {
        await click(page, ".brainstorm summary", "Revisit choices")
        await click(page, ".brainstorm button", "Compare with Measure first")
        await wait(page, 'document.querySelector(".brainstorm textarea").value.includes("Measure first") && document.querySelector(".brain-start button").disabled')
        await click(page, ".gk-sheet-close")
        await page.eval('location.hash="#w/ichor/chat"')
        await click(page, ".gchat .write textarea")
        await page.type("start my private wish")
        await click(page, ".gchat [data-plan-open=ichor]")
        await wait(page, 'document.querySelector(".brainstorm textarea")?.value === "start my private wish"')
        await click(page, ".brainstorm button", "Brainstorm")
        // There is no God server here. The draft must still survive and be safe to retry.
        await wait(page, 'document.querySelector(".brainstorm")?.innerText.includes("Try again")')
        await click(page, ".brainstorm summary", "Conversation")
        await wait(page, 'document.querySelector(".brainstorm")?.innerText.includes("start my private wish")')
        await click(page, ".brainstorm button", "Save for later")
        await wait(page, 'document.querySelector(".gchat .write textarea")?.value === ""')
        assert.equal(app.ts.docs("quest").length + app.ts.docs("message").length, 0)
        assert.equal(app.ts.privateRows("planning").length, 3)
        console.log("Plan first saved the typed wish when the God was unavailable. Chat cleared and typing start created no work.")
      }
      if (width === 1440) {
        assert.equal(app.ts.docs("quest").length, 0)
        await click(page, ".brain-start button", "Start 3 quests")
        await wait(page, 'document.querySelector(".brainstorm")?.innerText.includes("Q1")')
        await shot("started")
        const progress = await page.eval<string>('document.querySelector(".brain-round").innerText')
        assert.ok(!progress.includes(review.text), "Pre-start review is still shown as live progress")
        assert.match(progress, /0 of 3 delivered/)
        await click(page, ".brainstorm summary", "Conversation")
        await wait(page, 'document.querySelector(".brainstorm").innerText.includes(' + JSON.stringify(review.text) + ')')
        assert.equal(app.ts.docs("quest").length, 3)
        assert.equal(app.ts.docs("message").length, 0)
        console.log("Start 3 quests created three records across two workspaces with no chat messages.")
        await click(page, ".gk-sheet-close")
        await page.eval('location.hash="#w/terra/chat"')
        await click(page, ".gchat .write textarea")
        await page.type("Send this directly")
        await click(page, ".gchat-plan")
        await wait(page, 'document.querySelector(".brainstorm textarea")?.value === "Send this directly"')
        await click(page, ".gk-sheet-close")
        await click(page, ".gchat .write .send")
        await wait(page, 'document.querySelector(".gchat .write textarea")?.value === ""')
        await click(page, ".gchat .write textarea")
        await page.type("Plan this instead")
        await click(page, ".gchat-plan")
        await wait(page, '!!document.querySelector(".brainstorm textarea")')
        assert.equal(await page.eval('document.querySelector(".brainstorm textarea").value'), "Plan this instead")
        await click(page, ".brainstorm textarea")
        await page.key("End")
        await page.type(" privately")
        await page.reload()
        await wait(page, 'document.querySelector(".gchat .write textarea")?.value === "Plan this instead"')
        await click(page, ".gchat-plan")
        await wait(page, 'document.querySelector(".brainstorm textarea")?.value === "Plan this instead privately"')
        console.log("Plan first picked up the next wish after direct Send and kept separate planner edits across reload.")
      }
      console.log(width + "px · selected projects, opened a challenge and resumed the review after reload.")
    } catch (error) {
      console.error((await page.eval<string>("document.body.innerText")).slice(-900))
      throw error
    } finally { await page.close() }
  }
} finally {
  await browser.close()
  await app.close()
}
