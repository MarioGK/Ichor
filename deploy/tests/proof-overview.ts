/** The Proof tab keeps its verdict visible and technical content folded until requested. */
import { strict as assert } from "node:assert"
import type { Quest } from "../../src/types.ts"
import { byKey, project, tasks } from "../made-up.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Proof overview skipped (no Chromium found).")
  process.exit(0)
}

const shotId = "0000000000000000000000fe"
const shotFile = `${import.meta.dir}/samples/screen.png`
const fixtures: Quest[] = [
  { ...byKey.proof_all!, shots: [{ id: shotId, what: "Verified export preview", by: "judge" }] },
  byKey.proof_failed!,
]
const parts = tasks.filter(t => fixtures.some(q => t.quest === q.id))
const app = await startIchor({
  media: { [shotId]: shotFile },
  docs: [
    { kind: "project", id: project.id, doc: project },
    { kind: "media", id: shotId, doc: {
      project: project.id, type: "image/png", name: "proof.png", by: "owner", at: Date.now(), size: Bun.file(shotFile).size,
    } },
    ...fixtures.map(doc => ({ kind: "quest" as const, id: doc.id, doc })),
    ...parts.map(doc => ({ kind: "task" as const, id: doc.id, doc })),
  ],
})
const route = (id: string, part = "proof") => `w/${project.id}/quest/${id}/${part}`
const selector = ".qp-proof-tab > details"

try {
  await withPage({ viewport: "phone" }, async page => {
    await app.signIn(page, route(fixtures[0]!.id))
    await page.waitFor('!!document.querySelector(".qp-proof-overview")', { label: "Proof verdict" })
    for (const width of [360, 390, 1440]) {
      await page.setViewport({ width, height: 844, scale: 1, mobile: width < 1000, touch: width < 1000 })
      const info = await page.eval<{ text: string; closed: boolean; fits: boolean; tap: number }>(`(() => {
        const tab = document.querySelector(".qp-proof-tab")
        const folds = [...tab.querySelectorAll(":scope > details")]
        return { text: tab.innerText, closed: folds.length >= 2 && folds.every(fold => !fold.open),
          fits: document.documentElement.scrollWidth === innerWidth,
          tap: folds[0].querySelector("summary").getBoundingClientRect().height }
      })()`)
      assert.ok(info.closed, "technical disclosures start closed")
      assert.match(info.text, /All checks proven/)
      assert.match(info.text, /3 of 3 proven/)
      assert.doesNotMatch(info.text, /bun .*\.ts|Conflict|What the Angel tried/)
      assert.ok(info.fits && info.tap >= 44)
      console.log(`${width}px shows the proof verdict and counts with closed, 44px disclosures and no horizontal overflow.`)
    }
    await page.setViewport("phone")
    const point = await page.eval<{ x: number; y: number }>(`(() => {
      const r = document.querySelector(${JSON.stringify(selector + " > summary")}).getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    await page.tap(point)
    await page.waitFor('document.querySelector(".qp-proof-tab > details[open] .proof-cmd")?.getClientRects().length', { label: "command after opening proof checks" })
    const start = await page.eval<string>("location.origin")
    await page.goto(start + "/#" + route(fixtures[0]!.id, "rounds"))
    await page.waitFor('document.querySelector(".qp-proof-tab > details[open] [data-target=rounds]")?.getClientRects().length', { label: "deep link opens Angel review" })
    await page.goto(start + "/#" + route(fixtures[0]!.id, "shots"))
    await page.waitFor('document.querySelector(".qp-proof-tab .jf-shot-btn")?.getClientRects().length', { label: "pictures deep link opens gallery" })
    await page.eval('document.querySelector(".qp-proof-tab .jf-shot-btn").click()')
    await page.waitFor('!!document.querySelector(".pic-dialog[open] .pic-photo")', { label: "proof picture opens in viewer" })
    await page.goto(start + "/#" + route(fixtures[1]!.id))
    await page.waitFor('document.querySelector(".qp-proof-overview")?.innerText.includes("A proof check failed")', { label: "Failed verdict" })
    assert.match(await page.eval<string>('document.querySelector(".qp-proof-overview").innerText'), /2 failed/)
    console.log("Opening proof details reveals commands. The rounds link opens Angel review and the pictures link opens the gallery. Failed checks are visible in the overview.")
  })
} finally {
  await app.close()
}
