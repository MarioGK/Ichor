/**
 * Checks for quest 32 proof prompts, plan proof validation, page host checks and delivery messages:
 * - GOD fixed prompt <= 400 chars and QUEST_PROOF_RULE <= 140 chars beside quests (not in GOD)
 * - No prompt asks for agent-written "checks"
 * - Every prompt asks for proof (leader, replan, builder, tester, scout, repair, check, shortCheck, redo, judge)
 * - Judge's prompt holds command, exit codes (now and before), time and real output from Ichor
 * - planProofProblems catches missing proof, builder without before:true or why, invalid entries, tester without run, allows scout
 * - going.page enforces https on live host and public addresses
 */
import * as going from "../../src/going.ts"
import * as prompts from "../../src/prompts.ts"
import { changesHome, formatProofs, planProofProblems, readProve } from "../../src/proving.ts"
import { deliveryMessage } from "../../src/quests.ts"
import type { Project, Proof, Quest, Task } from "../../src/types.ts"
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import { formatProofsList } from "../../src/proof-evidence.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const project: Project = {
  id: "proj-proof",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  live: "https://beta.ichor.example/version",
  models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
}

const quest: Quest = {
  id: "q-proof",
  n: 32,
  project: project.id,
  title: "Proof of work",
  goal: "Make Ichor run proof commands itself.",
  words: ["Show proof first."],
  plan: { summary: "Run proof commands", tests: ["bun test"], risks: [], assumed: [] },
  state: "judging",
  round: 1,
  at: Date.now(),
}

const builder: Task = {
  id: "t-1",
  quest: quest.id,
  n: 1,
  title: "Run tests",
  brief: "Implement feature",
  role: "builder",
  done_means: "bun test passes",
  prove: [{ run: "bun test auth.test.ts", before: true, files: ["auth.test.ts"] }],
  files: ["src/auth.ts"],
  after: [],
  state: "done",
  tries: 1,
}
const tester: Task = { ...builder, id: "t-2", n: 2, role: "tester", title: "Test auth" }
const scout: Task = { ...builder, id: "t-3", n: 3, role: "scout", title: "Scout auth", prove: undefined }
const repairTask: Task = { ...builder, id: "t-4", n: 4, role: "repair", title: "Repair auth", prove: undefined }

// 1. GOD fixed text <= 400 chars, proof rule <= 140 chars beside quests (not in GOD).
need(prompts.GOD.length <= 400 && prompts.GOD_LIMIT === 400, `GOD exceeds 400 chars: ${prompts.GOD.length}`)
need(prompts.QUEST_PROOF_RULE.length <= 140 && prompts.QUEST_PROOF_RULE_LIMIT === 140,
  `QUEST_PROOF_RULE exceeds 140 chars: ${prompts.QUEST_PROOF_RULE.length}`)
need(!prompts.GOD.includes(prompts.QUEST_PROOF_RULE), "Proof rule must be beside the list of quests, not in GOD.")
need(/Not proven/i.test(prompts.QUEST_PROOF_RULE) && /proof/i.test(prompts.QUEST_PROOF_RULE),
  `QUEST_PROOF_RULE must mention proof and Not proven: ${prompts.QUEST_PROOF_RULE}`)

const godFirst = prompts.god({
  name: project.name, url: project.url, branch: project.branch,
  notes: ["[123456] Owner: Is it done?"],
  quests: ["32. Proof: delivered (Done.) — Proof: `bun test` passed in 1 s. 1 of 1 proven."],
  memory: [], leaders: [], gods: [],
}, [])
const godLater = prompts.godOn({
  quests: ["32. Proof: delivered (Done.) — Proof: `bun test` passed in 1 s. 1 of 1 proven."],
  notes: ["[123456] Owner: Is it done?"],
})
need(godFirst.includes(prompts.QUEST_PROOF_RULE), `First God turn must include QUEST_PROOF_RULE:\n${godFirst}`)
need(godLater.includes(prompts.QUEST_PROOF_RULE), `Later God turn with changed quests must include QUEST_PROOF_RULE:\n${godLater}`)

// 2. Format real proof with command, exit codes (now + before), time and last lines; verify Judge prompt holds them.
const sampleProofs: Proof[] = [
  {
    id: "P1",
    n: 1,
    what: { run: "bun test auth.test.ts", before: true, files: ["auth.test.ts"] },
    state: "ok",
    now: { key: "k1", commit: "aaaaaaa", tree: "ttttttt", code: 0, ms: 1200, at: 1, server: "alpha", last: "1 pass, 0 fail" },
    before: { key: "k0", commit: "bbbbbbb", tree: "sssssss", code: 1, ms: 900, at: 1, server: "alpha", last: "FAIL expected 401" },
  },
]
const formatted = await formatProofs(sampleProofs, 600)
need(formatted.length <= 600, `Each formatted proof must be <= 600 chars, got ${formatted.length}`)
need(formatted.includes("[P1]") && formatted.includes("bun test auth.test.ts") && formatted.includes("exit 0") && formatted.includes("exit 1") && formatted.includes("1 pass, 0 fail"),
  `Formatted proof missing command/exit codes/output:\n${formatted}`)

const flash = { ...project, models: { ...project.models, judge: FLASH_ANGEL } }
const longCode = "Representative test output with file names and assertions from a completed browser check. ".repeat(8)
const representative = Array.from({ length: 8 }, (_, i): Proof => {
  const proof = sampleProofs[0]!
  return {
    ...proof, id: `P${i + 1}`, what: { ...proof.what, run: `bun deploy/tests/affected-path-${i + 1}.ts` },
    now: { ...proof.now!, last: longCode, out: "new-proof-log" },
    before: { ...proof.before!, last: longCode, out: "old-proof-log" },
  }
})
let mediaReads = 0
const compact = await formatProofsList(representative, 360, async () => { mediaReads++; return undefined }, true)
need(mediaReads === 0, "Flash summaries should not read successful proof logs.")
need(representative.every(pr => compact.includes(`[${pr.id}] $ ${pr.what.run}`)), "Flash summaries must retain every proof ID and command.")
need(compact.includes("now: exit 0") && compact.includes("before: exit 1"), "Flash summaries must retain both exit codes.")
const longProof = { ...representative[0]!, what: { run: "bun " + "argument ".repeat(100) } }
const trimmed = await formatProofsList([longProof], 180, undefined, true)
need(trimmed.length <= 180 && trimmed.includes("before: exit 1"), "Trimming a long command must retain its old and new exit codes.")
const reviewInput = {
  tasks: [builder, tester], files: "Button mockup", known: "Unrelated repository memory. ".repeat(75),
  knows: "Unrelated leader memory. ".repeat(50), righted: ["Preserve the comparison in the repaired test."],
}
const originalPrompt = prompts.judge(project, quest, { ...reviewInput, proofs: await formatProofs(representative, 600) })
const flashPrompt = prompts.judge(flash, quest, { ...reviewInput, proofs: compact })
need(flashPrompt.length < originalPrompt.length / 2, "Flash review should take less than half the representative prompt text.")
need(flashPrompt.includes(quest.goal) && flashPrompt.includes(quest.words![0]!) && flashPrompt.includes("Preserve the comparison"),
  "Shorter review must keep requested work and the check against weakened repair tests.")
need(flashPrompt.includes("material regression") && flashPrompt.includes("hypothetical failures") && !flashPrompt.includes("Unrelated leader memory"),
  "Flash should focus on material evidence.")
need(flashPrompt.includes("Report each failure only once") && flashPrompt.includes('Leave "findings":[] unless there is a separate blocker'),
  "A missed wish must not also be requested as a separate repair.")
const recheck = prompts.judge(flash, quest, { tasks: [], files: "", passed: "abcdef1" })
need(recheck.includes("git diff abcdef1..HEAD") && recheck.includes("Reuse earlier wish evidence"), "A passing Angel's recheck must focus on the join.")
console.log(`Flash review input on the eight-proof fixture: ${originalPrompt.length} → ${flashPrompt.length} characters, ${Math.round((1 - flashPrompt.length / originalPrompt.length) * 100)}% smaller.`)

const allPrompts = {
  leader: prompts.leader(project, quest, { brief: "Leader", tavern: "", files: "" }),
  replan: prompts.replan(project, quest, { brief: "Leader", tavern: "", files: "", questBranch: "ichor/q32", done: [builder], failed: [repairTask], left: [], startAt: 2 }),
  builder: prompts.party(project, quest, builder, { base: "origin/ichor/q32", branch: "ichor/q32-1", before: [], files: "" }),
  tester: prompts.party(project, quest, tester, { base: "origin/ichor/q32", branch: "ichor/q32-2", before: [], files: "" }),
  scout: prompts.party(project, quest, scout, { base: "origin/ichor/q32", branch: "ichor/q32-3", before: [], files: "" }),
  repair: prompts.repair(project, quest, repairTask, { base: "origin/ichor/q32", branch: "ichor/q32-4", questBranch: "ichor/q32", needsProof: true }),
  mend: prompts.mend(project, quest, { ...repairTask, why: "$ bun test\nNow: exit 1" }, { questBranch: "ichor/q32", branch: "ichor/q32-1", byAngel: false }),
  redo: prompts.redo("exit 1", "ichor/q32-1", undefined, "", true),
  judge: prompts.judge(project, quest, { tasks: [builder], files: "", proofs: formatted }),
}

for (const plan of [allPrompts.leader, allPrompts.replan]) {
  need(plan.includes("approval required before implementation") && plan.includes("Release approval is separate"),
    "A later release decision must not block an authorized repair plan")
}

for (const text of [allPrompts.builder, allPrompts.tester, allPrompts.repair, allPrompts.mend]) {
  need(text.includes('{"run":"command","why":"what it verifies"}'), "Show the proof object when assigning work or returning it")
}

// 3. No prompt asks for checks written by an agent.
for (const [name, text] of Object.entries(allPrompts)) {
  need(!text.includes('"checks":'), `Prompt "${name}" must not ask for agent-written "checks":\n${text}`)
  need(!/Checks the builder named/i.test(text), `Prompt "${name}" must not show builder-written checks:\n${text}`)
}

// 4. Each prompt asks for proof (and scout asks for file:line or command+output).
need(allPrompts.leader.includes('"proof":[') && /Ichor runs each command/i.test(allPrompts.leader), "leader must ask for proof")
need(allPrompts.replan.includes('"proof":[') && /Ichor runs each command/i.test(allPrompts.replan), "replan must ask for proof")
need(/Ichor will run, once all tasks are together/i.test(allPrompts.builder) && allPrompts.builder.includes("bun test auth.test.ts"), "builder must see Ichor runs proof and commands")
need(/Ichor will run, once all tasks are together/i.test(allPrompts.tester) && allPrompts.tester.includes("bun test auth.test.ts"), "tester must see Ichor runs proof and commands")
need(/file:line/i.test(allPrompts.scout) && /command\+output/i.test(allPrompts.scout), "scout must back claims with file:line or command+output")
need(/before:true/i.test(allPrompts.repair) && /Ichor runs it/i.test(allPrompts.repair), "repair must ask for proof")
need(/compiled and tested everything once/.test(allPrompts.mend) && allPrompts.mend.includes("Now: exit 1") && /git merge origin\/ichor\/q32/.test(allPrompts.mend), "a repair in the same thread must say what failed and take in the quest first")
need(/Ichor ran the proof itself/i.test(allPrompts.redo), "redo must say Ichor ran the proof itself")

// 5. Judge prompt holds command, exit codes (now and before), time, output, and asks for "proof":["P1"] on asked.
need(allPrompts.judge.includes("[P1]")
  && allPrompts.judge.includes("bun test auth.test.ts")
  && allPrompts.judge.includes("exit 0")
  && allPrompts.judge.includes("exit 1")
  && allPrompts.judge.includes("1.2s")
  && allPrompts.judge.includes("1 pass, 0 fail"),
  `Judge prompt must hold command, exit codes, time and output:\n${allPrompts.judge}`)
need(allPrompts.judge.includes('"proof":["P1"]') && /try the real thing/i.test(allPrompts.judge),
  `Judge prompt must ask for proof IDs on asked and trying the real thing:\n${allPrompts.judge}`)

// 6. Plan proof validation + readProve clamping.
need(planProofProblems([{ n: 1, title: "S", brief: "Read files", role: "scout" }]).length === 0, "scout needs no proof")
need(planProofProblems([{ n: 1, title: "B", brief: "Edit", role: "builder" }]).some(l => l.includes("task 1") && l.includes("no proof")), "builder without proof must fail")
need(planProofProblems([{ n: 1, title: "B", brief: "Edit", role: "builder", proof: [{ run: "bun test" }] }]).length === 0, "a command alone is enough")
need(planProofProblems([{ n: 1, title: "B", brief: "Edit", role: "builder", proof: [{ page: "/" }] }]).some(l => l.includes("needs a command")), "a page without a word about it must fail")
need(planProofProblems([{ n: 1, title: "B", brief: "Edit", role: "builder", proof: [{ run: "bun test", before: true }] }]).length === 0, "builder with before:true passes")
need(planProofProblems([{ n: 1, title: "B", brief: "Edit", role: "builder", proof: [{ picture: "page", why: "copy only" }] }]).length === 0, "builder with picture + why passes")
need(planProofProblems([{ n: 1, title: "B", brief: "Edit", role: "builder", proof: [{ run: "bun test", picture: "page", why: "both" }] }]).some(l => l.includes("exactly one")), "entry with both run and picture must fail")
need(planProofProblems([{ n: 1, title: "T", brief: "Test", role: "tester", proof: [{ picture: "page", why: "no cmd" }] }]).some(l => l.includes("tester needs")), "tester without run must fail")
need(planProofProblems([{ n: 1, title: "T", brief: "Test", role: "tester", proof: [{ run: "bun test" }] }]).length === 0, "tester with run passes")
const clamped = readProve(Array.from({ length: 8 }, (_, i) => ({ run: `cmd ${i}`, minutes: 90, why: "ok" })))
need(clamped.length === 6 && clamped.every(p => p.minutes === 30), `Expected max 6 entries with minutes clamped to 30, got ${JSON.stringify(clamped)}`)

// 7. shorter() carries both over-limit and proof complaints in one message.
const combined = prompts.shorter(["task 1, brief: 50,001 characters, at most 50,000"], ["task 1: has no proof"])
need(combined.includes("over the limit") && combined.includes("needs valid proof") && combined.includes("task 1: has no proof"),
  `Combined shorter() must carry both complaints:\n${combined}`)

// 8. going.page rejects non-https, wrong host, and local addresses.
const wrongHost = await going.page("https://evil.example/secret", "https://beta.ichor.example/version")
need("why" in wrongHost && /beta\.ichor\.example/.test(wrongHost.why), `Wrong host must be refused: ${JSON.stringify(wrongHost)}`)
const httpUrl = await going.page("http://beta.ichor.example/page", "https://beta.ichor.example/version")
need("why" in httpUrl && /https/i.test(httpUrl.why), `HTTP must be refused: ${JSON.stringify(httpUrl)}`)
const localLive = await going.page("/ok", "https://127.0.0.1/version")
need("why" in localLive, `Local live host must be refused: ${JSON.stringify(localLive)}`)

// 9. deliveryMessage: 2 lines without look, 3 lines with look, path resolved to live https link, guest hides commands.
const qDone: Quest = {
  ...quest,
  built: "Added proof runner.",
  look: "/quests/32",
  proofs: sampleProofs,
  asked: [{ of: 1, what: "Run proofs", there: true, saw: "ran", proofs: ["P1"] }],
}
const msgOwner = deliveryMessage(qDone, [builder], { live: project.live })
const linesOwner = msgOwner.split("\n")
need(linesOwner.length === 3 && linesOwner.every(l => l.length <= 200), `Expected 3 lines <= 200 chars: ${JSON.stringify(linesOwner)}`)
need(linesOwner[1]!.includes("bun test auth.test.ts") && linesOwner[1]!.includes("1 of 1 proven"), `Line 2 must be proofLine: ${linesOwner[1]}`)
need(linesOwner[2] === "https://beta.ichor.example/quests/32", `Path look must become live https link: ${linesOwner[2]}`)
const msgNoLook = deliveryMessage({ ...qDone, look: undefined }, [builder], { live: project.live })
need(msgNoLook.split("\n").length === 2, `Missing look must omit line 3: ${JSON.stringify(msgNoLook)}`)

// 10. Plans must not name commands that change HOME (then mise does not find bun).
need(/HOME/.test(allPrompts.leader) && /mise/i.test(allPrompts.leader) && /bun/i.test(allPrompts.leader),
  `leader prompt must forbid commands that change HOME:\n${allPrompts.leader}`)
need(/HOME/.test(allPrompts.replan) && /mise/i.test(allPrompts.replan) && /bun/i.test(allPrompts.replan),
  `replan prompt must forbid commands that change HOME:\n${allPrompts.replan}`)

// Frozen at origin/main f3cebdfe so this comparison also works in a checkout without git refs.
// Main misses /usr/bin/env - bun x, xargs --process-slot-var=HOME (also with a space),
// and abbreviated env options such as --ign and --uns=HOME.
function mainChangesHome(cmd: string): boolean {
  if (!cmd) return false
  // HOME=... or HOME+=... (excluding == comparisons and variables ending in HOME like ICHOR_HOME=)
  if (/(?:^|[\s;|&(`'"\n])HOME(?:\+=|=(?!=))/.test(cmd)) return true
  // unset ... HOME
  if (/(?:^|[\s;|&(`'"\n])unset\s+(?:-[a-zA-Z]+\s+)*(?:[A-Za-z_][A-Za-z0-9_]*\s+)*HOME(?=$|[\s;|&)'"`\n])/.test(cmd)) return true
  // env [opts] -u HOME / --unset=HOME / --unset HOME / -i / --ignore-environment
  if (/(?:^|[\s;|&(`'"\n])env\s+(?:(?:(?:-u|--unset|-C|-S)\s+\S+|-[a-zA-Z]+|--[a-zA-Z-]+(?:=\S+)?)\s+)*(?:(?:-u\s*|--unset(?:=|\s+))HOME|-[a-zA-Z]*i|--ignore-environment)(?=$|[\s;|&)'"`\n])/.test(cmd)) return true
  return false
}

const badHomeCmds = [
  "/usr/bin/time -f %x env HOME=/tmp printenv HOME",
  "/usr/bin/time -p env -i printenv HOME",
  "printf 'HOME=/tmp printenv HOME' | sh",
  "rg --pre 'HOME=/tmp printenv HOME' pattern",
  "rg 'HOME=' --pre=cat",
  "rg --p're' 'HOME=/tmp printenv HOME' pattern",
  "grep 'HOME=' 'unfinished",
  "grep 'HOME='suffix",
  "grep 'HOME=$x'",
  "grep 'HOME=`id`'",
  "grep 'HOME=\\x'",
  "grep 'HOME=' HOME=/tmp",
  "echo 'HOME=/tmp/x'",
  "nice grep -n 'HOME=' src/a.ts",
  "/usr/bin/time -p grep -n 'HOME=' src/a.ts",
  "HOME=/tmp/x bun test",
  "FOO=1 HOME=/tmp/x bun test",
  "HOME=$(mktemp -d) bun deploy/tests/search.ts",
  "HOME= bun test",
  "HOME='' bun test",
  'HOME="" bun test',
  "HOME='/tmp/x y' bun test",
  'HOME="/tmp/x y" bun test',
  "HOME+=/sub bun test",
  "HOME+='/sub' bun test",
  "export HOME=/tmp/x && bun test",
  "export HOME='/tmp/x' && bun test",
  "export 'HOME=/tmp/x' && bun test",
  "export HOME= && bun test",
  "env - bun x",
  "env -u FOO - bun x",
  "env HOME=/tmp/x bun test",
  "env 'HOME=/tmp/x' bun test",
  "env HOME= bun test",
  "env -u HOME bun test",
  "env -uHOME bun test",
  "env --unset=HOME bun test",
  "env --unset HOME bun test",
  "env -u FOO -u HOME bun test",
  "env -i PATH=/bin bun test",
  "env --ignore-environment bun test",
  "unset HOME && bun test",
  "unset FOO HOME; bun test",
  "bash -c 'HOME=/tmp/x bun test'",
  "sh -c 'env - bun x'",
  'bash -lc "export HOME=/tmp/x && bun test"',
  "env CI=1 bash -c 'HOME=/tmp/x bun test'",
  "grep -n 'HOME=' src/a.ts && HOME=/tmp/x bun test",
  "grep -n 'HOME=' src/a.ts || env - bun x",
  "grep -n 'HOME=' src/a.ts; unset HOME",
  "grep -n 'HOME=' src/a.ts | env -uHOME cat",
  "grep -n 'HOME=' src/a.ts\nHOME=/tmp/x bun test",
  "ICHOR_HOME=/tmp/x bun test && export HOME=/tmp/y",
  'echo "$(HOME=/tmp/x bun test)"',
  "nice env - bun x",
  "nice -n 10 env -u HOME bun test",
  "nice -n10 env HOME=/tmp/x bun test",
  "nice -n -5 bash -c 'HOME=/tmp/x bun test'",
  "nice --adjustment=10 env -i bun test",
  "nice --adjustment 10 sh -c 'unset HOME && bun test'",
  "nice -10 env - bun x",
  "/usr/bin/nice -- env - bun x",
  "xargs env - bun x",
  "xargs -0 env -u HOME bun test",
  "xargs -n 1 env HOME=/tmp/x bun test",
  "xargs -0n 1 env - bun x",
  "xargs -0n1 env - bun x",
  "xargs -I {} env HOME=/tmp/x bun test {}",
  "xargs -I{} bash -c 'HOME=/tmp/x bun test \"$1\"' _",
  "xargs -r -P 4 sh -c 'unset HOME; bun test'",
  "xargs --max-args 1 -- env - bun x",
  "printf 'a\\n' | xargs -I{} bash -c 'HOME={} bun test'",
  "nice -n 5 xargs -0 env - bun x",
  "xargs -0 nice -n 5 env - bun x",
  "ionice -c 3 env - bun x",
  "stdbuf -oL env -u HOME bun test",
  "taskset -c 0 env - bun x",
  "nice env HOME=/tmp printenv HOME",
  "nice -n 10 env -i printenv HOME",
  "nice -n10 env - bun x",
  "nice --adjustment=5 env -u HOME printenv HOME",
  'nice -n 5 bash -c "unset HOME && printenv HOME"',
  "echo hi | xargs env -u HOME printenv HOME",
  "echo hi | xargs -0 -n 1 -P 4 env -i printenv HOME",
  "echo hi | xargs -I {} env HOME=/tmp printenv {}",
  "echo hi | xargs -i env - bun x",
  "stdbuf -oL env - bun x",
  "ionice -c 3 env -u HOME printenv HOME",
  "bun exec 'HOME=/tmp printenv HOME'",
  'bun exec "env - bun x"',
  "bun --cwd /tmp exec 'unset HOME && printenv HOME'",
  "bun exec -- 'HOME=/tmp printenv HOME'",
  "find README.md -exec env HOME=/tmp printenv HOME \\;",
  "find . -execdir bash -c 'HOME=/tmp bun test' \\;",
  "find . -ok env - bun x {} +",
  "find . -name -exec -o -exec env -u HOME printenv HOME \\;",
  "flock /dev/null env -i printenv HOME",
  "flock -w 5 /dev/null env -u HOME bun test",
  "flock /dev/null -c 'HOME=/tmp printenv HOME'",
  "flock -nc 'HOME=/tmp printenv HOME' /dev/null",
  "flock --command='unset HOME && printenv HOME' /dev/null",
  "unshare --user env - bun x",
  "sudo env -i printenv HOME",
  "sudo HOME=/tmp printenv HOME",
  "systemd-run --user --scope env - bun x",
  "echo 'HOME=/tmp/x bun test'",
  'bun test -t "rejects HOME=/tmp/x and env - bun x"',
  "echo '$(HOME=/tmp/x bun test)'",
  "env grep -n 'HOME=' src/a.ts",
  `bash -c "grep -n 'HOME=' src/a.ts"`,
  `echo "$(grep -n 'HOME=' src/a.ts)"`,
  "nice -n 10 grep -n 'HOME=' src/a.ts",
  "xargs -0 grep -n 'HOME='",
  "xargs -I {} grep -n 'HOME=' {}",
  "git ls-files -z | xargs -0 grep -n 'HOME='",
  "ionice -c 3 grep -n 'HOME=' src/a.ts",
  "stdbuf -oL grep -n 'HOME=' src/a.ts",
  "taskset -c 0 grep -n 'HOME=' src/a.ts",
  'nice grep -n "HOME=" src/a.ts',
  'nice -n 10 grep -n "HOME=" src/a.ts',
  'echo src/a.ts | xargs grep -n "HOME="',
  'echo src/a.ts | xargs -0 -n 1 grep -n "HOME="',
  'echo src/a.ts | xargs -I {} grep -n "HOME=" {}',
  'stdbuf -oL grep -n "HOME=" src/a.ts',
  'ionice -c 3 grep -n "HOME=" src/a.ts',
  `bun exec "grep -n 'HOME=' src/a.ts"`,
  "find README.md -exec grep -n 'HOME=' {} +",
  "flock /dev/null grep -n 'HOME=' src/a.ts",
  `flock /dev/null -c "grep -n 'HOME=' src/a.ts"`,
  "unshare --user grep -n 'HOME=' src/a.ts",
  "sudo grep -n 'HOME=' src/a.ts",
  "systemd-run --user --scope grep -n 'HOME=' src/a.ts",
  "unset 'HOME'",
  'unset "HOME"',
  "unset -- 'HOME'",
  "unset -v 'HOME'",
  "unset 'FOO' 'HOME'",
  "unset H'O'ME",
  "env -u 'HOME' printenv HOME",
  'env -u "HOME" printenv HOME',
  "env '-u' 'HOME' printenv HOME",
  "env '-uHOME' printenv HOME",
  "env '--unset=HOME' printenv HOME",
  "env --unset='HOME' printenv HOME",
  "env '--unset' 'HOME' printenv HOME",
  "env '-i' printenv HOME",
  'env "-i" printenv HOME',
  "env '-' bun x",
  'env "-" bun x',
  "env '--ignore-environment' bun x",
  "env -u 'FOO' '-' bun x",
  "env -C '/tmp/a b' '-i' printenv HOME",
  "env --split-string='HOME=/tmp' printenv HOME",
  'env --split-string="HOME=/tmp" printenv HOME',
  "env --split-string=HOME=/tmp printenv HOME",
  "env -S'HOME=/tmp' printenv HOME",
  'env -S"HOME=/tmp" printenv HOME',
  "env -SHOME=/tmp printenv HOME",
  "env -S'-i' printenv HOME",
  "env --split-string='-i' printenv HOME",
  "env -S'-' bun x",
  `bash -c "unset 'HOME'; printenv HOME"`,
  `bash -c 'env "-i" printenv HOME'`,
]

const grepSearches = [
  "grep -n 'HOME=' src/a.ts",
  'grep -n "HOME=" src/a.ts',
]
const plainSearches = [
  ...grepSearches,
  "grep -n 'HOME+=' src/a.ts",
  "grep -n 'unset HOME' src/a.ts",
  "grep -n 'env - bun x' src/a.ts",
  "egrep 'HOME=' src/a.ts",
  "fgrep 'HOME=' src/a.ts",
  "rg 'HOME=' src/a.ts",
  "git grep 'HOME=' src/a.ts",
  "grep -n 'HOME=' src/a.ts | wc -l",
  "grep -q 'HOME' src/proving.ts",
  'grep -q "HOME" src/proving.ts',
  "grep -q 'HOME' src/proving.ts && bun test",
  "grep -q 'HOME' src/proving.ts && ICHOR_HOME=/tmp/x bun test",
  "bun test && grep -q 'HOME' src/proving.ts",
  "rg 'HOME' src/proving.ts",
]
for (const sep of [" && ", " || ", "; ", " | ", "\n"]) {
  for (const search of grepSearches) {
    for (const other of ["bun test", "ICHOR_HOME=/tmp/x bun test"]) {
      plainSearches.push(search + sep + other, other + sep + search)
    }
  }
  for (const literal of ["'HOME='", '"HOME="']) {
    const search = `grep -n ${literal} src/proving.ts`
    for (const quote of ["'", '"']) {
      const home = `${quote}HOME${quote}`
      const ignore = `${quote}-i${quote}`
      for (const other of [
        `unset ${home}; printenv HOME`,
        `env -u ${home} printenv HOME`,
        `env ${ignore} printenv HOME`,
        // Exercise the guard without a trailing printenv HOME.
        `env ${ignore} bun x`,
        `unset ${home}`,
        `echo ${home}`,
        `echo ${quote}unset${quote}`,
      ]) {
        badHomeCmds.push(search + sep + other, other + sep + search)
      }
    }
  }
  // Harmless search patterns (no HOME= in the search literal) must not hide quoted HOME changes.
  for (const literal of ["'HOME'", '"HOME"']) {
    const search = `grep -q ${literal} src/proving.ts`
    for (const quote of ["'", '"']) {
      const home = `${quote}HOME${quote}`
      const ignore = `${quote}-i${quote}`
      const dash = `${quote}-${quote}`
      for (const other of [
        `unset ${home}; printenv HOME`,
        `env -u ${home} printenv HOME`,
        `env ${ignore} printenv HOME`,
        `env ${dash} bun x`,
        `env ${ignore} bun x`,
        `unset ${home}`,
        `env --split-string=${quote}HOME=/tmp${quote} printenv HOME`,
        `env -S${quote}HOME=/tmp${quote} printenv HOME`,
      ]) {
        badHomeCmds.push(search + sep + other, other + sep + search)
      }
    }
  }
}
const okHomeCmds = [
  ...plainSearches,
  "bun run check",
  "bun deploy/tests/proving.ts",
  "ICHOR_HOME=/tmp/x bun test",
  "T3CODE_HOME=/tmp/x bun test",
  "XDG_CONFIG_HOME=/tmp/x bun test",
  "HOME_DIR=/tmp/x bun test",
  'bun test "$HOME/foo"',
  "env CI=1 grep -i foo bar",
  'echo "${HOME}/ichor"',
  'FOO="$HOME/bar" bun test',
  "export ICHOR_HOME=/tmp/x && bun test",
  "unset ICHOR_HOME && bun test",
  "env -u ICHOR_HOME bun test",
  "env ICHOR_HOME=/tmp/x bun test",
  "env --split-string='ICHOR_HOME=/tmp' printenv HOME",
  "env --split-string=ICHOR_HOME=/tmp printenv HOME",
  "env -S'ICHOR_HOME=/tmp' printenv HOME",
  "env -SICHOR_HOME=/tmp printenv HOME",
  "grep -q 'HOME' src/proving.ts && env --split-string='ICHOR_HOME=/tmp' bun test",
  "grep -q 'HOME' src/proving.ts && env -S'ICHOR_HOME=/tmp' bun test",
  "env CI=1 bun test -i",
  "env CI=1 grep -u foo bar",
  "env CI=1 cat -",
  "env bun test -- -u HOME",
  "find . -name '*HOME=*'",
]
const homeFailures: string[] = []
for (const cmd of [...badHomeCmds, ...okHomeCmds]) {
  const rejected = changesHome(cmd)
  if (mainChangesHome(cmd) && !plainSearches.includes(cmd) && !rejected) {
    homeFailures.push(`lost HOME rejection from main: ${cmd}`)
  }
  const expected = badHomeCmds.includes(cmd)
  if (rejected !== expected) homeFailures.push(`changesHome expected rejection=${expected}: ${cmd}`)
  const errors = planProofProblems([{ ...builder, proof: [{ run: cmd }] }], 20, [cmd])
  const locations = expected ? ["task 1, proof 1:", "tests[1]:"] : []
  if (errors.length !== locations.length
    || !locations.every(location => errors.some(e => e.startsWith(location) && e.includes("HOME")))) {
    homeFailures.push(`planProofProblems expected rejection=${expected}: ${cmd}: ${JSON.stringify(errors)}`)
  }
}
need(!homeFailures.length, homeFailures.join("\n"))

const homeBuilderErr = planProofProblems([{ n: 1, title: "B", brief: "Edit", role: "builder", proof: [{ run: "HOME=/tmp/x bun test", before: true }] }])
need(homeBuilderErr.length === 1 && /task 1, proof 1/.test(homeBuilderErr[0]!) && /HOME/.test(homeBuilderErr[0]!) && /mise/i.test(homeBuilderErr[0]!),
  `builder HOME= proof must be rejected once with clear reason: ${JSON.stringify(homeBuilderErr)}`)
const homeEnvDashErr = planProofProblems([{ n: 1, title: "B", brief: "Edit", role: "builder", proof: [{ run: "env - bun x", before: true }] }])
need(homeEnvDashErr.length === 1 && /task 1, proof 1/.test(homeEnvDashErr[0]!) && /HOME/.test(homeEnvDashErr[0]!),
  `builder env - proof must be rejected: ${JSON.stringify(homeEnvDashErr)}`)
const homeTesterErr = planProofProblems([{ n: 2, title: "T", brief: "Test", role: "tester", proof: [{ run: "export HOME=/tmp/x; bun test" }] }])
need(homeTesterErr.some(l => l.includes("task 2, proof 1") && l.includes("HOME")),
  `tester HOME= proof must be rejected: ${JSON.stringify(homeTesterErr)}`)
const homeScoutErr = planProofProblems([{ n: 3, title: "S", brief: "Read", role: "scout", proof: [{ run: "env -u HOME bun test" }] }])
need(homeScoutErr.some(l => l.includes("task 3, proof 1") && l.includes("HOME")),
  `scout HOME unset proof must be rejected: ${JSON.stringify(homeScoutErr)}`)
const homeTestsErr = planProofProblems(
  [{ n: 1, title: "B", brief: "Edit", role: "builder", proof: [{ run: "ICHOR_HOME=/tmp/x bun test", before: true }] }],
  20,
  ["bun run check", "HOME=/tmp/y bun test"],
)
need(homeTestsErr.length === 1 && homeTestsErr[0]!.includes("tests[2]") && homeTestsErr[0]!.includes("HOME"),
  `plan tests[] changing HOME must be rejected: ${JSON.stringify(homeTestsErr)}`)
const homeEnvDashTestsErr = planProofProblems(
  [{ n: 1, title: "B", brief: "Edit", role: "builder", proof: [{ run: "grep -n 'HOME=' src/a.ts", before: true }] }],
  20,
  ["bun run check", "env - bun x"],
)
need(homeEnvDashTestsErr.length === 1 && homeEnvDashTestsErr[0]!.includes("tests[2]") && homeEnvDashTestsErr[0]!.includes("HOME"),
  `plan tests[] with env - must be rejected while grep proof is allowed: ${JSON.stringify(homeEnvDashTestsErr)}`)
need(
  planProofProblems(
    [{ n: 1, title: "B", brief: "Edit", role: "builder", proof: [{ run: "ICHOR_HOME=/tmp/x bun test", before: true }] }],
    20,
    ["bun run check", "T3CODE_HOME=/tmp/y bun test"],
  ).length === 0,
  "ICHOR_HOME and T3CODE_HOME must be allowed in plan proof and tests",
)
need(
  planProofProblems(
    [{ n: 1, title: "B", brief: "Edit", role: "builder", proof: [{ run: "grep -n 'HOME=' src/a.ts", before: true }] }],
    20,
    ["bun run check", "grep -n 'HOME=' src/a.ts"],
  ).length === 0,
  "grep -n 'HOME=' src/a.ts must be allowed in plan proof and tests",
)
console.log("All proof-prompts checks passed.")
