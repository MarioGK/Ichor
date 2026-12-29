/** Fast lane proof examples, test selection, safeguards and the God prompt budget. */
import { mkdtempSync, rmSync } from "node:fs"
import type { Project, Quest, Task } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function example(prompt: string) {
  return JSON.parse(prompt.trim().split("\n").at(-1)!)
}

const tmp = mkdtempSync("/tmp/ichor-small-prompt-test-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

let code = 0
try {
  const prompts = await import("../../src/prompts.ts")

  const { readProve, formatProofs } = await import("../../src/proving.ts")
  const p = { id: "p1", name: "Ichor", branch: "main" } as unknown as Project
  const q = { id: "q1", n: 1, project: "p1", title: "Small change", goal: "Change one label." } as unknown as Quest
  const t = { id: "t1", quest: "q1", n: 1, title: "Small change", brief: "", after: [], state: "running", tries: 0 } as unknown as Task

  const branch = { base: "origin/ichor/q1", branch: "ichor/q1-1", before: [], files: "" }
  const text = prompts.small(p, q, t, branch)

  const expected = [
    "No deletions, over 8 files",
    "package.json, lock files, .env*",
    "rent-*.ts",
    "access.ts",
    "rights.ts",
    "allow.ts",
    "member.ts",
    "github-app.ts",
    "money (rent, wallet",
    "Ichor checks the files you really changed",
    "fast lane builder",
    "Only write",
    "no app, browser or screenshots",
    "Ichor runs proof and the Angel checks the page",
    "HEAD:ichor/q1-1 only",
    "Stop and answer done:false, small:false",
    "one short, repeatable command proving this change",
    "fresh checkout with dependencies installed and no running server",
    'before:true, list only copied test files in "files"',
    "fail on old code and pass on new",
    "before:false and files:[]",
    "Read AGENTS.md and the relevant files",
    "Keep existing actions and access",
    "src/orders/ and src/web/settings/",
  ]
  for (const needle of expected) {
    need(text.includes(needle), `prompts.small() missing "${needle}":\n${text}`)
  }

  // With the whole check run after going live, builder and Angel run only the tests that concern the change.
  const live = { ...p, after: { commit: "abc", run: { run: "bun run check" }, at: 0, state: "ok" } } as unknown as Project
  const tasked = (project: Project) => [
    prompts.small(project, q, t, branch),
    prompts.look(project, q, { files: "" }),
  ]
  for (const one of tasked(live)) {
    need(one.includes("only the tests that concern it") && !one.includes("the checks of the repository"), `With p.after only the tests that concern it:\n${one}`)
  }
  for (const one of tasked(p)) {
    need(one.includes("the checks of the repository") && !one.includes("only the tests that concern it"), `Without p.after the checks of the repository:\n${one}`)
  }

  const { proof } = example(text)
  need(Array.isArray(proof) && proof.length === 1, "Builder must give exactly one proof")
  const [command] = readProve(proof)
  need(command?.run === "bun deploy/tests/label.ts", "Expected a runnable, focused test")
  need(proof[0].exit === 0 && proof[0].minutes === 2, "Missing expected exit or time limit")
  need(command.before && command.files?.join() === "deploy/tests/label.ts", "Copy only the regression test")
  const retry = prompts.small(p, q, { ...t, prove: [command] }, branch)
  need(JSON.stringify(example(retry).proof) === JSON.stringify(proof), "Keep one command on retry")

  const supplied = await formatProofs([{ id: "P1", what: command, state: "ok" }])
  for (const proofs of [supplied, undefined]) {
    const look = prompts.look(p, { ...q, words: ["Keep the shortcut."] }, { files: "", proofs })
    for (const needle of [
      "1. Change one label.\n2. Keep the shortcut.",
      "Edit, commit and push nothing",
      "No long trial, no wider review",
      "one picture of the changed place at 390 px and one at 1440 px",
      'set "small":false',
      'one "asked" item per wish',
      `each item's "proof" array`,
      'IDs from "Proof Ichor ran" that prove that wish',
      'Use ["P1"] only if P1 proves it',
      "Use [] when no evidence applies, including when no proof was supplied",
      "Never invent IDs or cite unrelated checks",
    ]) {
      need(look.includes(needle), `prompts.look() missing "${needle}":\n${look}`)
    }
    const heading = "Proof Ichor ran (do not run again):"
    need(proofs ? look.includes(`${heading}\n${proofs}`) : !look.includes(heading), "Show only supplied proof")
    const { asked } = example(look)
    const ids = proofs ? '["P1"]' : '[]'
    need(asked[0].of === 1 && JSON.stringify(asked[0].proof) === ids, "Show only supplied IDs on the wish")
  }

  // One scope for whoever decides, builds and checks. Nobody counts files or places by hand.
  const { SMALL_RULE, SMALL_SCOPE } = await import("../../src/small.ts")
  const { tryAsk } = await import("../../src/teach-try.ts")
  const quick = [prompts.look(p, q, { files: "", model: "opencode/cliproxy/opencode-go/deepseek-v4.1-flash" }), prompts.look(p, q, { files: "", model: "claudeAgent/claude-opus-5-6:high" })]
  for (const one of [text, prompts.GOD_RULES, ...quick, tryAsk({ ...p, models: {} } as Project, "Move a button")]) {
    need(one.includes(SMALL_SCOPE), `The same scope must be in every prompt:\n${one}`)
    need(!/two places|1-2 places/.test(one), `No prompt may count places:\n${one}`)
  }
  need(prompts.GOD_RULES.includes(SMALL_RULE) && SMALL_RULE.startsWith('Set "small" on every quest.'), "The God must decide it for every quest")
  need(text.includes("Update the guide that describes what you change"), "The guide belongs to the change")

  need(prompts.GOD.length <= 400, `prompts.GOD exceeds 400 characters: ${prompts.GOD.length}`)
  need(prompts.GOD_RULES.includes("Only requested work becomes quests"), "Current God threads must get the scope rule")
  need(prompts.ABILITIES.cut.includes("To split one wish, first"), "Use the campaign read only when splitting one wish")
  console.log(`Fixture size (characters): small builder ${text.length}, God rules ${prompts.GOD_RULES.length}.`)

  console.log("All small-prompt checks passed.")
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
