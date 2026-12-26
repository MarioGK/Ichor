/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { mkdtempSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, homeMod, setHomeUrl, makeBareRepo, scenario, deployDir } from "../trial-kit.ts"

await scenario("home folder: two writers on the same file, SKILL.md and change against removal", async () => {
  const bare = makeBareRepo({
    "god/INSTRUCTIONS.md": "# Rules\nKeep it clear.\n",
    "skills/deploy/SKILL.md": "---\nname: deploy\ndescription: Base deploy skill\n---\n# Deploy\nStep 1: check tests.\n",
    "god/app/INSTRUCTIONS.md": "Base workspace rule.\n",
  })
  const baseSha = gitCmd(["--git-dir", bare, "rev-parse", "main"]).trim()
  setHomeUrl(bare)
  await homeMod.refresh()

  // 1) Two writers editing god/INSTRUCTIONS.md from the same base commit keep both texts without conflict markers.
  const wA = await homeMod.save([{ op: "write", path: "god/INSTRUCTIONS.md", text: "# Rules\nKeep it clear.\nWriter A prefers charts.\n", base: baseSha }], "Writer A", "the God of A", "two-a")
  need(wA.ok && wA.pushed, `Writer A failed: ${JSON.stringify(wA)}`)
  const wB = await homeMod.save([{ op: "write", path: "god/INSTRUCTIONS.md", text: "# Rules\nKeep it clear.\nWriter B prefers cards.\n", base: baseSha }], "Writer B", "the God of B", "two-b")
  need(wB.ok && wB.pushed, `Writer B failed: ${JSON.stringify(wB)}`)
  const mergedInst = gitCmd(["--git-dir", bare, "show", "main:god/INSTRUCTIONS.md"])
  need(mergedInst.includes("Writer A prefers charts.") && mergedInst.includes("Writer B prefers cards.") && !mergedInst.includes("<<<<<<<"),
    `Union merge must keep both writers without conflict markers:\n${mergedInst}`)

  // 2) Two separate servers racing at the same time on the same file lose nothing.
  const otherTmp = mkdtempSync(`${root}/other-srv-`)
  writeFileSync(`${otherTmp}/.gitconfig`, "[user]\n\tname = Other\n\temail = ichor@localhost\n")
  const raceCode = `
      import * as store from ${JSON.stringify(join(deployDir, "../src/store.ts"))}
      import * as home from ${JSON.stringify(join(deployDir, "../src/home.ts"))}
      import { defaults } from ${JSON.stringify(join(deployDir, "../src/elastic.ts"))}
      store.save("server", { id: "gamma", ssh: null, on: true })
      store.show("server", { id: "gamma", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 16, totalGb: 32, diskGb: 100 } })
      store.save("settings", { id: "main", rent: { ...defaults }, home: ${JSON.stringify(bare)} })
      home.onAddressChange()
      await home.refresh()
      const res = await home.save([{ op: "append", path: "god/INSTRUCTIONS.md", text: "From second server.\\n" }], "Second server", "the owner", "race-srv-2")
      if (!res.ok || !res.pushed) { console.error(res); process.exit(1) }
    `
  const pOther = Bun.spawn([process.execPath, "-e", raceCode], {
    cwd: join(deployDir, ".."), stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: otherTmp, ICHOR_HOME: `${otherTmp}/ichor`, T3CODE_HOME: `${otherTmp}/t3` },
  })
  const [rHere, otherExit] = await Promise.all([
    homeMod.save([{ op: "append", path: "god/INSTRUCTIONS.md", text: "From first server.\n" }], "First server", "the owner", "race-srv-1"),
    pOther.exited,
  ])
  need(rHere.ok && rHere.pushed && otherExit === 0, `Concurrent two-server write failed: here=${JSON.stringify(rHere)} other=${otherExit} ${await new Response(pOther.stderr).text()}`)
  const racedText = gitCmd(["--git-dir", bare, "show", "main:god/INSTRUCTIONS.md"])
  need(racedText.includes("From first server.") && racedText.includes("From second server."), `Two-server race lost a write:\n${racedText}`)

  // 3) Two writers on SKILL.md (existing AND newly created) keep both bodies and exactly one valid front matter.
  const skA = await homeMod.save([{ op: "write", path: "skills/deploy/SKILL.md", text: "---\nname: deploy\ndescription: Deploy skill A\n---\n# Deploy\nStep 1: check tests.\nStep 2A: check metrics.\n", base: baseSha }], "Skill A", "the owner", "sk-a")
  const skB = await homeMod.save([{ op: "write", path: "skills/deploy/SKILL.md", text: "---\nname: deploy\ndescription: Deploy skill B\n---\n# Deploy\nStep 1: check tests.\nStep 2B: verify rollback.\n", base: baseSha }], "Skill B", "the owner", "sk-b")
  need(skA.ok && skA.pushed && skB.ok && skB.pushed, `SKILL.md concurrent saves failed: ${JSON.stringify({ skA, skB })}`)
  const mergedSkill = gitCmd(["--git-dir", bare, "show", "main:skills/deploy/SKILL.md"])
  const parsedSkill = homeMod.parseSkill("skills/deploy/SKILL.md", mergedSkill)
  need(parsedSkill.ok, `Merged SKILL.md invalid: ${!parsedSkill.ok ? parsedSkill.error : ""}\n${mergedSkill}`)
  need(mergedSkill.includes("Step 2A: check metrics.") && mergedSkill.includes("Step 2B: verify rollback."), `Merged SKILL.md lost body:\n${mergedSkill}`)
  need((mergedSkill.match(/^---$/gm)?.length ?? 0) === 2, `Merged SKILL.md must have exactly one front matter block:\n${mergedSkill}`)

  const freshBase = gitCmd(["--git-dir", bare, "rev-parse", "main"]).trim()
  const nfA = await homeMod.save([{ op: "write", path: "skills/fresh/SKILL.md", text: "---\nname: fresh\ndescription: Fresh A\n---\nBody from A.\n", base: freshBase }], "Fresh A", "the owner", "nf-a")
  const nfB = await homeMod.save([{ op: "write", path: "skills/fresh/SKILL.md", text: "---\nname: fresh\ndescription: Fresh B\n---\nBody from B.\n", base: freshBase }], "Fresh B", "the owner", "nf-b")
  need(nfA.ok && nfA.pushed && nfB.ok && nfB.pushed, `New SKILL.md concurrent saves failed: ${JSON.stringify({ nfA, nfB })}`)
  const mergedFresh = gitCmd(["--git-dir", bare, "show", "main:skills/fresh/SKILL.md"])
  need(homeMod.parseSkill("skills/fresh/SKILL.md", mergedFresh).ok && mergedFresh.includes("Body from A.") && mergedFresh.includes("Body from B.") && (mergedFresh.match(/^---$/gm)?.length ?? 0) === 2,
    `Concurrent new SKILL.md must keep both bodies and one front matter:\n${mergedFresh}`)

  // 4) Change against a removal keeps the changed text in both directions.
  const rmA = await homeMod.save([{ op: "remove", path: "god/app/INSTRUCTIONS.md", base: baseSha }], "Remove app", "the owner", "rm-dir1-a")
  need(rmA.ok && rmA.pushed, `Expected remove pushed: ${JSON.stringify(rmA)}`)
  const chB = await homeMod.save([{ op: "write", path: "god/app/INSTRUCTIONS.md", text: "Updated app rule kept.\n", base: baseSha }], "Edit after remote remove", "the owner", "rm-dir1-b")
  need(chB.ok && chB.pushed, `Expected edit against removal pushed: ${JSON.stringify(chB)}`)
  need(gitCmd(["--git-dir", bare, "show", "main:god/app/INSTRUCTIONS.md"]) === "Updated app rule kept.\n", "Edit against remote removal must keep changed text.")

  const dir2Base = gitCmd(["--git-dir", bare, "rev-parse", "main"]).trim()
  const chA2 = await homeMod.save([{ op: "write", path: "god/app/INSTRUCTIONS.md", text: "Remote edit wins over stale remove.\n", base: dir2Base }], "Edit app", "the owner", "rm-dir2-a")
  need(chA2.ok && chA2.pushed, `Expected edit pushed: ${JSON.stringify(chA2)}`)
  const rmB2 = await homeMod.save([{ op: "remove", path: "god/app/INSTRUCTIONS.md", base: dir2Base }], "Stale remove", "the owner", "rm-dir2-b")
  need(rmB2.ok && rmB2.pushed, `Expected stale remove handled cleanly: ${JSON.stringify(rmB2)}`)
  need(gitCmd(["--git-dir", bare, "show", "main:god/app/INSTRUCTIONS.md"]) === "Remote edit wins over stale remove.\n", "Removal against remote edit must keep changed text.")
})
