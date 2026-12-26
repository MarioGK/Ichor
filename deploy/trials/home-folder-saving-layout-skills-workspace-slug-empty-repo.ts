/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { need, root } from "../trial-root.ts"
import { ichorHome, gitCmd, homeMod, setHomeUrl, repoSeq, scenario, world } from "../trial-kit.ts"

// --- Quest 11 Task 1: The God's own folder in Git ---

await scenario("home folder: saving, layout, skills, workspace slug, empty repo, custom branch and first instructions", async c => {
  need(homeMod.status().state === "off", `Expected folder off before setting url, got ${JSON.stringify(homeMod.status())}`)
  need(homeMod.FIRST_INSTRUCTIONS.length <= 900, `FIRST_INSTRUCTIONS too long: ${homeMod.FIRST_INSTRUCTIONS.length}`)
  for (const token of ["[quest 12]", "[pictures 12]", "[logo]", "|", "```chart", "bar ", "line "]) {
    need(homeMod.FIRST_INSTRUCTIONS.includes(token), `FIRST_INSTRUCTIONS missing expected form: ${token}`)
  }

  // 1) Completely empty bare repo (0 commits): seeds god/INSTRUCTIONS.md once, and deleting it does not bring it back.
  const emptyBare = `${root}/repos/home-empty-${++world.repoSeq}.git`
  mkdirSync(`${root}/repos`, { recursive: true })
  gitCmd(["init", "-q", "--bare", "-b", "main", emptyBare])
  setHomeUrl(emptyBare)
  await homeMod.refresh()

  const seeded = await homeMod.read("god/INSTRUCTIONS.md")
  need(seeded && seeded.text === homeMod.FIRST_INSTRUCTIONS, `Expected first instructions seeded, got: ${JSON.stringify(seeded)}`)
  const gitSeeded = gitCmd(["--git-dir", emptyBare, "show", "main:god/INSTRUCTIONS.md"])
  need(gitSeeded === homeMod.FIRST_INSTRUCTIONS, "First instructions were not pushed to bare repo.")
  const seedAuthor = gitCmd(["--git-dir", emptyBare, "log", "-1", "--format=%an <%ae>"]).trim()
  need(seedAuthor === "Ichor <ichor@localhost>", `Unexpected author: ${seedAuthor}`)
  const seedBody = gitCmd(["--git-dir", emptyBare, "log", "-1", "--format=%B"])
  need(seedBody.includes("Ichor-Save: seed-first-instructions"), `Missing Ichor-Save trailer: ${seedBody}`)

  // Owner deletes god/INSTRUCTIONS.md -> refresh must NOT recreate it.
  const delRes = await homeMod.save([{ op: "remove", path: "god/INSTRUCTIONS.md" }], "Owner removed default instructions", "the owner", "del-inst-1")
  need(delRes.ok && delRes.pushed, `Expected delete to push: ${JSON.stringify(delRes)}`)
  await homeMod.refresh()
  need((await homeMod.read("god/INSTRUCTIONS.md")) === undefined, "Deleted god/INSTRUCTIONS.md must not be recreated.")

  // 2) Custom default branch ("trunk"), layout ops, skills, extra skill files, symlinks, workspace slugs.
  const trunkBare = `${root}/repos/home-trunk-${++world.repoSeq}.git`
  const trunkSeed = `${root}/repos/home-trunk-seed-${repoSeq}`
  gitCmd(["init", "-q", "--bare", "-b", "trunk", trunkBare])
  gitCmd(["clone", "-q", trunkBare, trunkSeed])
  mkdirSync(`${trunkSeed}/skills/extra-skill/scripts`, { recursive: true })
  mkdirSync(`${trunkSeed}/god/sym-ws`, { recursive: true })
  writeFileSync(`${trunkSeed}/README.md`, "# Home\n")
  writeFileSync(`${trunkSeed}/skills/extra-skill/SKILL.md`, "---\nname: extra-skill\ndescription: Skill with helper script\n---\nRun the helper.\n")
  writeFileSync(`${trunkSeed}/skills/extra-skill/scripts/run.sh`, "#!/bin/sh\necho hi\n")
  symlinkSync("/etc/hosts", `${trunkSeed}/skills/extra-skill/link.txt`)
  symlinkSync("/etc/hosts", `${trunkSeed}/god/sym-ws/INSTRUCTIONS.md`)
  gitCmd(["add", "-A"], trunkSeed)
  gitCmd(["commit", "-q", "-m", "Seed trunk with skill and symlink"], trunkSeed)
  gitCmd(["push", "-q", "-u", "origin", "trunk"], trunkSeed)
  rmSync(trunkSeed, { recursive: true, force: true })

  setHomeUrl(trunkBare)
  await homeMod.refresh()
  need(homeMod.status().branch === "trunk" && homeMod.status().state === "ok", `Expected trunk branch ok, got ${JSON.stringify(homeMod.status())}`)

  // Symlinks are ignored in list() and refused in read() and save().
  const listed = await homeMod.list()
  need(listed.some(f => f.path === "skills/extra-skill/scripts/run.sh" && f.kind === "skill-file"), `Extra skill file must be listed: ${JSON.stringify(listed)}`)
  need(!listed.some(f => f.path.includes("link.txt") || f.path.includes("sym-ws")), `Symlinks must never be listed: ${JSON.stringify(listed)}`)
  need((await homeMod.read("skills/extra-skill/link.txt")) === undefined, "Symlink in skills must not be readable.")
  need((await homeMod.read("god/sym-ws/INSTRUCTIONS.md")) === undefined, "Symlink in god/ must not be readable.")
  const extraRead = await homeMod.read("skills/extra-skill/scripts/run.sh")
  need(extraRead?.text.includes("echo hi"), `Expected extra skill file content, got ${JSON.stringify(extraRead)}`)
  const writeExtra = await homeMod.save([{ op: "write", path: "skills/extra-skill/scripts/run.sh", text: "nope" }], "Try write extra", "the owner")
  need(!writeExtra.ok, "Writing extra files inside skills/<name>/ must be refused.")
  const symSave = await homeMod.save([{ op: "write", path: "god/sym-ws/INSTRUCTIONS.md", text: "overwrite" }], "Try symlink", "the owner")
  need(!symSave.ok, "Writing through a symlink must be refused.")

  // Workspace folder slugging: stable across rename, unique for duplicate slugs.
  const p1 = c.project({ name: "My Cool App!" })
  const p2 = c.project({ name: "my cool app" })
  const f1 = homeMod.workspaceFolder(p1)
  const f2 = homeMod.workspaceFolder(p2)
  need(f1 === "my-cool-app" && f2 === "my-cool-app-2", `Expected distinct slugs my-cool-app and my-cool-app-2, got ${f1} and ${f2}.`)
  c.store.save("project", { ...c.store.get("project", p1.id)!, name: "Renamed Completely" })
  need(homeMod.workspaceFolder(c.store.get("project", p1.id)!) === "my-cool-app", "Renaming a workspace must not change Project.folder.")

  // Save workspace instructions + append + replace + valid skill, check author & skills() & history() & versioned read().
  const s1 = await homeMod.save([
    { op: "write", path: `god/${f1}/INSTRUCTIONS.md`, text: "Use cards.\n" },
    { op: "write", path: "skills/check-build/SKILL.md", text: "---\nname: check-build\ndescription: Verify builds before shipping.\n---\nRun bun run check.\n" },
  ], "Add workspace instructions and skill", "the God of My Cool App", "save-ws-1")
  need(s1.ok && s1.pushed && !!s1.commit, `Expected save-ws-1 pushed: ${JSON.stringify(s1)}`)
  const author1 = gitCmd(["--git-dir", trunkBare, "log", "-1", "--format=%an <%ae>", "trunk"]).trim()
  need(author1 === "the God of My Cool App <ichor@localhost>", `Unexpected author on trunk: ${author1}`)

  const s2 = await homeMod.save([{ op: "append", path: `god/${f1}/INSTRUCTIONS.md`, text: "Show charts.\n" }], "Append chart rule", "the owner", "save-ws-2")
  need(s2.ok && s2.pushed, `Expected append pushed: ${JSON.stringify(s2)}`)
  const s3 = await homeMod.save([{ op: "replace", path: `god/${f1}/INSTRUCTIONS.md`, old: "Use cards.", text: "Prefer quest cards." }], "Clarify cards", "the owner", "save-ws-3")
  need(s3.ok && s3.pushed, `Expected replace pushed: ${JSON.stringify(s3)}`)

  const inst = await homeMod.instructionsFor(c.store.get("project", p1.id)!)
  need(inst.general === homeMod.FIRST_INSTRUCTIONS && inst.workspace === "Prefer quest cards.\nShow charts.\n", `Unexpected instructionsFor: ${JSON.stringify(inst)}`)
  const oldVer = await homeMod.read(`god/${f1}/INSTRUCTIONS.md`, s1.commit)
  need(oldVer?.text === "Use cards.\n", `Versioned read failed: ${JSON.stringify(oldVer)}`)
  const hist = await homeMod.history(`god/${f1}/INSTRUCTIONS.md`)
  need(hist.length === 3 && hist[0]!.saveId === "save-ws-3" && hist[2]!.saveId === "save-ws-1", `Unexpected history: ${JSON.stringify(hist)}`)
  const sk = await homeMod.skills()
  need(sk.some(x => x.name === "check-build" && x.description === "Verify builds before shipping.") && sk.some(x => x.name === "extra-skill"), `Unexpected skills: ${JSON.stringify(sk)}`)

  // Invalid paths, invalid SKILL.md, >100KB refused.
  for (const badPath of ["../escape.md", "README.md", "god/UPPER/INSTRUCTIONS.md", "plans/ws/bad.md"]) {
    const r = await homeMod.save([{ op: "write", path: badPath, text: "x" }], "bad path", "the owner")
    need(!r.ok, `Expected bad path refused: ${badPath}`)
  }
  const badSkillName = await homeMod.save([{ op: "write", path: "skills/foo/SKILL.md", text: "---\nname: bar\ndescription: mismatch\n---\nhi\n" }], "bad skill", "the owner")
  need(!badSkillName.ok, "Mismatched SKILL.md name must be refused.")
  const badSkillDesc = await homeMod.save([{ op: "write", path: "skills/foo/SKILL.md", text: `---\nname: foo\ndescription: ${"x".repeat(1025)}\n---\nhi\n` }], "long desc", "the owner")
  need(!badSkillDesc.ok, "Overlong SKILL.md description must be refused.")
  const tooBig = await homeMod.save([{ op: "write", path: "god/INSTRUCTIONS.md", text: "a".repeat(101 * 1024) }], "too big", "the owner")
  need(!tooBig.ok, "Files over 100 KB must be refused.")

  // home.db mode 0600, and file contents never stored in ichor.db.
  const mode = statSync(`${ichorHome}/home.db`).mode & 0o777
  need(mode === 0o600, `Expected home.db mode 0600, got ${mode.toString(8)}.`)
  const storeBytes = [readFileSync(`${ichorHome}/ichor.db`, "utf8"), ...["-wal", "-shm"].map(s => existsSync(`${ichorHome}/ichor.db${s}`) ? readFileSync(`${ichorHome}/ichor.db${s}`, "utf8") : "")].join("\n")
  need(!storeBytes.includes("Prefer quest cards.") && !storeBytes.includes("Verify builds before shipping."), "Folder contents must never be stored in ichor.db.")
})
