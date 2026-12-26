/**
 * Verifies the revised quest 118 routing contract requested by the owner:
 * - No sentence classification by word lists (src/task-assessment.ts is absent; prompts carry no risk/word-list rubric;
 *   unrelated sentences route identically).
 * - The selected role model stays until a real provider limit, including the same builder and Angel in separate threads.
 * - DeepSeek is used only when explicitly selected on the everyday card for a small quest identified by the God,
 *   with current server availability and workspace permission.
 * - Sensitive files and deletions are guarded through the fast lane and before dispatch.
 */
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-task-assessment-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => rmSync(home, { recursive: true, force: true }))

try {
  const cheap = "opencode/opencode-go/deepseek-v4.1-flash"
  const strong = "claudeAgent/claude-opus-5-6:medium"
  const astra = "codex/gpt-6.3-astra:medium"
  const now = Date.now()
  const row = (key: string, maker: string) => {
    const [provider, ...parts] = key.split("/")
    const id = parts.join("/").split(":")[0]!
    return {
      id: provider,
      driver: provider,
      canRun: true,
      more: 0,
      models: [{ id, key: `${provider}/${id}`, name: id, maker, levels: ["medium"], favorite: false }],
    }
  }
  writeFileSync(join(home, "models.json"), JSON.stringify({
    v: 1,
    servers: [{
      id: "listed",
      at: now,
      ok: true,
      more: 0,
      providers: [row(cheap, "DeepSeek"), row(strong, "Anthropic"), row(astra, "OpenAI")],
    }],
  }))

  const store = await import("../../src/store.ts")
  const prompts = await import("../../src/prompts.ts")
  // Exercise existing modules before loading new quest-118 routing helpers so before-code runs fail on assertions, not missing imports.
  const { clearLimits, limitHit, spent } = await import("../../src/models.ts")
  const { extractBlock, forbiddenSmall, parseNameStatusZ } = await import("../../src/small.ts")

  assert.equal(limitHit({ state: "done", text: "The API returned 429.", link: "" }), false, "Mentioning 429 in a completed answer must keep the selected model")
  assert.equal(limitHit({ state: "failed", why: "Server overloaded", text: "", link: "" }), false)

  const diff = "M\0docs/@diff-end.txt\0D\0notes.txt\0"
  const block = extractBlock(`@diff-start\0${diff}@diff-end\n`, "@diff-start", "@diff-end")
  assert.equal(block, diff)
  assert(forbiddenSmall(parseNameStatusZ(block!))?.includes("notes.txt"), "Deletions must be caught by fast-lane diff check")

  // 1. Word-list sentence classifier is gone and planning prompts do not request word-list/risk assessment fields.
  assert.equal(existsSync(join(import.meta.dir, "../../src/task-assessment.ts")), false, "word-list task-assessment module must stay removed")

  const card = { id: "everyday", model: cheap, name: "DeepSeek", for: "Small work", examples: [] }
  const base: Project = {
    id: "p-118",
    name: "Lantern",
    url: "https://example.invalid/lantern.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    teach: [],
    fallback: "auto",
    models: { god: strong, leader: strong, party: strong, judge: strong, helper: strong },
    allowed: { party: [cheap, astra], judge: [astra] },
  }
  const selected: Project = { ...base, teach: [card] }
  const quest: Quest = { id: "q-118", n: 118, project: base.id, title: "Copy fix", goal: "Fix spelling", state: "working", round: 1, at: now }
  const smallQuest: Quest = { ...quest, small: true }

  const leaderPrompt = prompts.leader(selected, quest, { brief: "Leader.", tavern: "", files: "" })
  const replanPrompt = prompts.replan(selected, quest, {
    brief: "Leader.",
    tavern: "",
    files: "",
    questBranch: "ichor/q118",
    done: [],
    failed: [],
    left: [],
    startAt: 1,
  })
  for (const text of [leaderPrompt, replanPrompt]) {
    assert(!text.includes('"riskWhy"'), "prompts must not ask for removed riskWhy field")
    assert(!text.includes('"risk":"low"'), "prompts must not ask for removed risk field")
    assert(text.includes("The selected builder stays until its provider reports a limit or overload."), "prompts must state selected builder stays until limit")
    assert(text.includes("Only a quest marked small by the God can use the owner's everyday DeepSeek choice."), "prompts must state DeepSeek is only for God-marked small quests")
  }

  const { supportsTask } = await import("../../src/task-dispatch.ts")
  const { routeAngel, routeTask } = await import("../../src/task-routing.ts")

  const server = store.save("server", { id: "listed", on: true, ssh: null })
  store.show("server", { ...server, load: { online: true, at: now, cores: 8, freeGb: 12, totalGb: 16, diskGb: 100, load1: 0 } })
  assert.equal(supportsTask(server, cheap), true)

  // 2. Fixed sentences never trigger word-list classification: routing depends only on selected role & God-marked small opt-in.
  for (const sentence of ["Fix a typo", "Review saved data", "Change the engine", "Editar o texto"]) {
    const t = { title: sentence, brief: sentence }
    const normal = routeTask(selected, t, quest)
    assert("model" in normal && normal.model === strong, `Non-small quest must keep selected builder (${sentence})`)
    const optedIn = routeTask(selected, t, smallQuest)
    assert("model" in optedIn && optedIn.model === cheap && optedIn.modelSource === "rule", `Opted-in small quest must use selected DeepSeek (${sentence})`)
    const starterOnly = routeTask({ ...base, teach: undefined }, t, smallQuest)
    assert("model" in starterOnly && starterOnly.model === strong, `Starter family-only card must not opt into DeepSeek (${sentence})`)
  }

  // 3. Selected role model stays until a real provider limit, including same builder and Angel.
  assert.deepEqual(routeAngel(selected, quest, [strong]), { model: strong })

  spent(strong, "429")
  const partyFallback = routeTask(selected, { title: "Work", brief: "Work" }, quest)
  assert("model" in partyFallback && partyFallback.model === astra && partyFallback.stands?.why === "limit")
  assert.deepEqual(routeAngel(selected, quest, [strong]), { model: astra })
  clearLimits()
  assert.deepEqual(routeAngel(selected, quest, [strong]), { model: strong })

  // 4. Sensitive files and deletions are guarded through the fast lane and before dispatch.
  for (const path of ["src/auth.ts", "src/access.ts", "src/keys.ts", "src/billing.ts", "src/engine/part.ts", "src/sign-in.ts", "src/log_in.ts", "src/orders/people.ts"]) {
    const byQuest = routeTask(selected, { title: "Edit", brief: "Edit" }, { ...smallQuest, files: [path] })
    const byTask = routeTask(selected, { title: "Edit", brief: "Edit", files: [path] }, smallQuest)
    assert("model" in byQuest && byQuest.model === strong, `Protected quest path must leave small DeepSeek (${path})`)
    assert("model" in byTask && byTask.model === strong, `Protected task path must leave small DeepSeek (${path})`)
  }

  console.log("ok task-assessment: no word-list classifier, selected roles stay until real limits, DeepSeek only on opted-in small quests, sensitive files and deletions guarded")
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
