/** Each scenario of the engine becomes a file of its own: deploy/trial.ts → deploy/trials/. Run: bun deploy/moves/run.ts trials */
import type * as TS from "typescript"
import type { Move } from "./move.ts"

const KIT = "deploy/trial-kit.ts", ROOT = "deploy/trial-root.ts", RUN = "deploy/trial-run.ts"
const isScenario = (ts: typeof TS, s: TS.Node): string | undefined => {
  const call = ts.isExpressionStatement(s) && ts.isAwaitExpression(s.expression) && ts.isCallExpression(s.expression.expression) ? s.expression.expression : undefined
  const name = call?.expression.getText() === "scenario" ? call.arguments[0] : undefined
  return name && ts.isStringLiteralLike(name) ? name.text : undefined
}
/** The first words of its name. */
const fileOf = (name: string) => `deploy/trials/${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64).replace(/-[^-]*$/, m => name.length > 64 ? "" : m)}.ts`

export const move: Move = {
  from: "deploy/trial.ts",
  stay: [],
  to: { [ROOT]: { what: "What the starter of the trials and each trial both need. Loading it does nothing.", names: ["need", "root", "trialsIn", "trialsWith"] },
    "deploy/trial-t3.ts": { what: "A make-believe T3 Code: a program that answers as the real one, and asks the trial what its agents say.", names: "Turn Reply Agent Step json seq RoleMap byRole FAKE_T3 RecordedTurn".split(" ") } },
  alone: true,
  place(ts, name, node) {
    const scenario = isScenario(ts, node)
    if (scenario) return { file: fileOf(scenario), what: "A trial of the engine. What it uses is in deploy/trial-kit.ts." }
    // What stood between the scenarios comes after `deployDir` now: helpers that several of them share.
    const all = node.getSourceFile().statements, kit = all.findIndex(s => ts.isVariableStatement(s) && s.declarationList.declarations[0]?.name.getText() === "deployDir")
    if (name && all.indexOf(node) > kit) return { file: "deploy/trial-help.ts", what: "Helpers that several scenarios share." }
    if (name) return { file: KIT, what: "A whole Ichor in one temporary folder, with a make-believe T3 Code and no model: what the scenarios in deploy/trials/ use." }
    // The first `if` starts each scenario as a process of its own; the last lines run the one that this process is for.
    if (ts.isIfStatement(node) && node.expression.getText() === "!root") return
    if (ts.isTryStatement(node) || node.getText().startsWith("process.exit(")) return { file: RUN, what: "Runs the scenarios in deploy/trials/ that this process is for." }
    return { file: KIT, what: "" }
  },
  unfold(ts, code) {
    const file = ts.createSourceFile("trial.ts", code, ts.ScriptTarget.ESNext, true), block = file.statements.filter(ts.isTryStatement).at(-1)?.tryBlock
    if (!block) return code
    const inside = block.statements.filter(s => isScenario(ts, s) !== undefined || ts.isVariableStatement(s) || ts.isFunctionDeclaration(s))
    const lets = new Set(file.statements.flatMap(s => ts.isVariableStatement(s) && s.declarationList.flags & ts.NodeFlags.Let ? s.declarationList.declarations.map(d => d.name.getText()) : []))
    const set = new Set<string>()
    const lifted = inside.map(s => {
      const start = s.getFullStart(), edits: [number, number, string][] = [], fixed: [number, number][] = []
      const look = (n: TS.Node) => {
        // Only the file with the `let` can change it, so a scenario sets it through `world`.
        const changes = (p: TS.Node) => ts.isBinaryExpression(p) ? p.left === n && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment
          : ts.isPostfixUnaryExpression(p) || ts.isPrefixUnaryExpression(p) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)
        if (ts.isIdentifier(n) && lets.has(n.text) && changes(n.parent)) { edits.push([n.getStart(), n.getStart(), "world."]); set.add(n.text) }
        if (ts.isPropertyAccessExpression(n) && n.getText() === "import.meta.dir") edits.push([n.getStart(), n.end, "deployDir"])
        if (ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n)) fixed.push([n.getStart(), n.end])
        ts.forEachChild(n, look)
      }
      look(s)
      // One step to the left, but not inside of a text that goes over several lines.
      for (const m of code.slice(start, s.end).matchAll(/\n {2}/g)) { const at = start + m.index + 1; if (!fixed.some(([a, b]) => at > a && at < b)) edits.push([at, at + 2, ""]) }
      let out = "", last = start
      for (const [a, b, x] of edits.sort((x, y) => x[0] - y[0])) { out += code.slice(last, a) + x; last = b }
      return out + code.slice(last, s.end)
    })
    let rest = code.slice(block.getStart(), block.end)
    for (const s of [...inside].reverse()) rest = rest.slice(0, s.getFullStart() - block.getStart()) + rest.slice(s.end - block.getStart())
    const world = `\n/** What a scenario may change here. */\nexport const world = {\n${[...lets].filter(n => set.has(n)).map(n => `  get ${n}() { return ${n} },\n  set ${n}(to) { ${n} = to },\n`).join("")}}\n/** The folder of this file, for scenarios that start a program of their own. */\nexport const deployDir = import.meta.dir\n`
    const from = (block.parent as TS.TryStatement).getFullStart()
    return `${code.slice(0, from)}\n${world}${lifted.join("")}\n${code.slice(from, block.getStart())}${rest}${code.slice(block.end)}`
  },
  finish: (path, text) => path === "deploy/trial.ts" ? `${text}\nawait import("./trial-run.ts")\n` : text,
}
