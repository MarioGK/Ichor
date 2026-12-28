/** The Proof tab keeps its verdict visible, links each original-wish promise to its exact evidence, and keeps technical content folded until requested. */
import { strict as assert } from "node:assert"
import { mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { Quest } from "../../src/types.ts"
import { byKey, project, tasks } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const compare = process.argv.includes("--compare")
if (!findChromium()) {
  if (compare || process.env.ICHOR_PROOF) throw new Error("Proof overview requires Chromium for browser evidence.")
  console.log("Proof overview skipped (no Chromium found).")
  process.exit(0)
}

const shotId = "0000000000000000000000fe"
const promiseShotId = "0000000000000000000000fd"
const promiseOutId = "0000000000000000000000fc"
const shotFile = `${import.meta.dir}/samples/screen.png`
const promiseOutText = "DRAFT_SAVED_OK_Q118_UNIQUE\nSaved draft roundtrip verified."
const promiseOutBytes = new TextEncoder().encode(promiseOutText)

const promise1 = "Show the export preview image."
const promise2 = "Save the drafted note safely."
const promise3 = "Notify the team by email."
const originalWish = [promise1, promise2, promise3].join(" ")
const range = (text: string, ...proofs: string[]) => {
  const start = originalWish.indexOf(text)
  return { start, end: start + text.length, proofs }
}
const threePromiseQuest: Quest = {
  ...byKey.proof_all!,
  id: "q-wish-proof-3",
  n: 118,
  goal: "Verify export preview, draft save and team email",
  title: "Verify each promise in the original wish",
  state: "delivered",
  built: "Added export preview and safe draft saving.",
  part: undefined,
  whole: undefined,
  wordsCut: undefined,
  words: [originalWish],
  shots: [{ id: promiseShotId, what: "Export preview snapshot", by: "judge" }],
  proofs: [
    {
      id: "P1",
      n: 1,
      what: { picture: "Export preview snapshot", why: "Visual preview check." },
      state: "none",
      shot: promiseShotId,
    },
    {
      id: "P2",
      n: 2,
      what: { run: "bun deploy/tests/save-draft.ts" },
      state: "ok",
      now: {
        key: "k-wp-2-now",
        commit: "44556677889900aabbccddeeff00112233445566",
        tree: "t-wp-now",
        code: 0,
        ms: 6_400,
        at: Date.now() - 60_000,
        server: "north",
        last: "Draft check finished.",
        out: promiseOutId,
      },
    },
    {
      id: "P3",
      n: 3,
      what: { run: "bun deploy/tests/unrelated-check.ts" },
      state: "ok",
      now: {
        key: "k-wp-3-now",
        commit: "44556677889900aabbccddeeff00112233445566",
        tree: "t-wp-now",
        code: 0,
        ms: 2_100,
        at: Date.now() - 55_000,
        server: "north",
        last: "Unrelated check passed.",
      },
    },
  ],
  asked: [
    {
      of: 2,
      what: "Unrelated summary passed",
      there: true,
      saw: "Overall delivery passed.",
      proofs: ["P3"],
      promises: [
        range(promise1, "P1"),
        range(promise2, "P2"),
      ],
    },
  ],
}

const fixtures: Quest[] = [
  { ...byKey.proof_all!, shots: [{ id: shotId, what: "Verified export preview", by: "judge" }] },
  byKey.proof_failed!,
  threePromiseQuest,
]
const parts = tasks.filter(t => fixtures.some(q => t.quest === q.id))
const serve = (cwd?: string) => startIchor({
  cwd,
  media: {
    [shotId]: shotFile,
    [promiseShotId]: shotFile,
    [promiseOutId]: promiseOutBytes,
  },
  docs: [
    { kind: "project", id: project.id, doc: project },
    { kind: "media", id: shotId, doc: {
      project: project.id, type: "image/png", name: "proof.png", by: "owner", at: Date.now(), size: Bun.file(shotFile).size,
    } },
    { kind: "media", id: promiseShotId, doc: {
      project: project.id, type: "image/png", name: "promise-preview.png", by: "owner", at: Date.now(), size: Bun.file(shotFile).size,
    } },
    { kind: "media", id: promiseOutId, doc: {
      project: project.id, type: "text/plain", name: "save-draft.txt", by: "owner", at: Date.now(), size: promiseOutBytes.byteLength,
    } },
    ...fixtures.map(doc => ({ kind: "quest" as const, id: doc.id, doc })),
    ...parts.map(doc => ({ kind: "task" as const, id: doc.id, doc })),
  ],
})
const route = (id: string, part = "proof") => `w/${project.id}/quest/${id}/${part}`
const selector = ".qp-proof-tab > details"
const wishSelector = ".qp-wish-proof .proof-row"

const widths = [360, 390, 1440]
const viewport = (width: number) => ({ width, height: 844, scale: 1, mobile: width < 1000, touch: width < 1000 })
const fixtureReady = `document.querySelector(".qp-proof-overview h1")?.textContent.includes(${JSON.stringify(threePromiseQuest.title)})`
async function capture(page: Page, width: number, stage: "before" | "after") {
  await page.eval(`(async () => {
    await document.fonts.ready
    const overview = document.querySelector(".qp-proof-overview")
    overview.scrollIntoView({ block: "start", behavior: "instant" })
    const thumb = overview.querySelector(".proof-thumb img")
    if (thumb) { thumb.loading = "eager"; await thumb.decode() }
  })()`)
  const file = join(homedir(), "ichor/shots/wish-proof", `${stage}-${width}.png`)
  await page.shot(file)
  const png = new DataView(await Bun.file(file).arrayBuffer())
  assert.equal(png.getUint32(16), width)
  assert.equal(png.getUint32(20), 844)
  console.log(`${stage} ${width}x844, ${png.byteLength} bytes: ${file}`)
}

// Run --compare in the Angel checkout to keep both sets outside the disposable proof job.
if (compare) {
  const base = "7b33105d8a3df0527f2c474f4ccf61719df50ea73ad4786be37f6e47397c6d58"
  const root = join(import.meta.dir, "../..")
  const dir = mkdtempSync(join(tmpdir(), "wish-proof-before-"))
  try {
    // The baseline server imports both files as text in src/quest-skills.ts.
    const skills = [".claude/skills/ichor-parallel-plan/SKILL.md", ".claude/skills/ichor-repair/SKILL.md"]
    await Bun.$`git archive ${base} src package.json tsconfig.json ${skills} | tar -x -C ${dir}`.cwd(root)
    symlinkSync(join(root, "node_modules"), join(dir, "node_modules"), "dir")
    console.log("Before source", base)
    const old = await serve(dir)
    try {
      await withPage({ viewport: "phone" }, async page => {
        await old.signIn(page, route(threePromiseQuest.id))
        await page.waitFor(fixtureReady, { label: "original proof overview" })
        for (const width of widths) {
          await page.setViewport(viewport(width))
          await capture(page, width, "before")
        }
      })
    } finally {
      await old.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const app = await serve()
try {
  await withPage({ viewport: "phone" }, async page => {
    await app.signIn(page, route(fixtures[0]!.id))
    await page.waitFor('!!document.querySelector(".qp-proof-overview")', { label: "Proof verdict" })
    for (const width of widths) {
      await page.setViewport(viewport(width))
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

    // Three-promise original-wish fixture: picture, command output, unrelated passing check, delivered verdict, unlinked third promise.
    for (const width of widths) {
      await page.setViewport(viewport(width))
      await page.goto(start + "/#" + route(fixtures[1]!.id))
      await page.waitFor('document.querySelector(".qp-proof-overview")?.innerText.includes("A proof check failed")', { label: `reset before ${width}px` })
      await page.goto(start + "/#" + route(threePromiseQuest.id))
      await page.waitFor(fixtureReady, { label: `fixture overview at ${width}px` })

      const initial = await page.eval<{
        overview: string
        fits: boolean
        closed: boolean
        minTap: number
        rows: Array<{ text: string; state: string; hasThumb: boolean; hasShotBtn: boolean }>
        foldsClosed: boolean
      }>(`(() => {
        const overview = document.querySelector(".qp-proof-overview")
        const rows = [...document.querySelectorAll(${JSON.stringify(wishSelector)})]
        const folds = [...document.querySelectorAll(".qp-proof-tab > details")]
        return {
          overview: overview.innerText,
          fits: document.documentElement.scrollWidth <= innerWidth,
          closed: rows.every(r => !r.open),
          minTap: Math.min(...rows.map(r => r.querySelector("summary").getBoundingClientRect().height)),
          rows: rows.map(r => ({
            text: r.querySelector("summary").innerText,
            state: r.dataset.proof || "",
            hasThumb: !!r.querySelector(".proof-thumb img"),
            hasShotBtn: !!r.querySelector(".shot-open"),
          })),
          foldsClosed: folds.length >= 1 && folds.every(f => !f.open),
        }
      })()`)

      assert.equal(initial.rows.length, 3, `${width}px: expected one row for each of the three original-wish promises`)
      assert.ok(initial.fits, `${width}px: no horizontal overflow`)
      assert.ok(initial.closed && initial.foldsClosed, `${width}px: promises and technical folds start closed`)
      assert.ok(initial.minTap >= 44, `${width}px: each promise summary is at least 44px tall`)
      assert.doesNotMatch(initial.overview, /All checks proven/, `${width}px: must not show conflicting all-proven headline`)
      assert.match(initial.overview, /Proof incomplete/, `${width}px: incomplete verdict visible`)
      assert.match(initial.overview, /1 of 3 proven/, `${width}px: exact wish proof count visible`)
      assert.match(initial.overview, /This quest (?:has been delivered|is live)\./, `${width}px: delivered verdict remains visible`)

      assert.ok(initial.rows[0]!.text.includes(promise1) && initial.rows[0]!.state === "picture" && initial.rows[0]!.hasThumb, `${width}px: first promise shows wording and thumbnail while folded`)
      assert.ok(initial.rows[1]!.text.includes(promise2) && initial.rows[1]!.state === "proven" && initial.rows[1]!.text.includes("bun deploy/tests/save-draft.ts"), `${width}px: second promise shows wording and verified command while folded`)
      assert.ok(initial.rows[2]!.text.includes(promise3) && initial.rows[2]!.state === "not" && /Not proven/.test(initial.rows[2]!.text), `${width}px: third promise stays visibly Not proven while folded`)

      if (compare) await capture(page, width, "after")

      // Keyboard toggle on the third (unproven) promise and confirm Not proven persists after expansion.
      await page.eval(`document.querySelectorAll(${JSON.stringify(wishSelector + " > summary")})[2].focus()`)
      await page.press("Enter")
      await page.waitFor(`document.querySelectorAll(${JSON.stringify(wishSelector)})[2].open`, { label: `keyboard expands third promise at ${width}px` })
      const unprovenOpen = await page.eval<string>(`document.querySelectorAll(${JSON.stringify(wishSelector)})[2].innerText`)
      assert.match(unprovenOpen, /Not proven/, `${width}px: third promise remains Not proven after expansion`)
      assert.ok(unprovenOpen.includes(promise3), `${width}px: third promise wording persists after expansion`)

      const activate = async (target: string, index = 0) => {
        const point = await page.eval<{ x: number; y: number }>(`(() => {
          const element = document.querySelectorAll(${JSON.stringify(target)})[${index}]
          element.scrollIntoView({ block: "center", behavior: "instant" })
          const r = element.getBoundingClientRect()
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
        })()`)
        if (width < 1000) await page.tap(point)
        else await page.mouseDrag([point])
      }

      // Tap second promise -> reveals exact command and lazily loaded distinctive output.
      await activate(wishSelector + " > summary", 1)
      await page.waitFor(`document.querySelectorAll(${JSON.stringify(wishSelector)})[1].querySelector(".proof-out")?.textContent.includes("DRAFT_SAVED_OK_Q118_UNIQUE")`, { label: `command output loads at ${width}px` })

      // Tap first promise -> opens exact picture in the viewer.
      await activate(wishSelector + " > summary")
      const pictureButton = wishSelector + '[data-proof="picture"][open] .shot-open'
      await page.waitFor(`document.querySelector(${JSON.stringify(pictureButton)})?.getClientRects().length`, { label: `picture button visible at ${width}px` })
      await activate(pictureButton)
      await page.waitFor(`!!document.querySelector('.pic-dialog[open] .pic-photo[src="/media/${promiseShotId}"]')`, { label: `promise picture opens in viewer at ${width}px` })
      await page.press("Escape")
      await page.waitFor('!document.querySelector(".pic-dialog[open]")', { label: `picture viewer closes at ${width}px` })

      // Confirm distinct path to existing task checks without duplicating the promise picture.
      await activate(selector + " > summary")
      await page.waitFor('document.querySelector(".qp-proof-tab > details[open] .proof-cmd")?.textContent.includes("unrelated-check.ts")', { label: `unrelated task check visible in separate fold at ${width}px` })
      const checkFits = await page.eval<{ fits: boolean; wishCount: number; shotCount: number }>(`(() => {
        const tab = document.querySelector(".qp-proof-tab")
        return {
          fits: document.documentElement.scrollWidth <= innerWidth,
          wishCount: tab.querySelectorAll(".qp-wish-proof .proof-row").length,
          shotCount: tab.querySelectorAll(${JSON.stringify(`img[src="/media/${promiseShotId}"]`)}).length,
        }
      })()`)
      assert.ok(checkFits.fits, `${width}px: no horizontal overflow after expanding all evidence`)
      assert.equal(checkFits.wishCount, 3, `${width}px: wish promise rows appear once`)
      assert.equal(checkFits.shotCount, 2, `${width}px: promise picture only appears in its thumbnail and detail viewer button, never duplicated in unrelated checks`)
      console.log(`${width}px shows all three original-wish promises, opens exact picture and command output, keeps the third unproven before and after expansion, and separates task checks with no overflow.`)
    }
  })
} finally {
  await app.close()
}
