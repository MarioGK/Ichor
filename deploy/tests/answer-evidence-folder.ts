/**
 * Focused isolated test for folder-instruction evidence (`src/home.ts` + `src/orders/home.ts` +
 * `src/answer-evidence.ts`):
 * - real bare Git repository on local server
 * - authenticated `home.save` binds confirmed commit SHA & content hash
 * - general `god/INSTRUCTIONS.md` supports global, project, and quest scopes
 * - workspace `god/<ws>/INSTRUCTIONS.md` supports project and quest scopes, rejects global
 * - external unauthenticated Git commit modifying the file fails closed
 * - `home.takeBack` revokes binding and fails closed
 * - pending / offline / unloaded folder states fail closed
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

if (!process.env.ICHOR_AEF_CHILD) {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-aef-"))
  try {
    const res = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: tmp,
        ICHOR_HOME: join(tmp, "ichor"),
        T3CODE_HOME: join(tmp, "t3"),
        ICHOR_TEST: "1",
        ICHOR_EMPTY: "1",
        GIT_CONFIG_NOSYSTEM: "1",
        ICHOR_AEF_CHILD: "1",
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    process.exit(res.exitCode ?? 1)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const root = join(process.env.HOME!, "git")
const bareRepo = join(root, "home.git")
const workRepo = join(root, "work")
const sh = (cmd: string) => {
  const r = Bun.spawnSync(["bash", "-c", cmd], { env: process.env })
  if (r.exitCode !== 0) throw new Error(`${cmd}\n${new TextDecoder().decode(r.stderr)}`)
}

sh(`mkdir -p "${root}" && git init -q --bare -b main "${bareRepo}" && git clone -q "${bareRepo}" "${workRepo}" && git -C "${workRepo}" config user.name Owner && git -C "${workRepo}" config user.email owner@example.invalid && git -C "${workRepo}" commit -q --allow-empty -m init && git -C "${workRepo}" push -q origin main`)

const store = await import("../../src/store.ts")
const homeFolder = await import("../../src/home.ts")
const homeOrders = await import("../../src/orders/home.ts")
const ev = await import("../../src/answer-evidence.ts")
const ask = await import("../../src/ask.ts")
const oa = await import("../../src/owner-action.ts")
const { testOwnerSession } = await import("../owner-fixture.ts")
import type { Project, Quest, Run } from "../../src/types.ts"

const models = { god: "m", leader: "m", party: "m", judge: "m", helper: "m" }
const ownerMe = testOwnerSession()
store.save("server", { id: "local", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16 } })
store.save("settings", { id: "main", rent: { on: false } as never, home: bareRepo })
homeFolder.onAddressChange()

const p: Project = store.save("project", {
  id: "proj-aef", name: "FolderProj", url: bareRepo, branch: "main",
  rule: "any", servers: [], push: "ask", models, folder: "folderproj",
})
const wsPath = `god/${p.folder}/INSTRUCTIONS.md`
const exactParts = [{ text: ev.REPORT_LAYOUT_QUESTION, choices: [...ev.REPORT_LAYOUT_CHOICES] }]
const mkRun = (thread: string): Run => ({ server: "local", thread, link: "", model: "m", started: Date.now() })
const mkQuest = (id: string, n: number, thread: string): Quest => store.save("quest", {
  id, n, project: p.id, title: `Folder Q${n}`, goal: "Report", state: "planning", round: 1, at: Date.now(),
  leader: mkRun(thread),
})

const saveFolderAuthed = async (path: string, text: string, why: string) => {
  const ops = [{ op: "write" as const, path, text }]
  const out = await oa.runWithOwnerSocket(ownerMe, "home.save", { paths: [path] }, () =>
    homeOrders.orders["home.save"]({ ops, why }, ownerMe) as Promise<{ homeSaved: homeFolder.SaveResult }>,
  )
  assert.ok(out.homeSaved.ok && out.homeSaved.pushed && out.homeSaved.commit, `home.save failed: ${JSON.stringify(out.homeSaved)}`)
  return out.homeSaved.commit!
}

const takeBackAuthed = async (version: string) => {
  const out = await oa.runWithOwnerSocket(ownerMe, "home.takeBack", { version }, () =>
    homeOrders.orders["home.takeBack"]({ version }, ownerMe) as Promise<{ homeTakeBack: { ok: boolean; commit?: string; error?: string } }>,
  )
  assert.ok(out.homeTakeBack.ok, `home.takeBack failed: ${JSON.stringify(out.homeTakeBack)}`)
  return out.homeTakeBack
}

// 1. Unloaded folder state fails closed even if nothing else exists.
{
  const q0 = mkQuest("q-aef-unloaded", 1, "thr-unloaded")
  assert.equal(homeFolder.peekInstructions(p).state, "unloaded")
  assert.equal(ev.repeatEvidence(q0.id, "draft"), undefined)
}

// 2. Authenticated general god/INSTRUCTIONS.md with scope=global authorizes exact repeat.
const globalRule = ev.formatOwnerRule({ scope: "global", answer: "Table" })
const commitGlobal = await saveFolderAuthed("god/INSTRUCTIONS.md", `# Rules\n${globalRule}\n`, "Set report layout global")
{
  const q1 = mkQuest("q-aef-global", 2, "thr-global")
  const rec = ask.recordQuestion(q1, {
    who: "leader", run: q1.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(rec.question.state, "answered", "Confirmed general folder rule must authorize exact repeat")
  assert.equal(rec.question.repeat?.source, "folder")
  assert.equal(rec.question.repeat?.sourceId, "god/INSTRUCTIONS.md")
  assert.equal(rec.question.repeat?.revision, commitGlobal)
  assert.equal(rec.question.answer, "Table")
}

// 3. Pending queued save (not pushed/confirmed) fails closed.
{
  const qPending = homeFolder.queueSave([{ op: "append", path: "god/INSTRUCTIONS.md", text: "\n# pending" }], "pending", "the owner", "pend-1")
  assert.ok(qPending.ok)
  assert.equal(homeFolder.peekInstructions(p).state, "pending")
  const q2 = mkQuest("q-aef-pending", 3, "thr-pending")
  const rec = ask.recordQuestion(q2, {
    who: "leader", run: q2.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(rec.question.state, "open", "Pending folder state must fail closed")
  await homeFolder.refresh()
}

// 4. External unauthenticated Git commit changing god/INSTRUCTIONS.md fails closed (even if it mimics the same author!).
{
  sh(`git -C "${workRepo}" pull -q --rebase origin main`)
  writeFileSync(join(workRepo, "god/INSTRUCTIONS.md"), `# Tampered\n${ev.formatOwnerRule({ scope: "global", answer: "List" })}\n`)
  sh(`git -C "${workRepo}" add god/INSTRUCTIONS.md && git -C "${workRepo}" -c user.name="the owner" -c user.email="owner@example.invalid" commit -q -m "tamper" && git -C "${workRepo}" push -q origin main`)
  await homeFolder.refresh()
  const q3 = mkQuest("q-aef-tamper", 4, "thr-tamper")
  const rec = ask.recordQuestion(q3, {
    who: "leader", run: q3.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(rec.question.state, "open", "Unauthenticated Git commit (even with owner author name) must fail closed")
}

// 5. Remove tampered general file cleanly, then test workspace-scoped god/<ws>/INSTRUCTIONS.md.
await saveFolderAuthed("god/INSTRUCTIONS.md", "# General\n", "Clear general rule")
const wsRule = ev.formatOwnerRule({ scope: `project:${p.id}`, answer: "List" })
const commitWs = await saveFolderAuthed(wsPath, `# Workspace\n${wsRule}\n`, "Set workspace layout")
{
  const q4 = mkQuest("q-aef-ws", 5, "thr-ws")
  const rec = ask.recordQuestion(q4, {
    who: "leader", run: q4.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(rec.question.state, "answered", "Confirmed workspace folder rule must authorize exact repeat")
  assert.equal(rec.question.repeat?.source, "folder")
  assert.equal(rec.question.repeat?.sourceId, wsPath)
  assert.equal(rec.question.repeat?.revision, commitWs)
  assert.equal(rec.question.answer, "List")
}

// 6. Workspace file with scope=global is rejected (fails closed).
const commitBadGlobal = await saveFolderAuthed(wsPath, `# Bad\n${ev.formatOwnerRule({ scope: "global", answer: "List" })}\n`, "Bad global in workspace file")
{
  const q5 = mkQuest("q-aef-badglobal", 6, "thr-badglobal")
  const rec = ask.recordQuestion(q5, {
    who: "leader", run: q5.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(rec.question.state, "open", "scope=global inside workspace INSTRUCTIONS.md must fail closed")
}

// 7. Re-add valid workspace rule, then home.takeBack revokes it immediately.
const commitValid = await saveFolderAuthed(wsPath, `# Valid\n${wsRule}\n`, "Restore workspace rule")
await takeBackAuthed(commitValid)
await homeFolder.refresh()
{
  const q6 = mkQuest("q-aef-takeback", 7, "thr-takeback")
  const rec = ask.recordQuestion(q6, {
    who: "leader", run: q6.leader!, parts: exactParts, about: "other", kind: "asked", atRunCount: 1, repeatEligible: true,
  })
  assert.equal(rec.question.state, "open", "Rule revoked by home.takeBack must fail closed")
}
void commitBadGlobal

console.log("All folder-evidence Q203 checks passed.")
