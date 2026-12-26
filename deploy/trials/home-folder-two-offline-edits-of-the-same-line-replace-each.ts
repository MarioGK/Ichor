/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"

await scenario("home folder: two offline edits of the same line replace each other without losing another writer", async () => {
  // Part 1: edit 'one line' -> 'two lines' -> 'five lines' while offline, reconnect -> only 'five lines'.
  const bare1 = makeBareRepo({ "god/INSTRUCTIONS.md": "one line\n" })
  const bare1Off = `${bare1}.offline`
  setHomeUrl(bare1)
  await homeMod.refresh()
  const base1 = gitCmd(["--git-dir", bare1, "rev-parse", "main"]).trim()

  renameSync(bare1, bare1Off)
  try {
    const e1 = await homeMod.save([{ op: "write", path: "god/INSTRUCTIONS.md", text: "two lines\n", base: base1 }], "Edit to two lines", "the owner", "off-rep-1")
    need(e1.ok && !e1.pushed && e1.queued, `Expected first offline edit queued: ${JSON.stringify(e1)}`)
    const mid = await homeMod.read("god/INSTRUCTIONS.md")
    need(mid?.text === "two lines\n" && mid.version === "pending", `Expected pending 'two lines': ${JSON.stringify(mid)}`)

    // Page sends no base when version is "pending".
    const e2 = await homeMod.save([{ op: "write", path: "god/INSTRUCTIONS.md", text: "five lines\n" }], "Edit to five lines", "the owner", "off-rep-2")
    need(e2.ok && !e2.pushed && e2.queued, `Expected second offline edit queued: ${JSON.stringify(e2)}`)
    const after = await homeMod.read("god/INSTRUCTIONS.md")
    need(after?.text === "five lines\n" && after.version === "pending", `Expected pending 'five lines': ${JSON.stringify(after)}`)
  } finally {
    renameSync(bare1Off, bare1)
  }

  const st1 = await homeMod.refresh()
  need(st1.state === "ok" && st1.pending === 0, `Expected clean flush after reconnect: ${JSON.stringify(st1)}`)
  const final1 = gitCmd(["--git-dir", bare1, "show", "main:god/INSTRUCTIONS.md"])
  need(final1 === "five lines\n", `Expected only 'five lines\\n' after reconnecting, got:\n${JSON.stringify(final1)}`)

  // Part 2: edit 'one line' -> 'two lines' -> 'five lines' while offline AND another writer edits while away -> keep 'five lines' and other writer, never 'two lines'.
  const bare2 = makeBareRepo({
    "god/INSTRUCTIONS.md": "one line\n",
    "god/ws/INSTRUCTIONS.md": "section one\none line\n\nsection two\nkeep this\n",
  })
  const bare2Off = `${bare2}.offline`
  setHomeUrl(bare2)
  await homeMod.refresh()
  const base2 = gitCmd(["--git-dir", bare2, "rev-parse", "main"]).trim()

  renameSync(bare2, bare2Off)
  try {
    const a1 = await homeMod.save([{ op: "write", path: "god/INSTRUCTIONS.md", text: "two lines\n", base: base2 }], "Same-line edit 1", "the owner", "off-conc-1")
    const a2 = await homeMod.save([{ op: "write", path: "god/INSTRUCTIONS.md", text: "five lines\n" }], "Same-line edit 2", "the owner", "off-conc-2")
    const b1 = await homeMod.save([{ op: "write", path: "god/ws/INSTRUCTIONS.md", text: "section one\ntwo lines\n\nsection two\nkeep this\n", base: base2 }], "Multi-line edit 1", "the owner", "off-conc-3")
    const b2 = await homeMod.save([{ op: "write", path: "god/ws/INSTRUCTIONS.md", text: "section one\nfive lines\n\nsection two\nkeep this\n" }], "Multi-line edit 2", "the owner", "off-conc-4")
    need(a1.ok && a2.ok && b1.ok && b2.ok && !a1.pushed && !a2.pushed && !b1.pushed && !b2.pushed, "Expected all offline edits queued.")
  } finally {
    renameSync(bare2Off, bare2)
  }

  // Another writer commits to both files on the remote before we reconnect.
  const otherDir = mkdtempSync(`${root}/other-writer-`)
  gitCmd(["clone", "-q", bare2, otherDir])
  writeFileSync(join(otherDir, "god/INSTRUCTIONS.md"), "from another writer\n")
  writeFileSync(join(otherDir, "god/ws/INSTRUCTIONS.md"), "section one\none line\n\nsection two\nfrom another writer\n")
  gitCmd(["add", "-A"], otherDir)
  gitCmd(["commit", "-q", "-m", "Another writer updates both files"], otherDir)
  gitCmd(["push", "-q", "origin", "main"], otherDir)
  rmSync(otherDir, { recursive: true, force: true })

  const st2 = await homeMod.refresh()
  need(st2.state === "ok" && st2.pending === 0, `Expected clean flush with concurrent writer: ${JSON.stringify(st2)}`)
  const mergedSame = gitCmd(["--git-dir", bare2, "show", "main:god/INSTRUCTIONS.md"])
  need(mergedSame.includes("five lines") && mergedSame.includes("from another writer") && !mergedSame.includes("two lines"),
    `Same-line concurrent edit must keep 'five lines' and 'from another writer' without 'two lines':\n${JSON.stringify(mergedSame)}`)
  const mergedMulti = gitCmd(["--git-dir", bare2, "show", "main:god/ws/INSTRUCTIONS.md"])
  need(mergedMulti === "section one\nfive lines\n\nsection two\nfrom another writer\n",
    `Multi-line concurrent edit must cleanly merge 'five lines' and 'from another writer':\n${JSON.stringify(mergedMulti)}`)
})
