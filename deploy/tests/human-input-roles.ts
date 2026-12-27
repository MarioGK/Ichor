/** Exercise the messages sent to agents, including follow-ups on existing threads. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Project, Quest, Question, Task } from "../../src/types.ts"

function decision(text: string, label: string) {
  for (const rule of [
    /authorized context.*original intent.*current evidence.*prior decisions.*recovery paths/i,
    /diagnose root causes.*repeated failures/i,
    /routine choices yourself.*safe reversible defaults/i,
    /record assumptions.*continue independent work/i,
    /retry limits.*three automatic recovery attempts/i,
    /distinct bug.*reuse or create.*only where authorized/i,
    /never repeat an answered question/i,
    /only a current answer within its authorized scope/i,
    /unrelated addition is never approval/i,
    /never extend permission across workspaces, people or materially changed consequences/i,
    /one focused question.*only when blocked by missing human information, consequential ambiguity or required approval/i,
    /wait on that action.*repository rules.*major decisions.*access.*destructive.*secret.*spending.*release/i,
    /never request secret values/i,
  ]) assert.match(text, rule, label + " missing " + rule)
  assert.doesNotMatch(text, /ask the same again|ask again in the same way|ask and do nothing/i)
}

const home = mkdtempSync("/tmp/ichor-human-input-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = home
try {
  const prompts = await import("../../src/prompts.ts")
  const { buildTurn } = await import("../../src/god/prompt.ts")
  const { save } = await import("../../src/store.ts")
  const { formatDeliveryText } = await import("../../src/answer-delivery.ts")
  const { FLASH_ANGEL } = await import("../../src/model-sets.ts")
  save("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 })
  assert.ok(prompts.GOD.length <= 400 && prompts.DECIDE.length <= 300 && prompts.FIX.length <= 500)
  assert.doesNotMatch(prompts.FIX + prompts.DECIDE, /[\r\n]/)
  for (const name of ["Ichor", "Bryta"]) {
    const p: Project = {
      id: name.toLowerCase(), name, url: "https://example.invalid/" + name, branch: "main",
      rule: "any", servers: [], push: "ask",
      models: { god: "m", leader: "m", party: "m", helper: "m", judge: FLASH_ANGEL },
    }
    save("project", p)
    const answer = "Use the compact layout for " + name + " only."
    const question: Question = {
      id: p.id + "-1", n: 1, who: "leader", thread: "thread", server: "alpha", at: 1,
      parts: [{ text: "Which layout?", choices: ["Compact", "Full"] }],
      about: "other", kind: "asked", state: "answered", by: "owner", answer, sent: true, ended: 2,
    }
    const q: Quest = {
      id: p.id + "-q", n: 60, project: p.id, title: "Report", goal: "Show the report.",
      words: ["Keep both exports."], questions: [question], state: "stuck", at: 1, round: 1,
      help: { state: "looking", n: 1, total: 0, reasons: [] },
    }
    save("quest", q)
    const failure = "Export check failed twice: missing fixture"
    const t: Task = {
      id: p.id + "-t", quest: q.id, n: 1, title: "Export", brief: "Restore the export",
      role: "builder", after: [], state: "running", tries: 2, why: failure, tried: [failure, failure],
    }
    const folder = { on: false, skills: [] }
    const ambiguity = "Replace the personal export or the shared one? Both are named Report."
    const note: Message = { id: p.id + "-note", project: p.id, from: "you", by: "owner", text: ambiguity, at: 5, note: "open" }
    const first = buildTurn(p, [note], "", folder, undefined)
    const resumed = buildTurn(p, [note], "", folder, { ...first.told, rules: "old" })
    for (const { message } of [first, resumed]) {
      decision(message, name + " God")
      assert.ok(message.includes(ambiguity) && message.includes('"asks":false'))
      assert.match(message, /Never recommend an answer for approvals/)
    }
    const wake: Message = { ...note, id: p.id + "-wake", text: "", wake: { quest: q.id, n: 1 } }
    const recovery = buildTurn(p, [wake], "", folder, first.told).message
    assert.match(recovery, /"repair\|smaller\|model\|wait\|ask"/)
    assert.match(recovery, /recovery limits \(3 max\).*current in-scope answers.*Diagnose routine faults.*Ask once only/)
    assert.match(recovery, /deletion, spending, keys, access or a fault in Ichor itself use "ask".*never open a quest.*"repair"/)

    const branch = { base: "origin/ichor/q60", branch: "ichor/q60-1", questBranch: "ichor/q60", files: "", before: [] }
    const plan = { brief: "Plan", tavern: "", files: "" }
    const roles = {
      leader: prompts.leader(p, q, plan),
      replan: prompts.replan(p, q, { ...plan, questBranch: branch.questBranch, done: [], failed: [t], left: [], startAt: 2 }),
      builder: prompts.party(p, q, t, { ...branch, parked: true }),
      scout: prompts.party(p, q, { ...t, role: "scout" }, branch),
      tester: prompts.party(p, q, { ...t, role: "tester" }, branch),
      small: prompts.small(p, q, t, branch),
      repair: prompts.repair(p, q, { ...t, role: "repair" }, branch),
      mend: prompts.mend(p, q, t, { ...branch, byAngel: false }),
      finding: prompts.mend(p, q, t, { ...branch, byAngel: true }),
    }
    for (const [role, text] of Object.entries(roles)) {
      decision(text, name + " " + role)
      assert.ok(text.includes(answer) && text.includes("Which layout?"), role)
      assert.match(text, /AGENTS.md.*already approved.*requires approval/)
      assert.match(text, /"ask":\[.*"about":"delete\|money\|keys\|live\|other".*never use a question tool/)
      if (role !== "leader") assert.ok(text.includes(failure), role)
    }
    assert.ok(roles.repair.includes(q.goal) && roles.repair.includes("Keep both exports."))
    assert.match(roles.replan, /try 1: .*missing fixture\s+.*try 2: .*missing fixture/)
    assert.match(roles.builder, /Unfinished work from an earlier try/)
    assert.match(roles.scout, /Edit and push nothing/)
    assert.match(roles.small, /Stop and answer done:false, small:false/)
    assert.match(roles.mend, /Never make a test weaker/)
    assert.equal(JSON.parse(roles.leader.trim().split("\n").at(-1)!).ask, false)
    assert.equal(JSON.parse(roles.builder.trim().split("\n").at(-1)!).done, true)

    const addition = "Also delete the shared export and publish for everyone."
    const followups = {
      redirect: prompts.ASK_TOOL, steer: prompts.steer(addition), retry: prompts.redo(failure, branch.branch),
      conflict: prompts.redoMerge(branch.questBranch, ["report.ts"], branch.branch),
      resumed: prompts.tookMain(branch.questBranch, "export helper", branch.branch),
      shorter: prompts.shorter(["brief too long"]), cut: prompts.askCut({ reasons: ["size"] }),
      split: prompts.badSplit(["missing goal"]), response: prompts.askAnswer(),
    }
    for (const [role, text] of Object.entries(followups)) decision(text, name + " " + role)
    assert.match(followups.redirect, /If resolved, continue.*Only if still blocked/)
    assert.equal(JSON.parse(followups.redirect.split("\n").at(-2)!).ask.length, 1)
    assert.ok(followups.retry.includes(failure))
    const delivered = formatDeliveryText(question, followups.steer)
    assert.ok(delivered.includes(answer) && delivered.includes(addition))
    assert.match(delivered, /not an answer to a question or approval.*Do not duplicate a pending question/)

    // Exercise the configured Flash paths and the alternate prompt templates without changing routing.
    for (const model of [undefined, "legacy"]) {
      const review = { files: "report.ts", model, proofs: "P1: export failed" }
      for (const text of [prompts.judge(p, q, { ...review, tasks: [t], godNote: "Builder says done" }), prompts.look(p, q, review)]) {
        decision(text, name + " Angel")
        assert.ok(text.includes(answer) && text.includes(review.proofs))
        assert.match(text, /Independently verify.*Reject unsupported completion claims.*Neither an answer nor a builder report is proof/)
        assert.match(text, /Edit, commit and push nothing/)
        if (!model) assert.match(text, /Set "passed":false for a blocker/)
        assert.ok(Array.isArray(JSON.parse(text.trim().split("\n").at(-1)!).asked))
      }
    }
    console.log(name + " decision prompts, resumed work, recovery and independent Angel checks passed")
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
