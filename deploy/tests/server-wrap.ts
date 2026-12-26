import assert from "node:assert/strict"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Servers wrapping skipped: Chromium unavailable")
  process.exit(0)
}

const at = Date.now() - 120_000
const server = "north"
const title = "This one first: move a waiting quest to the front"
const quest = { id: "q57", project: project.id, n: 57, title, goal: title, at, round: 1, files: [] }
const ichor = await startIchor({
  env: { ICHOR_TEST: "1" },
  docs: [
    { kind: "project", id: project.id, doc: { ...project, name: "Ichor" } },
    { kind: "server", id: server, doc: { id: server, on: true, ssh: "north.invalid",
      load: { at, online: true, cores: 4, load1: 1, freeGb: 6, totalGb: 8 } } },
    { kind: "quest", id: quest.id, doc: { ...quest, state: "judging", events: [{ what: "step", step: "test", server, at }] } },
    { kind: "quest", id: "q58", doc: { ...quest, id: "q58", n: 58, state: "working", events: [] } },
    ...[title, "W".repeat(85), "Save"].map((name, i) => ({
      kind: "task", id: "t" + i, doc: { id: "t" + i, quest: "q58", n: i + 1, round: 1, title: name,
        state: "running", run: { server, started: at, thread: "thread" + i, model: "a/b" } },
    })),
  ],
})

try {
  await withPage(async page => {
    await ichor.signIn(page, "servers")
    await page.waitFor('document.querySelectorAll(".sv-m-agent-does").length === 4')
    const failures: string[] = []
    for (const width of [360, 390, 1440]) {
      const phone = width < 760
      await page.setViewport({ width, height: 844, mobile: phone, touch: phone, scale: 1 })
      await page.eval("document.fonts.ready.then(() => true)")
      if (process.env.SHOTS) await page.shot(`${process.env.SHOTS}/servers-${width}.png`)
      const rows = await page.eval<{ text: string; height: number; fits: boolean }[]>(`
        [...document.querySelectorAll(".sv-m-agent-does")].map(label => {
          const row = label.closest(".sv-m-agent")
          const box = row.getBoundingClientRect()
          const time = row.querySelector(".sv-m-agent-time").getBoundingClientRect()
          const rect = label.getBoundingClientRect()
          return { text: label.textContent, height: rect.height,
            fits: document.documentElement.scrollWidth <= innerWidth && box.height >= 44 &&
              box.left >= 0 && box.right <= innerWidth && rect.right <= time.left &&
              time.width > 0 && time.right <= box.right && rect.bottom <= box.bottom }
        })`)
      const line = rows.find(r => r.text === "Save")!.height
      console.log(width, rows.map(r => Math.round(r.height / line)), "lines")
      for (const row of rows) {
        assert(row.fits, `${width}px: row overflow or small target for ${row.text}`)
        const lines = phone && row.text !== "Save" ? 2 : 1
        if (Math.abs(row.height - line * lines) >= 1) failures.push(`${width}px: expected ${lines} lines for ${row.text}`)
      }
    }
    assert.deepEqual(failures, [])
  })
} finally { await ichor.close() }
