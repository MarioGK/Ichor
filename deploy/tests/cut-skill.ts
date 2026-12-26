/**
 * Checks for the cut-a-wish skill, one-time seeding in the God's folder, and nightly learning:
 * - CUT_SKILL parses, stays within CUT_LIMIT (3,500), description <= 120 chars, holds no JSON form,
 *   no secrets/URLs/server names/person names, and includes good & bad examples from Ichor's history
 * - Created once via homeTick() in both empty and existing bare repositories (never by refresh() alone)
 * - Never brought back after deletion, never replaced when edited, no commit when off or offline,
 *   and exactly one commit across restarts and two concurrent Ichors
 * - Synchronous readCached() returns undefined when off/unloaded and overlays pending saves when loaded
 * - Nightly improve: unchanged when folder is off, skill is absent, or no delivered quest exists
 * - Nightly improve prompt includes "How wishes are cut" table (campaign, planned vs repairs, files,
 *   rounds, merges, real work min vs total min) and stays under 30,000 chars with 60 long quests
 * - Good cut change becomes one commit with its reason, counts among the 3 changes (at most 1 cut/night),
 *   routine undo still works for memory/skills without claiming to undo the folder, and taken-back changes
 *   are never repeated
 * - Every invalid cut change (missing passage, duplicate passage, too long, secret key, broken front matter,
 *   wrong skill name, missing or out-of-table quest number) changes nothing
 * - Two runs of the same routine id make exactly one commit
 */
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// Own throwaway HOME/ICHOR_HOME before importing src/ modules so the owner's real folder is never touched.
const ownTmp = mkdtempSync("/tmp/ichor-cut-test-")
process.env.HOME = ownTmp
process.env.ICHOR_HOME = `${ownTmp}/ichor`
process.env.T3CODE_HOME = `${ownTmp}/t3`
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
writeFileSync(`${ownTmp}/.gitconfig`, "[user]\n\tname = Cut Test\n\temail = test@localhost\n[init]\n\tdefaultBranch = main\n")
process.on("exit", () => {
  try { rmSync(ownTmp, { recursive: true, force: true }) } catch {}
})

const store = await import("../../src/store.ts")
const cut = await import("../../src/cut.ts")
const home = await import("../../src/home.ts")
const care = await import("../../src/care.ts")
const prompts = await import("../../src/prompts.ts")
const { defaults: rentDefaults } = await import("../../src/elastic.ts")
const { looksSecret } = await import("../../src/secret.ts")
const { tag } = await import("../../src/leaders.ts")
import type { Leader, Project, Routine, Task } from "../../src/types.ts"

const { save, show, get, remove } = store
const repoRoot = resolve(import.meta.dir, "../..")
const gitEnv = { PATH: process.env.PATH!, HOME: ownTmp }

function gitCmd(args: string[], cwd?: string): string {
  const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(r.stderr || r.stdout).trim()}`)
  return new TextDecoder().decode(r.stdout)
}

let repoSeq = 0
function makeBareRepo(files?: Record<string, string>): string {
  const bare = `${ownTmp}/repo-${++repoSeq}.git`
  gitCmd(["init", "-q", "--bare", "-b", "main", bare])
  if (files && Object.keys(files).length > 0) {
    const seed = `${ownTmp}/seed-${repoSeq}`
    gitCmd(["clone", "-q", bare, seed])
    for (const [rel, body] of Object.entries(files)) {
      const full = join(seed, rel)
      mkdirSync(join(full, ".."), { recursive: true })
      writeFileSync(full, body)
    }
    gitCmd(["add", "-A"], seed)
    gitCmd(["commit", "-q", "-m", "Initial repo seed"], seed)
    gitCmd(["push", "-q", "-u", "origin", "main"], seed)
    rmSync(seed, { recursive: true, force: true })
  }
  return bare
}

function setHomeUrl(url: string) {
  save("settings", { id: "main", rent: { ...rentDefaults }, home: url })
  home.onAddressChange()
}

async function waitUntil(what: string, pred: () => boolean, ms = 15_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) {
    if (pred()) return
  }
  throw new Error(`Timed out waiting for: ${what}`)
}

async function runHomeTickUntilIdle(pred?: () => boolean) {
  home.homeTick()
  await waitUntil("homeTick idle", () => {
    const st = home.status()
    return st.pending === 0 && (!pred || pred())
  })
}

// Seed local own server so homeGit() can run locally.
save("server", { id: "local", ssh: null, on: true })
show("server", {
  id: "local",
  ssh: null,
  on: true,
  load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 8, totalGb: 16, diskGb: 50 },
})

// 1. Skill content checks: parses, length <= CUT_LIMIT, description <= 120, no JSON form, no private info.
{
  need(cut.CUT_PATH === "skills/cut-a-wish/SKILL.md", `Unexpected CUT_PATH: ${cut.CUT_PATH}`)
  need(cut.CUT_LIMIT === 3_500, `Unexpected CUT_LIMIT: ${cut.CUT_LIMIT}`)
  need(cut.CUT_SKILL.length <= cut.CUT_LIMIT, `CUT_SKILL exceeds CUT_LIMIT (${cut.CUT_SKILL.length} > ${cut.CUT_LIMIT})`)
  need(!looksSecret(cut.CUT_SKILL), "CUT_SKILL must not look like a secret.")

  const parsed = home.parseSkill(cut.CUT_PATH, cut.CUT_SKILL)
  need(parsed.ok, `CUT_SKILL failed to parse: ${!parsed.ok ? parsed.error : ""}`)
  need(parsed.name === "cut-a-wish", `Unexpected skill name: ${parsed.name}`)
  need(parsed.description.length > 0 && parsed.description.length <= 120,
    `CUT_SKILL description must be 1..120 chars, got ${parsed.description.length}: ${parsed.description}`)

  // Must hold NO JSON form.
  need(!/[{}]/.test(cut.CUT_SKILL) && !/```json/i.test(cut.CUT_SKILL),
    "CUT_SKILL must hold no JSON form.")

  // Must hold no URLs, emails, server names, or "judge" wording.
  need(!/https?:\/\/|@|github\.com|terrascale|\b(?:alpha|beta|gamma|delta|omega)\b/i.test(cut.CUT_SKILL),
    "CUT_SKILL must not contain addresses or server names.")
  need(!/\bjudge\b/i.test(cut.CUT_SKILL), "CUT_SKILL must say Angel, never judge.")
  need(cut.CUT_SKILL.includes("## Examples: Ichor"), "CUT_SKILL must have '## Examples: Ichor' heading.")
  need(cut.CUT_SKILL.includes("about ") && cut.CUT_SKILL.includes("Better cut:"),
    "CUT_SKILL must say 'about' for times and show how slow quests should have been cut.")

  // Fixed God prompt stays within 400 characters.
  need(prompts.GOD_LIMIT === 400, `Unexpected GOD_LIMIT: ${prompts.GOD_LIMIT}`)
  need(prompts.GOD.length <= prompts.GOD_LIMIT, `prompts.GOD exceeds ${prompts.GOD_LIMIT} (${prompts.GOD.length})`)

  // Parsed skill body gives general procedure for wide changes, recount, 25-quest budget,
  // strict "after" dependencies, coverage verification, and two-line reply.
  const body = parsed.body
  need(/all pages,\s*fields,\s*entities or style sheets/i.test(body) && /enumerate/i.test(body),
    "CUT_SKILL must tell the God to enumerate affected pages, fields, entities or style sheets before grouping.")
  need(/wiring/i.test(body) && /tests and docs/i.test(body),
    "CUT_SKILL must tell the God to count wiring, tests and docs.")
  need(/smallest useful shared base/i.test(body) && /bounded groups/i.test(body) && /side by side/i.test(body),
    "CUT_SKILL must put only the smallest useful shared base first, then bounded groups running side by side.")
  need(/never hide a sweep/i.test(body) && /setting/i.test(body) && /catch-all/i.test(body),
    "CUT_SKILL must forbid hiding a sweep in the base, a setting or a final catch-all.")
  need(/recount/i.test(body) && /split again/i.test(body) && /15 files/i.test(body) && /3 parts/i.test(body),
    "CUT_SKILL must require recounting every group and splitting again above 15 files or 3 parts.")
  need(/25-quest limit/i.test(body) && /grouping related small items/i.test(body),
    "CUT_SKILL must explain reserving room within the 25-quest limit by grouping related small items within budget.")
  need(/for every "after"/i.test(body) && /absent without that earlier quest/i.test(body),
    "CUT_SKILL must require identifying the new thing that would be absent without an earlier quest for every after.")
  need(/naming habits or conventions/i.test(body) && /already existing helpers/i.test(body) && /incidental file overlap/i.test(body),
    "CUT_SKILL must state that shared naming habits/conventions, already existing helpers and incidental file overlap do not qualify for after.")
  need(/qualifier/i.test(body) && /edge case/i.test(body) && /proof/i.test(body) && /against the resulting goals before replying/i.test(body),
    "CUT_SKILL must require checking every demand, qualifier, edge case and proof against the resulting goals before replying.")
  need(/## Reply\b[\s\S]*two lines:/i.test(body),
    "CUT_SKILL must preserve the two-line reply rule.")
}

// 2. Folder off: readCached returns undefined, homeTick makes no commit.
{
  setHomeUrl("")
  need(home.readCached(cut.CUT_PATH) === undefined, "readCached must return undefined when folder is off.")
  home.homeTick()
  await Bun.sleep(50)
  need(home.status().state === "off" && home.status().pending === 0, "Folder off must do nothing on homeTick.")
}

// 3. Created once in an EMPTY bare repository via homeTick() (and NOT by refresh() alone).
{
  const emptyBare = makeBareRepo()
  setHomeUrl(emptyBare)
  need(home.readCached(cut.CUT_PATH) === undefined, "readCached must return undefined before first load.")

  // refresh() alone must NOT create cut-a-wish (preserves existing home folder trials).
  await home.refresh()
  need(home.readCached("god/INSTRUCTIONS.md") === home.FIRST_INSTRUCTIONS, "refresh() should still seed god/INSTRUCTIONS.md.")
  need(home.readCached(cut.CUT_PATH) === undefined, "refresh() must NOT seed skills/cut-a-wish/SKILL.md.")

  // homeTick() seeds cut-a-wish once.
  await runHomeTickUntilIdle(() => home.readCached(cut.CUT_PATH) === cut.CUT_SKILL)
  const inGit = gitCmd(["--git-dir", emptyBare, "show", `main:${cut.CUT_PATH}`])
  need(inGit === cut.CUT_SKILL, "Seeded skill in empty repo does not match CUT_SKILL.")
  const subject = gitCmd(["--git-dir", emptyBare, "log", "-1", "--format=%s", "main", "--", cut.CUT_PATH]).trim()
  need(subject === "Create the skill cut-a-wish", `Unexpected seed commit subject: ${subject}`)
  const trailer = gitCmd(["--git-dir", emptyBare, "log", "-1", "--format=%(trailers:key=Ichor-Save,valueonly=true)", "main", "--", cut.CUT_PATH]).trim()
  need(trailer === "seed-cut-a-wish", `Unexpected seed trailer: ${trailer}`)

  // Second homeTick() makes no duplicate commit.
  const commitsBefore = Number(gitCmd(["--git-dir", emptyBare, "rev-list", "--count", "main"]).trim())
  home.homeTick()
  await Bun.sleep(100)
  const commitsAfter = Number(gitCmd(["--git-dir", emptyBare, "rev-list", "--count", "main"]).trim())
  need(commitsAfter === commitsBefore, `Second homeTick made extra commit: ${commitsBefore} -> ${commitsAfter}`)
}

// 4. Created once in an EXISTING bare repo; not brought back after deletion; not replaced when edited.
{
  const existingBare = makeBareRepo({ "god/INSTRUCTIONS.md": "# Custom\nBe brief.\n" })
  setHomeUrl(existingBare)

  // homeTick() loads and seeds cut-a-wish once on the existing repo.
  await runHomeTickUntilIdle(() => home.readCached(cut.CUT_PATH) === cut.CUT_SKILL)
  const countSeeded = Number(gitCmd(["--git-dir", existingBare, "rev-list", "--count", "main"]).trim())
  need(countSeeded === 2, `Expected 2 commits (initial + seed-cut-a-wish), got ${countSeeded}`)

  // Edit by owner -> homeTick() + refresh() never replace it.
  const ownerEdited = cut.CUT_SKILL.replace("Cut big wishes into a campaign of small quests that finish and go live fast.", "Owner custom cutting rule.")
  const editRes = await home.save([{ op: "write", path: cut.CUT_PATH, text: ownerEdited }], "Owner customized cut-a-wish", "the owner", "owner-edit-cut")
  need(editRes.ok && editRes.pushed, `Owner edit failed: ${JSON.stringify(editRes)}`)
  await home.refresh()
  home.homeTick()
  await Bun.sleep(100)
  need(home.readCached(cut.CUT_PATH) === ownerEdited, "Owner-edited skill must never be replaced.")
  need(gitCmd(["--git-dir", existingBare, "show", `main:${cut.CUT_PATH}`]) === ownerEdited, "Git repo lost owner edit.")

  // Delete by owner -> homeTick() + refresh() never bring it back.
  const delRes = await home.save([{ op: "remove", path: cut.CUT_PATH }], "Owner removed cut-a-wish", "the owner", "owner-del-cut")
  need(delRes.ok && delRes.pushed, `Owner delete failed: ${JSON.stringify(delRes)}`)
  const countAfterDel = Number(gitCmd(["--git-dir", existingBare, "rev-list", "--count", "main"]).trim())
  await home.refresh()
  home.homeTick()
  await Bun.sleep(100)
  need(home.readCached(cut.CUT_PATH) === undefined, "Deleted cut-a-wish must not be brought back.")
  need(Number(gitCmd(["--git-dir", existingBare, "rev-list", "--count", "main"]).trim()) === countAfterDel,
    "homeTick must not commit after cut-a-wish was deleted.")
}

// 5. Offline makes no commit; two concurrent Ichors + restart make exactly ONE seed commit.
{
  const offBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Online base.\n" })
  const offMoved = `${offBare}.away`
  renameSync(offBare, offMoved)
  setHomeUrl(offBare)
  home.homeTick()
  await Bun.sleep(150)
  need(home.status().pending === 0, `Offline folder must not queue seed-cut-a-wish, pending=${home.status().pending}`)
  renameSync(offMoved, offBare)

  // Two separate Ichor processes racing to seed the same bare repo make exactly ONE seed commit.
  const iso1 = mkdtempSync(`${ownTmp}/race1-`)
  const iso2 = mkdtempSync(`${ownTmp}/race2-`)
  for (const d of [iso1, iso2]) {
    writeFileSync(`${d}/.gitconfig`, "[user]\n\tname = Race\n\temail = test@localhost\n")
  }
  const raceScript = `
    import * as store from ${JSON.stringify(join(repoRoot, "src/store.ts"))}
    import * as home from ${JSON.stringify(join(repoRoot, "src/home.ts"))}
    import { CUT_PATH } from ${JSON.stringify(join(repoRoot, "src/cut.ts"))}
    import { defaults } from ${JSON.stringify(join(repoRoot, "src/elastic.ts"))}
    store.save("server", { id: "local", ssh: null, on: true })
    store.show("server", { id: "local", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 8, totalGb: 16, diskGb: 50 } })
    store.save("settings", { id: "main", rent: { ...defaults }, home: ${JSON.stringify(offBare)} })
    home.onAddressChange()
    home.homeTick()
    for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(25)) {
      if (home.readCached(CUT_PATH) && home.status().pending === 0) process.exit(0)
    }
    console.error("Timed out seeding:", home.status())
    process.exit(1)
  `
  const spawnSeed = (d: string) => Bun.spawn([process.execPath, "-e", raceScript], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: d, ICHOR_HOME: `${d}/ichor`, T3CODE_HOME: `${d}/t3` },
  })
  const pA = spawnSeed(iso1)
  const pB = spawnSeed(iso2)
  const [eA, eB] = await Promise.all([pA.exited, pB.exited])
  need(eA === 0 && eB === 0, `Concurrent seed failed: A=${eA} ${await new Response(pA.stderr).text()} B=${eB} ${await new Response(pB.stderr).text()}`)

  // Restart a third process against the same repo -> still only 1 seed commit!
  const pC = spawnSeed(iso1)
  need((await pC.exited) === 0, `Restart seed check failed: ${await new Response(pC.stderr).text()}`)

  const seedCommits = gitCmd(["--git-dir", offBare, "log", "--format=%H", "main", "--", cut.CUT_PATH]).trim().split("\n").filter(Boolean)
  need(seedCommits.length === 1, `Expected exactly 1 seed commit across 2 Ichors + restart, got ${seedCommits.length}`)
}

// 6. Nightly improve: folder off / skill absent / no delivered quest -> prompt & result as today.
const now = Date.now()
const M = 60_000
const baseModels: Project["models"] = {
  god: "claudeAgent/claude-opus-5-6:medium",
  leader: "claudeAgent/claude-opus-5-6:high",
  party: "claudeAgent/claude-opus-5-6:medium",
  judge: "claudeAgent/claude-opus-5-6:high",
  helper: "claudeAgent/claude-haiku-5-5:low",
}
const proj: Project = save("project", {
  id: "p-cut",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: { ...baseModels },
})
const hero: Leader = save("leader", {
  id: "lead-cut-112233",
  project: proj.id,
  name: "Lin",
  field: "Core",
  avatar: 1,
  xp: 0,
  level: 1,
  delivered: 1,
  memory: [],
  skills: [],
  at: now - 200 * M,
})

// Seed a stopped quest (not delivered yet).
save("quest", {
  id: "q-stopped",
  n: 1,
  project: proj.id,
  title: "Stopped experiment",
  goal: "Try something",
  state: "stopped",
  round: 1,
  at: now - 100 * M,
  ended: now - 90 * M,
})

// The folder status line always lists installed skills, even when there is no cutting lesson.
const withoutFolderStatus = (prompt: string) => prompt.replace(/^God's folder: .*$/m, "")
const learnBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n" })
{
  // 6a. Folder off -> no cut section, cut change dropped.
  setHomeUrl("")
  const promptOff = care.ask(proj, "improve")
  need(!promptOff.includes("## How wishes are cut") && !promptOff.includes('"kind":"cut"'), "Prompt must not mention cut when folder is off.")
  const rOff: Routine = save("routine", { id: "r-off", project: proj.id, kind: "improve", state: "running", at: now - 80 * M })
  const resOff = care.apply(proj, rOff, {
    changes: [{ kind: "cut", source: ["Q1"], old: "One clear topic stays one quest.", new: "Keep one topic as one quest.", why: "Q1" }],
  })
  need(resOff.changes.length === 0, `Cut change must be dropped when folder is off: ${JSON.stringify(resOff.changes)}`)
  remove("routine", rOff.id)

  // 6b. Folder on, WITHOUT the skill -> no cut section.
  setHomeUrl(learnBare)
  await home.refresh()
  need(home.readCached(cut.CUT_PATH) === undefined, "Skill should not exist yet before homeTick.")
  const promptNoSkill = care.ask(proj, "improve")
  need(!promptNoSkill.includes("## How wishes are cut") && !promptNoSkill.includes('"kind":"cut"'), "Prompt must not mention cut without the skill.")

  // 6c. Folder on WITH the skill, but NO delivered quests (only stopped) -> prompt matches folder-off prompt and cut change is dropped.
  await runHomeTickUntilIdle(() => home.readCached(cut.CUT_PATH) === cut.CUT_SKILL)
  const promptNoDeliv = care.ask(proj, "improve")
  need(withoutFolderStatus(promptNoDeliv) === withoutFolderStatus(promptOff), "Prompt with skill present and 0 delivered quests must match folder-off prompt.")
  const rNoDeliv: Routine = save("routine", { id: "r-nodeliv", project: proj.id, kind: "improve", state: "running", at: now - 79 * M })
  const resNoDeliv = care.apply(proj, rNoDeliv, {
    changes: [{ kind: "cut", source: ["Q1"], old: "One clear topic stays one quest.", new: "Keep one topic as one quest.", why: "Q1" }],
  })
  need(resNoDeliv.changes.length === 0, `Cut change must be dropped with 0 delivered quests: ${JSON.stringify(resNoDeliv.changes)}`)
  remove("routine", rNoDeliv.id)

  // 6d. General folder history still records take-backs, but the cutting lesson stays gated.
  const tbGateBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(tbGateBare)
  await runHomeTickUntilIdle(() => home.readCached(cut.CUT_PATH) === cut.CUT_SKILL)
  const editTmp = await home.save(
    [{ op: "replace", path: cut.CUT_PATH, old: "- One clear topic stays one quest.", text: "- One topic stays one quest." }],
    "Update cut-a-wish: temp edit before take-back",
    "Ichor",
    "temp-tb-edit",
  )
  need(editTmp.ok && editTmp.commit, `Temp cut edit failed: ${JSON.stringify(editTmp)}`)
  const tbEdit = await home.takeBack(editTmp.commit, "the owner")
  need(tbEdit.ok, `Temp cut takeBack failed: ${JSON.stringify(tbEdit)}`)
  need(home.takenBackCut().length === 1, "Expected 1 taken-back cut commit in cache.")
  // Skill present + taken-back commit in history + 0 delivered quests -> prompt must NOT leak [taken back]!
  const promptTbNoDeliv = care.ask(proj, "improve")
  need(!promptTbNoDeliv.includes("## How wishes are cut") && !promptTbNoDeliv.includes('"kind":"cut"') && !promptTbNoDeliv.includes("[taken back]"), `No cutting lesson without delivered quests:\n${promptTbNoDeliv}`)

  // Take back the seed commit itself -> skill absent, history still has 'Take back' commits -> prompt must NOT leak [taken back] even with a delivered quest!
  const tbSeedBare = makeBareRepo({ "god/INSTRUCTIONS.md": "Be visual.\n" })
  setHomeUrl(tbSeedBare)
  await runHomeTickUntilIdle(() => home.readCached(cut.CUT_PATH) === cut.CUT_SKILL)
  const seedCommit = gitCmd(["--git-dir", tbSeedBare, "rev-parse", "main"]).trim()
  const tbSeed = await home.takeBack(seedCommit, "the owner")
  need(tbSeed.ok && home.readCached(cut.CUT_PATH) === undefined, "Taking back seed commit must remove skill.")
  need(home.takenBackCut().length === 1, "Expected seed take-back in cache.")
  const tempDelivered = save("quest", {
    id: "q-temp-deliv-tb",
    n: 90,
    project: proj.id,
    title: "Temp delivered",
    goal: "Check absent skill gate",
    state: "delivered",
    round: 1,
    at: now - 75 * M,
    ended: now - 74 * M,
  })
  await home.refresh()
  const promptAbsentAfterTb = care.ask(proj, "improve")
  need(!promptAbsentAfterTb.includes("## How wishes are cut") && !promptAbsentAfterTb.includes('"kind":"cut"') && !promptAbsentAfterTb.includes("[taken back]"),
    `No cutting lesson after taking back the skill:\n${promptAbsentAfterTb}`)
  remove("quest", tempDelivered.id)

  // Restore learnBare for the remaining tests.
  setHomeUrl(learnBare)
  await home.refresh()
}

// 7. Delivered quests with campaign, planned vs repair tasks, files, merges, rounds, and waits -> prompt table & <30k budget.
{
  // Quick quest Q2: 1 planned task, 0 repairs, 2 files, 1 round, 0 merges, 15m work + 45m owner wait = 60m total.
  const q2Start = now - 120 * M
  save("quest", {
    id: "q-2",
    n: 2,
    project: proj.id,
    campaign: { id: "camp-fast", name: "Fast Cuts", order: 1 },
    title: "Small single topic",
    goal: "Do one small thing",
    state: "delivered",
    round: 1,
    merges: 0,
    files: ["src/a.ts"],
    at: q2Start,
    ended: q2Start + 60 * M,
    events: [
      { at: q2Start, what: "posted" },
      { at: q2Start, what: "begun", n: 1, server: "local", model: baseModels.party },
      { at: q2Start + 10 * M, what: "done", n: 1, server: "local" },
      { at: q2Start + 10 * M, what: "judge", server: "local", model: baseModels.judge },
      { at: q2Start + 15 * M, what: "passed" },
      // 45m waiting for owner before pushing/delivered
      { at: q2Start + 60 * M, what: "delivered" },
    ],
  })
  save("task", {
    id: "q-2-t1",
    quest: "q-2",
    n: 1,
    title: "Build small thing",
    brief: "Build it",
    role: "builder",
    files: ["src/a.ts", "src/b.ts"],
    after: [],
    state: "done",
    tries: 1,
  })

  // Slow quest Q3: 2 planned tasks, 2 repair tasks, 5 unique files, 3 rounds, 2 merges, 50m work + 30m room wait + 20m quest wait = 100m total.
  const q3Start = now - 110 * M
  save("quest", {
    id: "q-3",
    n: 3,
    project: proj.id,
    campaign: { id: "camp-fast", name: "Fast Cuts", order: 2 },
    title: "Big multi topic",
    goal: "Do many things",
    state: "delivered",
    round: 3,
    merges: 2,
    files: ["src/c.ts", "src/d.ts"],
    at: q3Start,
    ended: q3Start + 100 * M,
    events: [
      { at: q3Start, what: "posted" },
      { at: q3Start, what: "waits", cause: "room" },
      { at: q3Start + 30 * M, what: "on" },
      { at: q3Start + 30 * M, what: "waits", cause: "quest" },
      { at: q3Start + 50 * M, what: "on" },
      { at: q3Start + 50 * M, what: "begun", n: 1, server: "local", model: baseModels.party },
      { at: q3Start + 80 * M, what: "done", n: 1, server: "local" },
      { at: q3Start + 80 * M, what: "begun", n: 3, server: "local", model: baseModels.party },
      { at: q3Start + 100 * M, what: "done", n: 3, server: "local" },
      { at: q3Start + 100 * M, what: "delivered" },
    ],
  })
  const q3Tasks: Task[] = [
    { id: "q-3-t1", quest: "q-3", n: 1, title: "Part 1", brief: "b", role: "builder", files: ["src/c.ts", "src/e.ts"], after: [], state: "done", tries: 1 },
    { id: "q-3-t2", quest: "q-3", n: 2, title: "Part 2", brief: "b", role: "builder", files: ["src/f.ts"], after: [], state: "done", tries: 1 },
    { id: "q-3-t3", quest: "q-3", n: 3, title: "Repair 1", brief: "b", role: "repair", files: ["src/g.ts"], after: [], state: "done", tries: 1 },
    { id: "q-3-t4", quest: "q-3", n: 4, title: "Repair 2", brief: "b", role: "repair", files: ["src/c.ts"], after: [], state: "done", tries: 1 },
  ]
  for (const t of q3Tasks) save("task", t)

  const prompt = care.ask(proj, "improve")
  need(prompt.includes("## How wishes are cut"), "Prompt missing '## How wishes are cut'.")
  need(prompt.includes('"kind":"cut"'), "Prompt missing cut change kind.")
  need(prompt.includes("replace an example by a better one instead of only adding"), "Prompt missing guidance to replace examples instead of only adding.")
  need(prompt.includes(cut.CUT_SKILL.trimEnd()), "Prompt missing present skill text.")
  // Verify Q2 row: 1 task, 0 repairs, 2 files, 1 round, 0 merges, 15 work min, 60 total min, Fast Cuts #1.
  need(prompt.includes("| Q2 | Small single topic | Fast Cuts #1 | 1 | 0 | 2 | 1 | 0 | 15 | 60 |"),
    `Q2 row mismatch in prompt:\n${prompt.slice(prompt.indexOf("## How wishes are cut"), prompt.indexOf("## Present models"))}`)
  // Verify Q3 row: 2 planned tasks (without repairs), 2 repairs, 5 files, 3 rounds, 2 merges, 50 work min, 100 total min, Fast Cuts #2.
  need(prompt.includes("| Q3 | Big multi topic | Fast Cuts #2 | 2 | 2 | 5 | 3 | 2 | 50 | 100 |"),
    `Q3 row mismatch in prompt:\n${prompt.slice(prompt.indexOf("## How wishes are cut"), prompt.indexOf("## Present models"))}`)
  need(prompt.includes("Quickest: Q2") && prompt.includes("Slowest: Q3"), "Prompt must show quick and slow at a glance.")
}

// 8. Good cut change: 1 commit with its reason, counts among 3 changes (at most 1 cut/night),
//    readCached immediately shows pending overlay, routine undo restores memory without touching folder.
{
  const commitsBefore = Number(gitCmd(["--git-dir", learnBare, "rev-list", "--count", "main"]).trim())
  const oldPassage = "- Quest 26 (quicker trials): about 83 min."
  const newPassage = "- Quest 2 (small single topic): 1 task, 1 Angel round, about 15 min work."
  const rGood: Routine = save("routine", { id: "r-good-cut", project: proj.id, kind: "improve", state: "running", at: now - 5 * M })

  const outGood = care.apply(proj, rGood, {
    changes: [
      { kind: "memory", source: ["Q2"], leader: tag(hero.id), text: "Keep single-topic quests small", why: "Q2 finished in 15m work" },
      { kind: "cut", source: ["Q2"], old: oldPassage, new: newPassage, why: "Q2 is a newer quick example than quest 26" },
      // Second cut in the same night must be dropped!
      { kind: "cut", source: ["Q2"], old: "- Quest 29 (a phone test): about 24 min.", new: "- Quest 29 (phone test): about 24 min.", why: "Q2 second cut" },
      { kind: "skill", source: ["Q3"], leader: tag(hero.id), name: "Check fast", text: "Run focused tests first.", why: "Q3 took 3 rounds" },
      // Fourth accepted change must be dropped because cut counted toward the 3-change cap!
      { kind: "memory", source: ["Q3"], leader: tag(hero.id), text: "Fourth item must be ignored", why: "Q3" },
    ],
  })
  save("routine", { ...rGood, state: "done", ended: now - 4 * M, ...outGood })

  need(outGood.changes.length === 3, `Expected 3 changes (memory + 1 cut + skill), got ${outGood.changes.length}: ${JSON.stringify(outGood.changes)}`)
  const cutLine = outGood.changes.find(c => c.includes("cut-a-wish"))
  need(!!cutLine && cutLine.includes("folder's history") && cutLine.includes("Q2"),
    `Cut change line must say what changed and mention folder's history: ${JSON.stringify(outGood.changes)}`)
  need(!get("leader", hero.id)!.memory.some(m => m.text.includes("Fourth item")), "Cut change must count toward the 3-change limit.")

  // readCached immediately sees the pending save overlaid on top of cache!
  const overlaid = home.readCached(cut.CUT_PATH)
  need(overlaid?.includes(newPassage) && !overlaid.includes(oldPassage), "readCached must reflect queued cut change immediately.")

  // Flush queued save -> exactly ONE new commit with reason & save id cut-<routine.id>.
  await home.refresh()
  const commitsAfter = Number(gitCmd(["--git-dir", learnBare, "rev-list", "--count", "main"]).trim())
  need(commitsAfter === commitsBefore + 1, `Expected 1 commit for good cut change, got ${commitsAfter - commitsBefore}`)
  const commitMsg = gitCmd(["--git-dir", learnBare, "log", "-1", "--format=%s", "main"]).trim()
  const commitTrailer = gitCmd(["--git-dir", learnBare, "log", "-1", "--format=%(trailers:key=Ichor-Save,valueonly=true)", "main"]).trim()
  const commitSha = gitCmd(["--git-dir", learnBare, "rev-parse", "main"]).trim()
  need(commitMsg.includes("Q2 is a newer quick example"), `Commit message must say why, got: ${commitMsg}`)
  need(commitTrailer === `cut-${rGood.id}`, `Unexpected save id trailer: ${commitTrailer}`)
  need(gitCmd(["--git-dir", learnBare, "show", `main:${cut.CUT_PATH}`]).includes(newPassage), "Bare repo missing updated skill text.")

  // Routine undo restores Leader memory & skill WITHOUT changing the folder!
  care.undo(rGood.id)
  const heroUndone = get("leader", hero.id)!
  need(heroUndone.memory.length === 0 && heroUndone.skills.length === 0, "Routine undo must still restore Leader memory and skills.")
  need(gitCmd(["--git-dir", learnBare, "show", `main:${cut.CUT_PATH}`]).includes(newPassage), "Routine undo must not touch the folder.")

  // Taking back the commit in the folder's history prevents repeating the same change!
  const tb = await home.takeBack(commitSha, "the owner")
  need(tb.ok, `takeBack failed: ${JSON.stringify(tb)}`)
  need(home.readCached(cut.CUT_PATH)?.includes(oldPassage), "takeBack must restore old passage in cache.")

  const promptAfterTb = care.ask(proj, "improve")
  need(promptAfterTb.includes("[taken back]") && promptAfterTb.includes("Q2 is a newer quick example"),
    `Prompt must list taken-back cut change:\n${promptAfterTb}`)

  const commitsBeforeRepeat = Number(gitCmd(["--git-dir", learnBare, "rev-list", "--count", "main"]).trim())
  const rRepeat: Routine = save("routine", { id: "r-repeat-tb", project: proj.id, kind: "improve", state: "running", at: now - 3 * M })
  const outRepeat = care.apply(proj, rRepeat, {
    changes: [
      { kind: "cut", source: ["Q2"], old: oldPassage, new: newPassage, why: "Q2 still looks quick" },
    ],
  })
  need(outRepeat.changes.length === 0, `Taken-back cut change must never be repeated: ${JSON.stringify(outRepeat.changes)}`)
  await home.refresh()
  need(Number(gitCmd(["--git-dir", learnBare, "rev-list", "--count", "main"]).trim()) === commitsBeforeRepeat,
    "Repeated taken-back cut change must not make a commit.")

  // Cut-only routine has no routine undo (does not claim to undo the folder).
  const rCutOnly: Routine = save("routine", { id: "r-cut-only", project: proj.id, kind: "improve", state: "running", at: now - 2 * M })
  const outCutOnly = care.apply(proj, rCutOnly, {
    changes: [
      { kind: "cut", source: ["Q2"], old: "- Quest 29 (a phone test): about 24 min.", new: "- Quest 29 (phone test): 1 topic, about 24 min.", why: "Q2 shows single topics stay fast" },
    ],
  })
  save("routine", { ...rCutOnly, state: "done", ended: now - 2 * M, ...outCutOnly })
  need(outCutOnly.changes.length === 1 && outCutOnly.undo === undefined,
    `Cut-only routine must have 1 change and no undo: ${JSON.stringify(outCutOnly)}`)
  let undoErr = ""
  try { care.undo(rCutOnly.id) } catch (e) { undoErr = e instanceof Error ? e.message : String(e) }
  need(undoErr.includes("nothing to take back"), `Cut-only routine must refuse care.undo(): ${undoErr}`)
  await home.refresh()
}

// 9. Every bad cut change changes nothing (and does not consume the 3-change budget).
{
  const beforeSkill = home.readCached(cut.CUT_PATH)!
  const commitsBeforeBad = Number(gitCmd(["--git-dir", learnBare, "rev-list", "--count", "main"]).trim())
  const rBad: Routine = save("routine", { id: "r-bad-cut", project: proj.id, kind: "improve", state: "running", at: now - M })

  // Confirm "about" appears multiple times in the skill so we genuinely test duplicate passage rejection.
  need(beforeSkill.indexOf("about") !== beforeSkill.lastIndexOf("about"), "Expected 'about' to appear more than once.")

  const outBad = care.apply(proj, rBad, {
    changes: [
      // 1) Passage missing
      { kind: "cut", source: ["Q2"], old: "THIS PASSAGE DOES NOT EXIST ANYWHERE", new: "Replacement", why: "Q2" },
      // 2) Passage appears twice (or more)
      { kind: "cut", source: ["Q2"], old: "about", new: "roughly", why: "Q2" },
      // 3) Result too long (> 3,500 chars)
      { kind: "cut", source: ["Q3"], old: "- One clear topic stays one quest.", new: `- One clear topic stays one quest. ${"detail ".repeat(400)}`, why: "Q3" },
      // 4) Secret key in new text
      { kind: "cut", source: ["Q2"], old: "- One clear topic stays one quest.", new: "- Use sk_live_1234567890abcdef123456 here.", why: "Q2" },
      // 5) Secret key in why
      { kind: "cut", source: ["Q2"], old: "- One clear topic stays one quest.", new: "- Keep one topic in one quest.", why: "Q2 password=SuperSecret99!" },
      // 6) Broken front matter (removes closing ---)
      { kind: "cut", source: ["Q2"], old: "---\nname: cut-a-wish", new: "name: cut-a-wish", why: "Q2" },
      // 7) Changed skill name in front matter
      { kind: "cut", source: ["Q2"], old: "name: cut-a-wish", new: "name: other-skill", why: "Q2" },
      // 8) Broken front matter (empty description)
      { kind: "cut", source: ["Q2"], old: "description: Read before turning a wish with several parts into quests, to cut it into small quests that go live quickly.", new: "description: ", why: "Q2" },
      // 9) No quest number in why
      { kind: "cut", source: ["Q2"], old: "- One clear topic stays one quest.", new: "- Single topic stays one quest.", why: "Small quests finish faster" },
      // 10) Only plain numbers (not quest numbers) in why
      { kind: "cut", source: ["Q2"], old: "- One clear topic stays one quest.", new: "- Single topic stays one quest.", why: "Took 2 rounds and 3 tasks" },
      // 11) Quest number NOT in the delivered table (Q1 is stopped, Q999 does not exist)
      { kind: "cut", source: ["Q2"], old: "- One clear topic stays one quest.", new: "- Single topic stays one quest.", why: "Q1 and Q999 were slow" },
      // 12) Valid memory at the end proves refused cuts did NOT consume the 3-change budget!
      { kind: "memory", source: ["Q3"], leader: tag(hero.id), text: "Invalid cuts did not consume budget", why: "Q3" },
    ],
  })
  need(outBad.changes.length === 1 && outBad.changes[0]!.includes("Invalid cuts did not consume budget"),
    `All bad cut changes must be dropped without consuming budget; got: ${JSON.stringify(outBad.changes)}`)
  await home.refresh()
  need(home.readCached(cut.CUT_PATH) === beforeSkill, "Bad cut changes must leave skill text unchanged.")
  need(Number(gitCmd(["--git-dir", learnBare, "rev-list", "--count", "main"]).trim()) === commitsBeforeBad,
    "Bad cut changes must make zero commits.")
}

// 10. Two runs of the same routine id make exactly ONE commit (in-process AND across a second process).
{
  const commitCount = () => Number(gitCmd(["--git-dir", learnBare, "rev-list", "--count", "main"]).trim())
  const gitSkill = () => gitCmd(["--git-dir", learnBare, "show", `main:${cut.CUT_PATH}`])
  const commitsBeforeDup = commitCount()
  const first = {
    kind: "cut", source: ["Q2"], why: "Q2 confirms one topic stays one quest",
    old: "- One clear topic stays one quest.",
    new: "- One clear topic stays a single quest.",
  }
  const second = {
    kind: "cut", source: ["Q2"], why: "Q2 shows unrelated wishes can ship separately",
    old: "- Unrelated wishes become separate quests with no campaign.",
    new: "- Give unrelated wishes separate quests without a campaign.",
  }
  const sameId = "r-dup-cut-once"
  const rDup1: Routine = save("routine", { id: sameId, project: proj.id, kind: "improve", state: "running", at: now - 30_000 })
  const checkedFirst = cut.checkCutChange(first, home.readCached(cut.CUT_PATH)!, new Set([2]), home.takenBackCut(), home.parseSkill)
  need(checkedFirst.ok, `Invalid first proposal: ${JSON.stringify(checkedFirst)}`)
  const outDup1 = care.apply(proj, rDup1, { changes: [first] })
  need(outDup1.changes.length === 1 && outDup1.changes[0] === checkedFirst.proposal.changeLine,
    `Expected the first cut change, got: ${JSON.stringify(outDup1.changes)}`)

  // The retry must be valid on top of the pending edit so only the save id prevents it.
  const pending = home.readCached(cut.CUT_PATH)
  need(pending === checkedFirst.proposal.updated && pending.includes(first.new) &&
    pending.includes(second.old) && !pending.includes(second.new), "Expected only the first replacement pending.")
  const checkedSecond = cut.checkCutChange(second, pending, new Set([2]), home.takenBackCut(), home.parseSkill)
  need(checkedSecond.ok, `Invalid retry proposal: ${JSON.stringify(checkedSecond)}`)
  const op = { op: "replace" as const, path: cut.CUT_PATH, old: second.old, text: second.new }
  const why = `Update cut-a-wish: ${second.why}`
  const valid = home.checkSave([op], why, "Ichor")
  need(valid.ok, `Invalid retry save: ${JSON.stringify(valid)}`)
  const retry = care.apply(proj, rDup1, { changes: [second] })
  need(retry.changes.length === 0, `Duplicate routine reported a change: ${JSON.stringify(retry.changes)}`)
  const duplicate = home.queueSave([op], why, "Ichor", `cut-${sameId}`)
  need(duplicate.ok && duplicate.inserted === false, `Expected a successful duplicate: ${JSON.stringify(duplicate)}`)
  need(home.status().pending === 1 && home.readCached(cut.CUT_PATH) === pending, "Duplicate changed the pending save.")
  await home.refresh()
  need(gitSkill() === pending, "Git must contain only the first replacement.")
  need(commitCount() === commitsBeforeDup + 1, "Expected one commit after the in-process retry.")

  // Second process simulating a restart that queues the SAME save id `cut-${sameId}` against the already-pushed repo.
  const isoDup = mkdtempSync(`${ownTmp}/dup-proc-`)
  writeFileSync(`${isoDup}/.gitconfig`, "[user]\n\tname = Dup\n\temail = test@localhost\n")
  const dupScript = `
    import * as store from ${JSON.stringify(join(repoRoot, "src/store.ts"))}
    import * as home from ${JSON.stringify(join(repoRoot, "src/home.ts"))}
    import { defaults } from ${JSON.stringify(join(repoRoot, "src/elastic.ts"))}
    store.save("server", { id: "local", ssh: null, on: true })
    store.show("server", { id: "local", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 8, totalGb: 16, diskGb: 50 } })
    store.save("settings", { id: "main", rent: { ...defaults }, home: ${JSON.stringify(learnBare)} })
    home.onAddressChange()
    // Queue directly with the same routine save id before syncing, mimicking a pre-sync crash replay.
    const q = home.queueSave([${JSON.stringify(op)}], ${JSON.stringify(why)}, "Ichor", ${JSON.stringify(`cut-${sameId}`)})
    if (!q.ok || q.inserted !== true) { console.error(q); process.exit(1) }
    const st = await home.refresh()
    if (st.state !== "ok" || st.pending !== 0) { console.error(st); process.exit(1) }
  `
  const pDup = Bun.spawn([process.execPath, "-e", dupScript], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: isoDup, ICHOR_HOME: `${isoDup}/ichor`, T3CODE_HOME: `${isoDup}/t3` },
  })
  need((await pDup.exited) === 0, `Duplicate-routine restart check failed: ${await new Response(pDup.stderr).text()}`)
  need(gitSkill() === pending, "Restart replay changed the saved skill.")
  need(commitCount() === commitsBeforeDup + 1, "Restart replay made an extra commit.")

  const fresh: Routine = save("routine", { ...rDup1, id: "r-distinct-cut", at: now })
  const accepted = care.apply(proj, fresh, { changes: [second] })
  need(accepted.changes.length === 1 && accepted.changes[0] === checkedSecond.proposal.changeLine,
    `Expected the second cut change under a new routine id, got: ${JSON.stringify(accepted.changes)}`)
  await home.refresh()
  need(gitSkill() === pending.replace(second.old, second.new), "Git must contain both replacements.")
  need(commitCount() === commitsBeforeDup + 2, "Expected exactly one further commit for the new routine.")
}

// 11. Prompt stays strictly under 30,000 characters with 60 long delivered quests and preserves all key sections.
{
  for (let i = 4; i <= 63; i++) {
    const dur = (10 + (i % 40)) * M
    const ended = now + i * M
    const t0 = ended - dur
    save("quest", {
      id: `q-long-${i}`,
      n: i,
      project: proj.id,
      campaign: { id: `camp-${i}`, name: `Very Long Campaign Name Number ${i} With Extra Words`, order: (i % 5) + 1 },
      title: `Long delivered quest title ${i} ${"extra-detail ".repeat(14)}`,
      goal: `Detailed goal text for quest ${i} ${"requirement ".repeat(35)}`,
      state: "delivered",
      round: (i % 3) + 1,
      merges: i % 2,
      files: [`src/f${i}a.ts`, `src/f${i}b.ts`, `src/f${i}c.ts`],
      at: t0,
      ended,
      events: [
        { at: t0, what: "posted" },
        { at: t0, what: "begun", n: 1, server: "local", model: baseModels.party },
        { at: ended, what: "done", n: 1, server: "local" },
        { at: ended, what: "delivered" },
      ],
    })
    save("task", {
      id: `q-long-${i}-t1`,
      quest: `q-long-${i}`,
      n: 1,
      title: `Task for ${i}`,
      brief: "Do work",
      role: "builder",
      files: [`src/f${i}a.ts`],
      after: [],
      state: "done",
      tries: 1,
    })
  }
  const bigPrompt = care.ask(proj, "improve")
  need(bigPrompt.length < 30_000, `Prompt with 60 long quests must stay < 30,000 chars, got ${bigPrompt.length}`)
  for (const heading of ["## Quest history", "## How wishes are cut", "## Present models", "## Refused", "## Leader [", "## Recent quests"]) {
    need(bigPrompt.includes(heading), `Trimmed prompt missing section: ${heading}`)
  }
  // Table must cap at 15 newest delivered quests (Q63..Q49 present, Q48 absent from table).
  const cutSection = bigPrompt.slice(bigPrompt.indexOf("## How wishes are cut"), bigPrompt.indexOf("## Present models"))
  need(cutSection.includes("| Q63 |") && cutSection.includes("| Q49 |") && !cutSection.includes("| Q48 |"),
    `Table must include only the 15 newest delivered quests (Q63..Q49):\n${cutSection}`)
}

console.log("All cut-a-wish skill, seeding, and nightly learning checks passed.")
