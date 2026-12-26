/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"

await scenario("home folder: taking back undoes one save and refuses cleanly on conflict", async () => {
  const bare = makeBareRepo({ "god/INSTRUCTIONS.md": "Line 1.\n" })
  setHomeUrl(bare)
  await homeMod.refresh()

  const c1 = await homeMod.save([{ op: "write", path: "god/INSTRUCTIONS.md", text: "Line 1.\nFrom C1.\n" }], "Change 1", "the owner", "tb-1")
  const c2 = await homeMod.save([{ op: "write", path: "god/ws/INSTRUCTIONS.md", text: "Workspace note.\n" }], "Change 2", "the owner", "tb-2")
  const c3 = await homeMod.save([{ op: "write", path: "god/INSTRUCTIONS.md", text: "Line 1.\nFrom C1 edited by C3.\n" }], "Change 3", "the owner", "tb-3")
  need(c1.ok && c1.commit && c2.ok && c2.commit && c3.ok && c3.commit, "Setup commits for takeBack failed.")

  // Taking back C2 (independent file) succeeds with a new commit.
  const tb2 = await homeMod.takeBack(c2.commit, "the owner")
  need(tb2.ok && !!tb2.commit, `Expected takeBack(c2) to succeed: ${JSON.stringify(tb2)}`)
  need((await homeMod.read("god/ws/INSTRUCTIONS.md")) === undefined, "takeBack(c2) did not undo god/ws/INSTRUCTIONS.md.")
  need((await homeMod.read("god/INSTRUCTIONS.md"))?.text === "Line 1.\nFrom C1 edited by C3.\n", "takeBack(c2) must leave other files untouched.")

  // Taking back C1 (overwritten by C3) refuses in plain words and changes nothing.
  const headBefore = gitCmd(["--git-dir", bare, "rev-parse", "main"]).trim()
  const tb1 = await homeMod.takeBack(c1.commit, "the owner")
  need(!tb1.ok && /later changes/i.test(tb1.error), `Expected plain-English conflict refusal, got: ${JSON.stringify(tb1)}`)
  need(gitCmd(["--git-dir", bare, "rev-parse", "main"]).trim() === headBefore, "Failed takeBack must not change repository HEAD.")
})
