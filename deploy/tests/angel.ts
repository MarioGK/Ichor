/**
 * Checks that every visible word for the independent last check says "Angel" (never "Judge"),
 * while code and data names ("judge", "judging", models.judge, events, branches) stay unchanged:
 * (a) AST scan of string literals, template pieces and JSX text in src/** and deploy/ichor.ts;
 * (b) all made-up quests through say() (owner & guest), badge(), steps(), questLine(), formatState(), tell();
 * (c) models.pick() for tier "judge", t3.titles.judge(), prompts.GOD.length <= 400;
 * (d) README.md, AGENTS.md (except its one explaining line), and babysit-ichor SKILL.md.
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"
import ts from "typescript"
import { history, tell } from "../../src/history.ts"
import * as models from "../../src/models.ts"
import * as prompts from "../../src/prompts.ts"
import * as status from "../../src/status.ts"
import * as t3 from "../../src/t3.ts"
import type { Project, Quest, QuestState } from "../../src/types.ts"
import { formatState, questLine, type State } from "../ichor.ts"
import { NOW, project, quests, tasks, titleOf } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const root = join(import.meta.dir, "../..")

// --- (a) AST scan of all string literals, template pieces and JSX text in src/** and deploy/ichor.ts ---

function collectSourceFiles(dir: string, out: string[]) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) collectSourceFiles(full, out)
    else if (full.endsWith(".ts") || full.endsWith(".tsx")) out.push(full)
  }
}

type Allowed = { file: string; match: (text: string) => boolean; reason: string }

const ALLOWED: readonly Allowed[] = [
  {
    file: "src/prompts.ts",
    match: t => t.includes('"judge":""') && t.includes('"tasks":['),
    reason: "PLAN_JSON wire schema keeps the JSON key name judge",
  },
  {
    file: "src/prompts.ts",
    match: t => t.includes('Leave "model" or "judge" (the model of the Angel) empty'),
    reason: "modelGuide explains that the JSON field judge names the model of the Angel",
  },
  {
    file: "src/prompts.ts",
    match: t => t.includes('Leave "judge" empty for the usual Angel'),
    reason: "the rules for models name the JSON field judge of the plan",
  },
  {
    file: "src/prompts.ts",
    match: t => t.includes('"tier":"party|judge"') && t.includes('"fix":{'),
    reason: "FIX wire schema keeps the JSON tier value judge",
  },
  {
    file: "src/stuck/files.ts",
    match: t => t.startsWith('- Angel (tier "judge"):'),
    reason: "wake start file explains that the Angel uses JSON tier value judge",
  },
  {
    file: "src/care.ts",
    match: t => t.includes('"tier":"god|leader|party|judge|helper"'),
    reason: "care improve JSON schema keeps tier key judge and explains it is the Angel",
  },
  {
    file: "src/cleanup.ts",
    match: t => t.includes('ichor/q${QN}-judge-'),
    reason: "cleanup shell script matches ichor/qN-judge-N branch names",
  },
  {
    file: "src/engine/judging.ts",
    match: t => t.includes('git checkout -q -B judge "origin/$B"'),
    reason: "git merge script uses local temporary branch name judge",
  },
  {
    file: "src/angel-review.ts",
    match: t => t === "-judge-flash-",
    reason: "Flash review branch suffix keeps the internal cleanup prefix",
  },
  {
    file: "src/engine/seraphim.ts",
    match: t => t === "-judge-",
    reason: "branch naming keeps ichor/qN-judge-N",
  },
  {
    file: "src/engine/quest-repos.ts",
    match: t => t.includes('git checkout -q -B judge "origin/$B"'),
    reason: "the same merge script for each further repository",
  },
  {
    file: "src/engine/judging.ts",
    match: t => t === "-judge-",
    reason: "branch naming keeps ichor/qN-judge-N",
  },
  {
    file: "src/t3.ts",
    match: t => t === "[JUDGE R",
    reason: "titled() accepts the old [JUDGE R thread title prefix during rollout",
  },
  {
    file: "src/web/game/board.tsx",
    match: t => t === ":judge",
    reason: "internal React key suffix for the active Angel run",
  },
  {
    file: "src/web/game/glance/entities.ts",
    match: t => t === "did-judge-",
    reason: "internal Doing and Line keys keep code name judge",
  },
  {
    file: "src/web/game/glance/quest-doing.ts",
    match: t => t === "prep-judge-" || t === "judge-",
    reason: "internal Doing and Line keys keep code name judge",
  },
  {
    file: "src/web/game/glance/quest-lines.ts",
    match: t => t === "step-judge",
    reason: "internal Doing and Line keys keep code name judge",
  },
  {
    file: "src/web/game/history.tsx",
    match: t => t === "-judging" || t === "var(--hist-judging)",
    reason: "SVG pattern id and CSS variable match Part key judging",
  },
  {
    file: "src/web/game/kit.tsx",
    match: t => t === "judge-emblem",
    reason: "internal SigilRole discriminator keeps judge-emblem alias",
  },
  {
    file: "src/web/game/quest.tsx",
    match: t => t === "step-judge",
    reason: "matches internal Line key step-judge",
  },
  {
    file: "src/web/game/search.tsx",
    match: t => t.includes("angel judge"),
    reason: "hidden search keyword fallback so typing judge still finds Angel model settings",
  },
]

{
  const files: string[] = [join(root, "deploy/ichor.ts")]
  collectSourceFiles(join(root, "src"), files)
  files.sort()

  const bad: string[] = []
  for (const full of files) {
    const rel = relative(root, full).replaceAll("\\", "/")
    const src = readFileSync(full, "utf8")
    const sf = ts.createSourceFile(
      full,
      src,
      ts.ScriptTarget.Latest,
      true,
      full.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    )

    const checkText = (node: ts.Node, text: string) => {
      if (!/judg/i.test(text)) return
      // A name in the code: one word that begins small, e.g. "judge", "judging", "judgeRoundDurs".
      if (/^[a-z]+(?:[A-Z][a-z]+)*$/.test(text)) return
      if (ts.isImportDeclaration(node.parent) && node.parent.moduleSpecifier === node) return
      if (ALLOWED.some(a => a.file === rel && a.match(text))) return
      const pos = sf.getLineAndCharacterOfPosition(node.getStart(sf))
      const preview = text.replace(/\s+/g, " ").trim().slice(0, 120)
      bad.push(`${rel}:${pos.line + 1}: ${JSON.stringify(preview)}`)
    }

    const visit = (node: ts.Node) => {
      if (
        ts.isStringLiteral(node)
        || ts.isNoSubstitutionTemplateLiteral(node)
        || ts.isTemplateHead(node)
        || ts.isTemplateMiddle(node)
        || ts.isTemplateTail(node)
        || ts.isJsxText(node)
      ) {
        checkText(node, node.text)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }

  need(bad.length === 0, `Visible "judg" text found in source:\n${bad.join("\n")}`)
}

// --- (b) All quests in deploy/made-up.ts ---

{
  const ALL_STATES: readonly QuestState[] = [
    "posted", "planning", "asking", "working", "judging", "pushing", "push?", "going", "delivered", "stopped", "stuck", "paused",
  ]
  need(typeof status.stateWord === "function", "src/status.ts must export stateWord")
  for (const st of ALL_STATES) {
    eq(status.stateWord(st), st === "judging" ? "angel" : st, `stateWord(${st})`)
  }

  const tasksByQuest = new Map<string, typeof tasks>()
  for (const t of tasks) {
    const list = tasksByQuest.get(t.quest)
    if (list) list.push(t)
    else tasksByQuest.set(t.quest, [t])
  }

  for (const q of quests) {
    const qTasks = tasksByQuest.get(q.id) ?? []
    const ownerStatus = status.say(q, qTasks, { ask: project.push === "ask", live: !!project.live, title: titleOf, now: NOW })
    const guestStatus = status.say(q, [], { guest: true, ask: project.push === "ask", live: !!project.live, now: NOW })
    for (const [label, text] of [
      [`${q.id} owner.now`, ownerStatus.now],
      [`${q.id} owner.next`, ownerStatus.next],
      [`${q.id} owner.you`, ownerStatus.you],
      [`${q.id} owner.act`, ownerStatus.act?.label ?? ""],
      [`${q.id} owner.line`, status.line(ownerStatus)],
      [`${q.id} guest.now`, guestStatus.now],
      [`${q.id} guest.next`, guestStatus.next],
      [`${q.id} guest.you`, guestStatus.you],
      [`${q.id} guest.act`, guestStatus.act?.label ?? ""],
      [`${q.id} guest.line`, status.line(guestStatus)],
      [`${q.id} badge`, status.badge(q)],
      [`${q.id} guest badge`, status.badge(q, { guest: true })],
      [`${q.id} questLine`, questLine(q)],
    ] as const) {
      need(!/judg/i.test(text), `${label} contains "judg": ${text}`)
    }
    const stepLabels = status.steps(q, qTasks, NOW).map(s => s.label).join(",")
    eq(stepLabels, "Plan,Build,Check,Angel,Live", `${q.id} step labels`)
  }

  const stateObj: State = {
    version: "abcdef1234567890",
    projects: [project],
    quests: quests.map(q => ({ ...q })),
    servers: [{ id: "north", ssh: null, on: true, working: 1 }],
  }
  const formatted = formatState(stateObj)
  need(!/judg/i.test(formatted), `formatState contains "judg":\n${formatted}`)

  const histOut = tell(history(quests, tasks, project.id, NOW))
  need(!/judg/i.test(histOut), `history tell() contains "judg":\n${histOut}`)
}

// --- (c) models.pick, t3.titles.judge, prompts.GOD.length <= 400 ---

{
  const bareProject: Project = {
    id: "p-angel-test",
    name: "Lantern",
    url: "https://example.invalid/lantern.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "alone",
    models: { god: "a/b", leader: "a/b", party: "a/b", judge: "", helper: "a/b" },
  }
  const picked = models.pick(bareProject, "judge")
  need("wait" in picked, "models.pick for empty judge tier must return wait")
  need(picked.wait.includes("Angel") && !/judg/i.test(picked.wait), `models.pick wait must say Angel: ${picked.wait}`)

  const sampleQ: Quest = {
    id: "q-angel-title",
    n: 47,
    project: bareProject.id,
    title: "Rename to Angel",
    goal: "Rename to Angel",
    state: "judging",
    round: 1,
    at: NOW,
  }
  const judgeTitle = t3.titles.judge(sampleQ)
  need(judgeTitle.includes("[ANGEL R1]") && !/judg/i.test(judgeTitle), `titles.judge must contain [ANGEL R1]: ${judgeTitle}`)
  need(prompts.GOD.length <= 400, `prompts.GOD exceeds 400 chars: ${prompts.GOD.length}`)
}

// --- (d) README.md, AGENTS.md and babysit-ichor skill ---

{
  for (const rel of ["README.md", ".claude/skills/babysit-ichor/SKILL.md"]) {
    const text = readFileSync(join(root, rel), "utf8")
    need(!/\bjudg(e|es|ing|ed)\b/i.test(text), `${rel} still contains Judge/judge`)
  }
  const agentsLines = readFileSync(join(root, "AGENTS.md"), "utf8").split("\n")
  const hits = agentsLines
    .map((text, idx) => ({ line: idx + 1, text }))
    .filter(x => /\bjudg(e|es|ing|ed)\b/i.test(x.text))
  eq(hits.length, 1, `AGENTS.md must mention judge only in its one explaining line, saw: ${JSON.stringify(hits)}`)
  need(
    hits[0]!.text.includes("Angel") && !/\bJudg(e|es|ing|ed)\b/.test(hits[0]!.text),
    `AGENTS.md explaining line must name Angel and keep lowercase code names only: ${hits[0]!.text}`,
  )
}

console.log("All Angel naming checks passed.")
