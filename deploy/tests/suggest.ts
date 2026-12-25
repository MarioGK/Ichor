/**
 * Checks for nightly improve suggestions (src/suggest.ts, src/care.ts, src/rooms.ts, src/main.ts):
 * - all 5 change kinds (skill, memory, model, servers, wish)
 * - at most 3 changes total across all kinds
 * - unknown model/tier/server, rented server, rule leaving no server, missing Ichor workspace
 * - secret keys rejected in text and why
 * - same suggestion dropped after 'No' (model, reordered servers, and wish phrased in other words)
 * - two answers at once (idempotency), re-check at 'do' time (removed server, archived workspace)
 * - legacy { skills } answer, workspace without Leaders, nothing new since last run, prompt < 30,000 chars
 * - Leader memory limits (NOTE length, duplicates, memoryRoom) and Undo
 * - guest isolation (rooms.guest strips suggest; live guest cannot send `suggestion` order)
 */
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// Own throwaway ICHOR_HOME before importing src/ modules.
const ownTmp = mkdtempSync("/tmp/ichor-suggest-test-")
process.env.HOME = ownTmp
process.env.ICHOR_HOME = `${ownTmp}/ichor`
process.env.T3CODE_HOME = `${ownTmp}/t3`
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => {
  try { rmSync(ownTmp, { recursive: true, force: true }) } catch {}
})

const store = await import("../../src/store.ts")
const care = await import("../../src/care.ts")
const suggest = await import("../../src/suggest.ts")
const rooms = await import("../../src/rooms.ts")
const { tag, NOTE } = await import("../../src/leaders.ts")
const { memoryRoom } = await import("../../src/level.ts")
import type { Leader, Message, Project, Quest, Routine } from "../../src/types.ts"

const { all, get, save, remove, newId } = store
const now = Date.now()
const M = 60_000

const baseModels: Project["models"] = {
  god: "claudeAgent/claude-opus-5-6:medium",
  leader: "claudeAgent/claude-opus-5-6:high",
  party: "claudeAgent/claude-opus-5-6:medium",
  judge: "claudeAgent/claude-opus-5-6:high",
  helper: "claudeAgent/claude-haiku-5-5:low",
}
const altModel = "claudeAgent/claude-sonnet-5-5:medium"
const otherAllowedModel = "openai/gpt-5-codex:high"

// Seed own servers + one rented server.
save("server", { id: "alpha", ssh: null, on: true })
save("server", { id: "beta", ssh: "beta", on: true })
save("server", {
  id: "rented-1",
  ssh: null,
  on: true,
  rented: { instance: "i-1", state: "awake", made: now },
})

// Seed owner user.
save("user", { id: "u-owner", name: "Owner", email: "owner@example.com", role: "owner", at: now })

// Seed main workspace + Ichor's own workspace (using SSH form to test normalization against default HTTPS ICHOR_REPO).
const p1 = save("project", {
  id: "p-app",
  name: "App",
  url: "https://github.com/example/app.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: { ...baseModels },
  allowed: { party: [altModel] },
})

const pIchor = save("project", {
  id: "p-ichor",
  name: "Ichor",
  url: "git@github.com:MarioGK/Ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: { ...baseModels, judge: otherAllowedModel },
})

// 1. repoKey & ichorWorkspace normalization (case, .git, trailing slash, ssh vs https).
{
  const forms = [
    "https://github.com/MarioGK/Ichor",
    "https://github.com/MarioGK/Ichor.git",
    "https://GITHUB.COM/mariogk/ichor/",
    "git@github.com:MarioGK/Ichor.git",
    "git@github.com:mariogk/ichor",
    "ssh://git@github.com/MarioGK/Ichor.git",
    "ssh://git@github.com:22/MarioGK/Ichor",
  ]
  const expected = suggest.repoKey(forms[0]!)
  for (const f of forms) {
    need(suggest.repoKey(f) === expected, `repoKey mismatch for ${f}: ${suggest.repoKey(f)} !== ${expected}`)
  }
  need(suggest.ichorWorkspace()?.id === pIchor.id, "ichorWorkspace() must match SSH repo URL against default HTTPS ICHOR_REPO.")
}

// 2. Workspace without Leaders still works for improve once a quest ended.
{
  need(care.nothing(p1, "improve") !== undefined, "improve must not run before any quest has ended.")
  save("quest", {
    id: "q-1",
    n: 1,
    project: p1.id,
    title: "Initial build",
    goal: "Ship v1",
    state: "delivered",
    round: 2,
    at: now - 50 * M,
    ended: now - 30 * M,
    events: [
      { at: now - 50 * M, what: "posted" },
      { at: now - 50 * M, what: "begun", n: 1, server: "alpha", model: baseModels.party },
      { at: now - 40 * M, what: "again", n: 1, server: "alpha", model: baseModels.party, cause: "fault", why: "Test broke" },
      { at: now - 40 * M, what: "begun", n: 1, server: "alpha", model: baseModels.party },
      { at: now - 30 * M, what: "done", n: 1, server: "alpha" },
      { at: now - 30 * M, what: "delivered" },
    ],
  })
  need(care.nothing(p1, "improve") === undefined, "improve must be allowed in a workspace without Leaders when a quest ended.")
  const promptNoLeader = care.ask(p1, "improve")
  need(promptNoLeader.includes("Q1") && promptNoLeader.includes("Real fault"), "Prompt without Leaders must include tell(history).")
  need(promptNoLeader.includes(altModel) && promptNoLeader.includes(otherAllowedModel), "Prompt must include suggestible models from all workspaces.")
  need(promptNoLeader.includes("alpha (on)") && promptNoLeader.includes("beta (on)") && !promptNoLeader.includes("rented-1"), "Prompt must list own servers and omit rented ones.")

  const rNoLeader: Routine = save("routine", { id: "r-noleader", project: p1.id, kind: "improve", state: "running", at: now - 20 * M })
  const res = care.apply(p1, rNoLeader, {
    changes: [
      { kind: "skill", leader: "missing", name: "No Leader", text: "Should drop", why: "Q1", source: ["Q1"] },
      { kind: "memory", leader: "missing", text: "Should drop", why: "Q1", source: ["Q1"] },
      { kind: "model", tier: "judge", model: otherAllowedModel, why: "Q1 took 2 judge rounds", source: ["Q1"] },
    ],
  })
  need(res.changes.length === 1 && res.changes[0]!.startsWith("Suggested:"), `Expected 1 suggestion without Leaders, got ${JSON.stringify(res.changes)}`)
  need(res.undo === undefined, "Suggestions alone must not create an undo entry.")
  const msg = get("message", `suggest-${rNoLeader.id}-1`)
  need(!!msg && msg.asks === false && !msg.room && msg.suggest?.kind === "model" && msg.suggest.state === "open", "Model suggestion message not created properly.")
  need(msg.text.includes(baseModels.judge) && msg.text.includes(otherAllowedModel), `Suggestion plain text must state old and new model: ${msg.text}`)
  need(get("project", p1.id)!.models.judge === baseModels.judge, "Suggestion must NOT change project model before 'Do it'.")
  // Clean up so later tests start fresh with judge model.
  remove("message", msg.id)
  remove("routine", rNoLeader.id)
}

// 3. All 5 kinds + Leader memory rules (length, duplicates, memoryRoom) + Undo for memory & skills.
const hero: Leader = save("leader", {
  id: "lead-ada-112233",
  project: p1.id,
  name: "Ada",
  field: "Backend",
  avatar: 1,
  xp: 0,
  level: 1,
  delivered: 1,
  memory: [{ id: "m-existing", text: "Existing note about tests", at: now - 60 * M }],
  skills: [],
  at: now - 60 * M,
})

{
  // Test skill + memory + model (3 items)
  const r1: Routine = save("routine", { id: "r-kinds-1", project: p1.id, kind: "improve", state: "running", at: now - 15 * M })
  const longMem = `Always run bun test before shipping ${"x".repeat(400)}`
  const out1 = care.apply(get("project", p1.id)!, r1, {
    changes: [
      { kind: "skill", leader: tag(hero.id), name: "Check tests", text: "Run bun run check before commit.", why: "Q1 failed tests", source: ["Q1"] },
      { kind: "memory", leader: tag(hero.id), text: longMem, why: "Q1 needed a retry", source: ["Q1"] },
      { kind: "model", tier: "party", model: altModel, why: "Q1 retried on party", source: ["Q1"] },
    ],
  })
  save("routine", { ...r1, state: "done", ended: now - 14 * M, ...out1 })
  need(out1.changes.length === 3, `Expected 3 changes, got ${out1.changes.length}: ${JSON.stringify(out1.changes)}`)
  need(out1.changes[2]!.startsWith("Suggested:"), `Routine change line must start with Suggested:, got ${out1.changes[2]}`)

  const adaAfter = get("leader", hero.id)!
  need(adaAfter.skills.length === 1 && adaAfter.skills[0]!.name === "Check tests", "Skill was not added to Leader.")
  need(adaAfter.memory.length === 2, `Expected 2 memories on Ada, got ${adaAfter.memory.length}`)
  need(adaAfter.memory[1]!.text.length === NOTE, `Memory must be trimmed to NOTE (${NOTE}) chars, got ${adaAfter.memory[1]!.text.length}`)

  // Undo restores BOTH memory and skills on Ada!
  care.undo(r1.id)
  const adaUndone = get("leader", hero.id)!
  need(adaUndone.skills.length === 0, "Undo must remove added skill.")
  need(adaUndone.memory.length === 1 && adaUndone.memory[0]!.id === "m-existing", "Undo must remove added memory.")

  // Model suggestion still unchanged until 'Do it'.
  const modelMsgId = `suggest-${r1.id}-1`
  need(get("project", p1.id)!.models.party === baseModels.party, "Party model must stay unchanged before Do it.")
  const answered = suggest.answer(modelMsgId, "do")
  need(answered.suggest?.state === "done" && !!answered.suggest.at, "Answered model suggestion must be done.")
  need(answered.suggest.result?.includes(baseModels.party) && answered.suggest.result?.includes(altModel), `Result must include old and new model: ${answered.suggest.result}`)
  const pAfter = get("project", p1.id)!
  need(pAfter.models.party === altModel, "Party model must be updated after Do it.")
  need(pAfter.models.god === baseModels.god && pAfter.models.leader === baseModels.leader && pAfter.models.judge === baseModels.judge && pAfter.models.helper === baseModels.helper, "Do it for model must save ONLY that tier.")

  // Duplicate memory check + memoryRoom cap (level 1 => 40 notes).
  const fullNotes = Array.from({ length: memoryRoom(1) }, (_, i) => ({
    id: `m-fill-${i}`,
    text: `Unique filled note number ${i}`,
    at: now - (100 - i) * M,
  }))
  save("leader", { ...adaUndone, memory: fullNotes })
  const rCap: Routine = save("routine", { id: "r-cap", project: p1.id, kind: "improve", state: "running", at: now - 13 * M })
  const capOut = care.apply(get("project", p1.id)!, rCap, {
    changes: [
      { kind: "memory", leader: hero.id, text: "unique filled note number 0!", why: "Duplicate with punctuation/case", source: ["Q1"] },
      { kind: "memory", leader: hero.id, text: "Brand new note beyond room limit", why: "Q1 showed it", source: ["Q1"] },
    ],
  })
  need(capOut.changes.length === 1, `Duplicate memory must be dropped, got ${JSON.stringify(capOut.changes)}`)
  const adaCap = get("leader", hero.id)!
  need(adaCap.memory.length === memoryRoom(1), `Leader memory must stay capped at memoryRoom(1)=${memoryRoom(1)}, got ${adaCap.memory.length}`)
  need(adaCap.memory.some(m => m.text === "Brand new note beyond room limit"), "Newest memory note must be kept.")
  save("routine", { ...rCap, state: "done", ended: now - 12 * M, ...capOut })
  care.undo(rCap.id)
  need(get("leader", hero.id)!.memory.length === memoryRoom(1) && !get("leader", hero.id)!.memory.some(m => m.text === "Brand new note beyond room limit"), "Undo after room-capped memory must restore exact before list.")
  save("leader", { ...hero, memory: [{ id: "m-existing", text: "Existing note about tests", at: now - 60 * M }], skills: [] })
}

// 4. Servers + Wish kinds, and MORE THAN THREE cap (at most 3 across all kinds together).
{
  const r2: Routine = save("routine", { id: "r-kinds-2", project: p1.id, kind: "improve", state: "running", at: now - 10 * M })
  const out2 = care.apply(get("project", p1.id)!, r2, {
    changes: [
      { kind: "servers", rule: "only", servers: ["beta", "alpha"], why: "Q1 ran cleanly on alpha and beta", source: ["Q1"] },
      { kind: "wish", text: "Stop retrying merge conflicts before rebasing the branch onto main", why: "Merge retries wasted 15m", source: ["Q1"] },
      { kind: "memory", leader: hero.id, text: "Keep migrations idempotent", why: "Q1 migration ran twice", source: ["Q1"] },
      { kind: "skill", leader: hero.id, name: "Fourth item", text: "Must be cut off by 3-change cap.", why: "Extra", source: ["Q1"] },
      { kind: "model", tier: "judge", model: otherAllowedModel, why: "Fifth item must be cut off", source: ["Q1"] },
    ],
  })
  need(out2.changes.length === 3, `Must take at most 3 changes across all kinds, got ${out2.changes.length}`)
  need(get("leader", hero.id)!.skills.length === 0, "4th item (skill) must be ignored.")
  need(get("message", `suggest-${r2.id}-3`) === undefined, "5th item (3rd suggestion) must not be created.")

  const srvMsg = get("message", `suggest-${r2.id}-1`)!
  const wishMsg = get("message", `suggest-${r2.id}-2`)!
  need(srvMsg.suggest?.kind === "servers" && srvMsg.suggest.servers.join(",") === "alpha,beta", "Server names in suggestion must be sorted.")
  need(wishMsg.suggest?.kind === "wish" && wishMsg.suggest.target === "Ichor", "Wish suggestion must target Ichor workspace.")
  need(get("project", p1.id)!.rule === "any", "Servers rule must stay unchanged before Do it.")
  need(all("message").filter(m => m.project === pIchor.id).length === 0, "Wish must not be sent before Do it.")

  // Approve servers suggestion.
  const srvDone = suggest.answer(srvMsg.id, "do")
  need(srvDone.suggest?.state === "done" && srvDone.suggest.result?.includes("any server") && srvDone.suggest.result?.includes("only alpha, beta"), `Unexpected servers result: ${srvDone.suggest?.result}`)
  need(get("project", p1.id)!.rule === "only" && get("project", p1.id)!.servers.join(",") === "alpha,beta", "Servers rule not saved after Do it.")

  // Two answers at once on wish suggestion: must call wish() only once!
  const [w1, w2] = await Promise.all([
    Promise.resolve().then(() => suggest.answer(wishMsg.id, "do")),
    Promise.resolve().then(() => suggest.answer(wishMsg.id, "do")),
  ])
  need(w1.suggest?.state === "done" && w2.suggest?.state === "done", "Concurrent answers must settle as done.")
  const ichorMsgs = all("message").filter(m => m.project === pIchor.id)
  need(ichorMsgs.length === 1 && ichorMsgs[0]!.id === `wish-${wishMsg.id}` && ichorMsgs[0]!.note === "open", `Wish must be sent exactly once with fixed id, got ${JSON.stringify(ichorMsgs)}`)
  // Answering 'no' afterwards must NOT overwrite 'done'.
  const w3 = suggest.answer(wishMsg.id, "no")
  need(w3.suggest?.state === "done", "Subsequent 'no' must not overwrite 'done'.")
}

// 5. Unknown model, unknown server, rented server, empty/all-excluded server rule, and secret keys in text/why.
{
  // Reset project servers back to any for clean server tests.
  save("project", { ...get("project", p1.id)!, rule: "any", servers: [] })
  const rBad: Routine = save("routine", { id: "r-bad", project: p1.id, kind: "improve", state: "running", at: now - 8 * M })
  const outBad = care.apply(get("project", p1.id)!, rBad, {
    changes: [
      { kind: "model", tier: "party", model: "unknown/model-99:high", why: "Q1", source: ["Q1"] },
      { kind: "model", tier: "party", model: altModel, why: "Already set to altModel", source: ["Q1"] },
      { kind: "model", tier: "bogus", model: otherAllowedModel, why: "Bad tier", source: ["Q1"] },
      { kind: "servers", rule: "only", servers: ["ghost-server"], why: "Unknown server", source: ["Q1"] },
      { kind: "servers", rule: "only", servers: ["rented-1"], why: "Rented server", source: ["Q1"] },
      { kind: "servers", rule: "only", servers: [], why: "Empty only list", source: ["Q1"] },
      { kind: "servers", rule: "but", servers: ["alpha", "beta"], why: "Excludes every own server", source: ["Q1"] },
      { kind: "servers", rule: "weird", servers: ["alpha"], why: "Unknown rule", source: ["Q1"] },
      { kind: "skill", leader: hero.id, name: "Leaky skill", text: "Use sk-live-1234567890abcdef123456", why: "Q1", source: ["Q1"] },
      { kind: "memory", leader: hero.id, text: "Token is ghp_1234567890abcdef1234", why: "Q1", source: ["Q1"] },
      { kind: "wish", text: "Use AKIAIOSFODNN7EXAMPLE in fetch", why: "Q1", source: ["Q1"] },
      { kind: "model", tier: "judge", model: otherAllowedModel, why: "Because password=supersecret123!", source: ["Q1"] },
      // One valid change at the end: invalid ones must NOT consume the 3-change budget!
      { kind: "servers", rule: "but", servers: ["beta"], why: "Q1 had slow runs on beta", source: ["Q1"] },
    ],
  })
  need(outBad.changes.length === 1 && outBad.changes[0]!.includes("any server except beta"), `Expected only the 1 valid change after dropping invalid/secret ones, got ${JSON.stringify(outBad.changes)}`)
}

// 6. Refusal ('No') stays refused for good: same model, same servers (different order), and same wish in other words!
{
  const rRef: Routine = save("routine", { id: "r-ref", project: p1.id, kind: "improve", state: "running", at: now - 6 * M })
  const outRef = care.apply(get("project", p1.id)!, rRef, {
    changes: [
      { kind: "model", tier: "judge", model: otherAllowedModel, why: "Q1 judge slow", source: ["Q1"] },
      { kind: "servers", rule: "only", servers: ["alpha"], why: "Q1 faster on alpha", source: ["Q1"] },
      { kind: "wish", text: "Increase server health check timeout during heavy load", why: "Server lost on Q1", source: ["Q1"] },
    ],
  })
  need(outRef.changes.length === 3, `Expected 3 suggestions to refuse, got ${outRef.changes.length}`)

  for (const n of [1, 2, 3]) {
    const res = suggest.answer(`suggest-${rRef.id}-${n}`, "no")
    need(res.suggest?.state === "no", `Suggestion ${n} must be declined.`)
    // Answering 'do' after 'no' must leave it 'no' and apply nothing.
    const retryDo = suggest.answer(`suggest-${rRef.id}-${n}`, "do")
    need(retryDo.suggest?.state === "no", `Refused suggestion ${n} must stay refused.`)
  }
  need(get("project", p1.id)!.models.judge === baseModels.judge, "Refused model must not apply.")
  need(get("project", p1.id)!.rule === "any", "Refused servers must not apply.")

  // Next improve run tries all three again, including the wish phrased in OTHER words, plus one genuinely different wish.
  const rAgain: Routine = save("routine", { id: "r-again", project: p1.id, kind: "improve", state: "running", at: now - 4 * M })
  const outAgain = care.apply(get("project", p1.id)!, rAgain, {
    changes: [
      { kind: "model", tier: "judge", model: otherAllowedModel, why: "Different reason, same model", source: ["Q1"] },
      { kind: "servers", rule: "only", servers: ["alpha"], why: "Different reason, same servers", source: ["Q1"] },
      { kind: "wish", text: "Raise the timeout for server health checks under heavy load", why: "Rephrased refused wish", source: ["Q1"] },
      { kind: "wish", text: "Parse JSON answers even when agents add prose around the fence", why: "Unreadable answer cause", source: ["Q1"] },
    ],
  })
  need(outAgain.changes.length === 1 && outAgain.changes[0]!.includes("Parse JSON answers"), `Only the genuinely new wish must pass; refused ones must be dropped. Got: ${JSON.stringify(outAgain.changes)}`)
}

// 7. Re-check at 'do' time: server removed, workspace archived, Ichor workspace archived -> error & stays open!
{
  save("server", { id: "gamma", ssh: null, on: true })
  const rLive: Routine = save("routine", { id: "r-recheck", project: p1.id, kind: "improve", state: "running", at: now - 3 * M })
  const outLive = care.apply(get("project", p1.id)!, rLive, {
    changes: [
      { kind: "servers", rule: "only", servers: ["gamma"], why: "Gamma is fast", source: ["Q1"] },
      { kind: "model", tier: "helper", model: altModel, why: "Helper needs more power", source: ["Q1"] },
      { kind: "wish", text: "Record git fetch duration on every worktree creation", why: "Slow setup", source: ["Q1"] },
    ],
  })
  need(outLive.changes.length === 3, `Expected 3 suggestions for recheck test, got ${outLive.changes.length}`)

  // 7a. Remove server gamma before 'do' -> fails plainly, stays open.
  remove("server", "gamma")
  let errSrv = ""
  try { suggest.answer(`suggest-${rLive.id}-1`, "do") } catch (e) { errSrv = e instanceof Error ? e.message : String(e) }
  need(errSrv.includes("gamma"), `Expected missing server error, got: ${errSrv}`)
  need(get("message", `suggest-${rLive.id}-1`)!.suggest?.state === "open", "Failed server suggestion must remain open.")

  // 7b. Archive workspace before 'do' -> fails plainly, stays open.
  save("project", { ...get("project", p1.id)!, archived: Date.now() } as Project)
  let errArch = ""
  try { suggest.answer(`suggest-${rLive.id}-2`, "do") } catch (e) { errArch = e instanceof Error ? e.message : String(e) }
  need(/archived/i.test(errArch), `Expected archived workspace error, got: ${errArch}`)
  need(get("message", `suggest-${rLive.id}-2`)!.suggest?.state === "open", "Suggestion on archived workspace must remain open.")
  // Unarchive p1.
  const p1Clean = { ...get("project", p1.id)! } as Project & { archived?: unknown }
  delete p1Clean.archived
  save("project", p1Clean)

  // 7c. Archive Ichor's own workspace before 'do' on a wish -> fails plainly, stays open.
  save("project", { ...get("project", pIchor.id)!, archived: Date.now() } as Project)
  let errIchorArch = ""
  try { suggest.answer(`suggest-${rLive.id}-3`, "do") } catch (e) { errIchorArch = e instanceof Error ? e.message : String(e) }
  need(/archived/i.test(errIchorArch), `Expected archived Ichor workspace error, got: ${errIchorArch}`)
  need(get("message", `suggest-${rLive.id}-3`)!.suggest?.state === "open", "Wish suggestion when Ichor workspace archived must remain open.")
  // Unarchive Ichor.
  const pIchorClean = { ...get("project", pIchor.id)! } as Project & { archived?: unknown }
  delete pIchorClean.archived
  save("project", pIchorClean)
}

// 8. Legacy { skills: [...] } answer still accepted, nothing-new gate works, and prompt stays under 30,000 chars.
{
  const legacyAt = Date.now() + 500
  const rLegacy: Routine = save("routine", { id: "r-legacy", project: p1.id, kind: "improve", state: "running", at: legacyAt })
  const outLegacy = care.apply(get("project", p1.id)!, rLegacy, {
    skills: [{ leader: hero.id, name: "Legacy skill", text: "Still accepted after restart.", why: "Q1", source: ["Q1"] }],
  })
  need(outLegacy.changes.length === 1 && get("leader", hero.id)!.skills.some(s => s.name === "Legacy skill"), "Legacy { skills } answer must still be accepted.")
  save("routine", { ...rLegacy, state: "done", ended: legacyAt + 100, ...outLegacy })

  // No new quest or other source since rLegacy.at -> nothing() refuses to start an agent.
  need(care.nothing(p1, "improve") !== undefined, "improve must refuse to start when nothing new happened since last run.")

  // Add 80 quests with long titles/reasons to verify prompt stays strictly under 30,000 chars.
  for (let i = 2; i <= 81; i++) {
    save("quest", {
      id: `q-bulk-${i}`,
      n: i,
      project: p1.id,
      title: `Long quest title number ${i} ${"detail ".repeat(15)}`,
      goal: `Goal text ${"details ".repeat(40)}`,
      state: "delivered",
      round: 1,
      at: now + i * 1000,
      ended: now + i * 1000 + 500,
      events: [
        { at: now + i * 1000, what: "posted" },
        { at: now + i * 1000, what: "begun", n: 1, server: "alpha", model: altModel },
        { at: now + i * 1000 + 500, what: "done", n: 1, server: "alpha" },
        { at: now + i * 1000 + 500, what: "delivered" },
      ],
    })
  }
  const bigPrompt = care.ask(p1, "improve")
  need(bigPrompt.length < 30_000, `Prompt must stay under 30,000 chars, got ${bigPrompt.length}`)
  need(bigPrompt.includes("## Quest history") && bigPrompt.includes("## Present models") && bigPrompt.includes("## Refused"), "Trimmed prompt must preserve all key sections.")
  need(bigPrompt.includes("[refused]"), "Prompt must include refused suggestions.")
  need(bigPrompt.includes("[taken back]"), "Prompt must include taken-back changes.")
}

// 9. Guest isolation in rooms.ts AND over live WebSocket order `suggestion`.
{
  const guestUser = save("user", { id: "u-guest", name: "Guest", email: "guest@example.com", role: "guest", at: now })
  const room = save("room", { id: "room-1", name: "Hall", owner: "u-owner", members: ["u-owner", guestUser.id], gods: [p1.id], at: now })
  const guestMe = { id: guestUser.id, owner: false, session: "s-guest" }
  const s = rooms.scope(guestMe)

  // Workspace chat suggestions are invisible to guests.
  const wsSuggest = all("message").find(m => m.suggest && !m.room)!
  need(rooms.guest(s, "message", wsSuggest) === undefined, "Workspace suggestion must be hidden from guest.")

  // Even if a room message carried `suggest`, rooms.guest() strips the field.
  const forged: Message = {
    id: "m-room-forged",
    project: p1.id,
    room: room.id,
    from: "god",
    text: "Hello room",
    at: now,
    suggest: wsSuggest.suggest,
  }
  const view = rooms.guest(s, "message", forged) as Message | undefined
  need(!!view && !("suggest" in view), `rooms.guest must strip suggest field, got: ${JSON.stringify(view)}`)

  // Live server test: guest cannot send `suggestion` order; owner can.
  const liveTmp = mkdtempSync("/tmp/ichor-suggest-live-")
  const port = freePort()
  const url = `http://127.0.0.1:${port}`
  const cwd = join(import.meta.dir, "../..")
  let asked = new URLSearchParams()
  const fakeOAuth = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r): Promise<Response> {
      const path = new URL(r.url).pathname
      if (path === "/oauth/userinfo") return Response.json({ sub: "guest-sub", email: "guest@example.com", email_verified: true, name: "Guest" })
      const form = new URLSearchParams(await r.text())
      if (path !== "/oauth/token" || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) {
        return new Response(null, { status: 400 })
      }
      const claims = { iss: `http://127.0.0.1:${fakeOAuth.port}`, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "guest-sub", nonce: asked.get("nonce") }
      return Response.json({ access_token: "tok", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
    },
  })

  const liveEnv = {
    PATH: process.env.PATH!,
    HOME: liveTmp,
    ICHOR_HOME: liveTmp,
    ICHOR_PORT: `${port}`,
    ICHOR_HOST: "127.0.0.1",
    ICHOR_ORIGIN: url,
    ICHOR_OWNER: "owner@example.com",
    ICHOR_EMPTY: "1",
    TS_URL: `http://127.0.0.1:${fakeOAuth.port}`,
    TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
  }

  // Seed one workspace and one open suggestion into liveTmp before starting main.ts.
  const seeded = Bun.spawnSync([process.execPath, "-e", `
    import { openStore, save } from "./src/store.ts"
    await openStore()
    const m = { god: "a/b:low", leader: "a/b:low", party: "a/b:low", judge: "a/b:low", helper: "a/b:low" }
    save("project", { id: "p-live", name: "Live", url: "https://example.invalid/live.git", branch: "main", rule: "any", servers: [], push: "ask", models: m, allowed: { party: ["a/c:medium"] } })
    save("message", {
      id: "suggest-r1-1", project: "p-live", from: "god", asks: false, at: Date.now(),
      text: "Suggestion: change the Party model from a/b:low to a/c:medium. Q1 retried twice.",
      suggest: { key: "model:party:a/c:medium", kind: "model", tier: "party", model: "a/c:medium", was: "a/b:low", why: "Q1 retried twice", state: "open" },
    })
  `], { cwd, env: liveEnv, stdout: "pipe", stderr: "pipe" })
  need(seeded.exitCode === 0, `Seed failed: ${new TextDecoder().decode(seeded.stderr)}`)

  const app = Bun.spawn([process.execPath, "src/main.ts"], { cwd, env: liveEnv, stdout: "pipe", stderr: "pipe" })
  const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
  const stay = (path: string, init: RequestInit = {}) => fetch(url + path, { redirect: "manual", ...init })
  const openWs = (cookie: string) => {
    const told: any[] = []
    const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: url } } as never)
    ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
    return {
      async until<T>(what: string, pred: (m: any) => T): Promise<NonNullable<T>> {
        for (const end = Date.now() + 3_000; Date.now() < end; await Bun.sleep(10)) {
          for (const item of told) { const hit = pred(item); if (hit) return hit as NonNullable<T> }
        }
        throw new Error(what)
      },
      order: (order: string, x: object) => ws.send(JSON.stringify({ order, ...x })),
      close: () => ws.close(),
    }
  }

  try {
    for (let i = 0; ; i++) {
      if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break
      need(i < 600 && app.exitCode === null, "Live Ichor did not start.")
      await Bun.sleep(25)
    }
    const key = readFileSync(`${liveTmp}/key`, "utf8").trim()
    const ownerCookie = cookieOf(await stay(`/open/${key}`), "ichor")
    const ownerWs = openWs(ownerCookie)
    await ownerWs.until("Owner hello", m => m.docs)

    ownerWs.order("room", { name: "Guest Room", gods: ["p-live"] })
    const rDoc = await ownerWs.until("Room created", m => m.kind === "room" && m.doc)
    ownerWs.order("room.invite", { id: rDoc.id })
    const inv = await ownerWs.until("Invite created", m => m.invite)

    const loginStart = await stay(new URL(inv.url).pathname)
    const loginCookie = cookieOf(loginStart, "ichor-login")
    asked = new URL(loginStart.headers.get("location") ?? url).searchParams
    const cb = await stay(`/auth/callback?code=1&state=${asked.get("state")}`, { headers: { cookie: loginCookie } })
    const guestCookie = cookieOf(cb, "ichor")
    const guestWs = openWs(guestCookie)
    const guestHello = await guestWs.until("Guest hello", m => m.docs && m)
    need(!JSON.stringify(guestHello.docs).includes("suggest-r1-1"), "Guest must not receive workspace suggestion.")

    // Guest tries to answer suggestion -> refused!
    guestWs.order("suggestion", { id: "suggest-r1-1", what: "do" })
    const refused = await guestWs.until("Guest refused", m => m.wrong)
    need(/only the owner/i.test(refused), `Guest suggestion order must be refused, got: ${refused}`)

    // Owner answers suggestion -> succeeds and updates both message and project!
    ownerWs.order("suggestion", { id: "suggest-r1-1", what: "do" })
    const doneMsg = await ownerWs.until("Suggestion done", m => m.kind === "message" && m.doc?.id === "suggest-r1-1" && m.doc?.suggest?.state === "done" && m.doc)
    const updProj = await ownerWs.until("Project updated", m => m.kind === "project" && m.doc?.id === "p-live" && m.doc?.models?.party === "a/c:medium" && m.doc)
    need(doneMsg.suggest.state === "done" && updProj.models.party === "a/c:medium", "Owner suggestion order did not apply.")

    guestWs.close()
    ownerWs.close()
  } finally {
    app.kill()
    await app.exited
    fakeOAuth.stop(true)
    rmSync(liveTmp, { recursive: true, force: true })
  }
}

console.log("All suggest & improve checks passed.")
