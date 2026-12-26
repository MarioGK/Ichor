/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, readFileSync } from "node:fs"
import { need } from "../trial-root.ts"
import { ichorHome, gitCmd, homeMod, setHomeUrl, makeBareRepo, scenario } from "../trial-kit.ts"

await scenario("home folder: refused secret key stores and logs nothing", async () => {
  const bare = makeBareRepo({ "god/INSTRUCTIONS.md": "Clean.\n" })
  setHomeUrl(bare)
  await homeMod.refresh()
  const headBefore = gitCmd(["--git-dir", bare, "rev-parse", "main"]).trim()

  const secText = ["sk", "live", "HomeSecretText1234567890ab"].join("_")
  const secWhy = ["ghp", "HomeSecretWhy1234567890"].join("_")
  const secWho = "password=HomeSecretWho99!"

  const r1 = await homeMod.save([{ op: "append", path: "god/INSTRUCTIONS.md", text: `Use ${secText}\n` }], "Add rule", "the owner", "sec-1")
  const r2 = await homeMod.save([{ op: "append", path: "god/INSTRUCTIONS.md", text: "Safe line.\n" }], `Why ${secWhy}`, "the owner", "sec-2")
  const r3 = await homeMod.save([{ op: "append", path: "god/INSTRUCTIONS.md", text: "Safe line.\n" }], "Safe why", secWho, "sec-3")

  for (const [label, r] of [["text", r1], ["why", r2], ["who", r3]] as const) {
    need(!r.ok && r.secret === true && /secret|key/i.test(r.error), `Expected secret refusal for ${label}: ${JSON.stringify(r)}`)
  }
  need(homeMod.status().pending === 0, `Refused secret must not be queued: pending=${homeMod.status().pending}`)
  need(gitCmd(["--git-dir", bare, "rev-parse", "main"]).trim() === headBefore, "Refused secret must not commit anything.")

  const filesToCheck = [
    `${ichorHome}/home.db`, `${ichorHome}/home.db-wal`, `${ichorHome}/home.db-shm`,
    `${ichorHome}/ichor.db`, `${ichorHome}/ichor.db-wal`, `${ichorHome}/ichor.db-shm`,
  ]
  const allDisk = filesToCheck.filter(existsSync).map(f => readFileSync(f, "utf8")).join("\n")
  for (const s of [secText, secWhy, secWho]) {
    need(!allDisk.includes(s), `Refused secret leaked onto disk: ${s}`)
  }
})
