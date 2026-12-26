/**
 * Moves whole top-level pieces of one file into files of their own and changes nothing else: every line keeps its text, only `export` and
 * the imports are written new. The same input always gives the same output, so main, an open quest and what both came from can all be
 * brought into the new shape, and Git joins them line by line as before (join.ts). See docs/design.md.
 */
import { existsSync, mkdirSync } from "node:fs"
import { dirname, join, posix } from "node:path"
import type * as TS from "typescript"

export type Move = {
  /** The file that is split. It stays as the door: what others import from it, they still get there. */
  from: string
  /** The names of the pieces that stay in it. */
  stay: string[]
  /**
   * New file → the names of the pieces that go there, and one sentence for the head of the file. A piece that nobody names, because
   * a quest has only just written it, goes where the piece above it goes: so what two quests add does not pile up in one place.
   */
  to: Record<string, Target & { names: string[] }>
  /** Unfolds what lies inside of something else, so that each part is a piece of its own. The text stays the same otherwise. */
  unfold?: (ts: typeof TS, code: string) => string
  /** A place by a rule instead of a name, also for a statement that has no name: then `name` is empty. */
  place?: (ts: typeof TS, name: string, node: TS.Statement) => (Target & { file: string }) | undefined
  /** The last touch on a new text. */
  finish?: (path: string, text: string) => string
  /** Small new files that call the pieces together again. */
  extra?: Record<string, string>
  /** Nothing may import the file that was split: it still waits for the others while they load. */
  alone?: boolean
}
type Target = { what: string }
/** Gives the text of a file of one version, or nothing when it is not there. */
export type Read = (path: string) => string | undefined
export const doneFile = (name: string) => `deploy/moves/${name}.done`

/** The TypeScript of this work tree. Git copies on servers have no packages, so there it is fetched once beside the work. */
export async function typescript(): Promise<typeof TS> {
  const own = join(process.env.HOME ?? "/tmp", "ichor", "bin", "typescript")
  for (const at of [join(import.meta.dir, "../.."), own]) {
    const lib = join(at, "node_modules/typescript/lib/typescript.js")
    if (existsSync(lib)) return (await import(lib)).default
  }
  mkdirSync(own, { recursive: true })
  await Bun.write(join(own, "package.json"), '{"private":true}\n')
  const got = Bun.spawnSync([process.execPath, "add", "--exact", "typescript@5.9.3"], { cwd: own, stdout: "ignore", stderr: "pipe" })
  if (got.exitCode) throw new Error(`TypeScript could not be fetched: ${got.stderr.toString().slice(0, 300)}`)
  return (await import(join(own, "node_modules/typescript/lib/typescript.js"))).default
}

type Piece = { names: string[]; node: TS.Statement; start: number; end: number; lets: boolean }
type Bound = { name: string; from: string; kind: "named" | "star" | "default"; original: string; typeOnly: boolean; at: number }

function taken(ts: typeof TS, path: string, code: string) {
  const options: TS.CompilerOptions = { noLib: true, noResolve: true, allowJs: false, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.Preserve }
  const file = ts.createSourceFile(path, code, ts.ScriptTarget.ESNext, true)
  const host: TS.CompilerHost = { getSourceFile: n => n === path ? file : undefined, getDefaultLibFileName: () => "lib.d.ts", writeFile() {}, getCurrentDirectory: () => "/", getCanonicalFileName: n => n, useCaseSensitiveFileNames: () => true, getNewLine: () => "\n", fileExists: n => n === path, readFile: () => undefined }
  const program = ts.createProgram([path], options, host)
  const wrong = program.getSyntacticDiagnostics(file)
  if (wrong.length) throw new Error(`${path} cannot be read: ${ts.flattenDiagnosticMessageText(wrong[0]!.messageText, " ")}`)
  return { file, checker: program.getTypeChecker() }
}

/** The pieces of a file, what each of them uses, and what it needs already while it is loaded. */
export function outline(ts: typeof TS, path: string, code: string) {
  const { file, checker } = taken(ts, path, code)
  const pieces: Piece[] = [], imports: TS.ImportDeclaration[] = [], bound = new Map<TS.Symbol, Bound>(), own = new Map<TS.Symbol, string>()
  const nameOf = (n: TS.Node) => checker.getSymbolAtLocation(n)
  for (const node of file.statements) {
    if (ts.isImportDeclaration(node)) {
      imports.push(node)
      const from = (node.moduleSpecifier as TS.StringLiteral).text, c = node.importClause
      if (!c) continue
      const bind = (id: TS.Identifier, kind: Bound["kind"], original: string, typeOnly: boolean) => bound.set(nameOf(id)!, { name: id.text, from, kind, original, typeOnly, at: id.pos })
      if (c.name) bind(c.name, "default", "default", c.isTypeOnly)
      if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) bind(c.namedBindings.name, "star", "*", c.isTypeOnly)
      else if (c.namedBindings) for (const e of (c.namedBindings as TS.NamedImports).elements) bind(e.name, "named", (e.propertyName ?? e.name).text, c.isTypeOnly || e.isTypeOnly)
      continue
    }
    const names: string[] = []
    const add = (id: TS.Node | undefined) => {
      if (!id) return
      if (ts.isIdentifier(id)) { names.push(id.text); const s = nameOf(id); if (s) own.set(s, id.text) }
      else if (ts.isObjectBindingPattern(id) || ts.isArrayBindingPattern(id)) for (const e of id.elements) if (ts.isBindingElement(e)) add(e.name)
    }
    if (ts.isVariableStatement(node)) for (const d of node.declarationList.declarations) add(d.name)
    else if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isEnumDeclaration(node)) add(node.name)
    pieces.push({ names, node, start: node.getFullStart(), end: node.end, lets: ts.isVariableStatement(node) && !(node.declarationList.flags & ts.NodeFlags.Const) })
  }
  const uses = pieces.map(p => {
    const mine = new Set<string>(), at = new Set<string>(), theirs = new Set<Bound>(), sets = new Set<string>()
    const look = (n: TS.Node, later: boolean) => {
      if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
        const s = ts.isShorthandPropertyAssignment(n.parent) ? checker.getShorthandAssignmentValueSymbol(n.parent)
          : ts.isExportSpecifier(n.parent) ? checker.getExportSpecifierLocalTargetSymbol(n.parent) : checker.getSymbolAtLocation(n)
        const b = s && bound.get(s), o = s && own.get(s)
        if (b) theirs.add(b)
        if (o && (ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment || ts.isPostfixUnaryExpression(n.parent) || ts.isPrefixUnaryExpression(n.parent) && (n.parent.operator === ts.SyntaxKind.PlusPlusToken || n.parent.operator === ts.SyntaxKind.MinusMinusToken))) sets.add(o)
        if (o && !p.names.includes(o)) { mine.add(o); if (!later && !ts.isTypeNode(n.parent)) at.add(o) }
      }
      const inside = later || ts.isFunctionLike(n) || ts.isTypeNode(n)
      ts.forEachChild(n, c => look(c, inside))
    }
    look(p.node, false)
    return { mine, theirs, at, sets }
  })
  return { file, pieces, imports, uses }
}

const slash = (p: string) => p.startsWith(".") ? p : `./${p}`
/** An import path as seen from another folder. */
const moved = (spec: string, from: string, to: string) => spec.startsWith(".") ? slash(posix.relative(posix.dirname(to), posix.join(posix.dirname(from), spec))) : spec

/** One import for each module, in the order of the old file, names in their old order. */
function importsFor(needs: Bound[], from: string, to: string): string[] {
  const by = new Map<string, Bound[]>()
  for (const b of [...new Set(needs)].sort((a, b) => a.at - b.at)) {
    const key = `${b.from}\0${b.kind === "star" ? "*" : b.typeOnly && needs.filter(n => n.from === b.from && n.kind !== "star").every(n => n.typeOnly) ? "type" : ""}`
    by.set(key, [...(by.get(key) ?? []), b])
  }
  return [...by].map(([key, list]) => {
    const [spec, kind] = key.split("\0") as [string, string], path = JSON.stringify(moved(spec, from, to))
    if (kind === "*") return `import ${list[0]!.typeOnly ? "type " : ""}* as ${list[0]!.name} from ${path}`
    const first = list.find(b => b.kind === "default")?.name
    const named = list.filter(b => b.kind === "named").map(b => `${b.typeOnly && kind !== "type" ? "type " : ""}${b.original === b.name ? b.name : `${b.original} as ${b.name}`}`)
    return `import ${kind === "type" ? "type " : ""}${[first, named.length ? `{ ${named.join(", ")} }` : ""].filter(Boolean).join(", ")} from ${path}`
  })
}

/** The files that change: path → new text. Nothing when the file is not there. Throws when the move would not work:
 * for main itself. An open branch (`strict` false) is joined all the same, and the start test and the types say what is wrong with it. */
export function apply(ts: typeof TS, move: Move, read: Read, strict = true): Map<string, string> {
  const out = new Map<string, string>(), was = read(move.from)
  if (was === undefined) return out
  const code = move.unfold?.(ts, was) ?? was, targets: Record<string, Target> = { ...move.to }
  const { pieces, imports, uses, file } = outline(ts, move.from, code)
  const place = new Map<string, string>()
  for (const [to, { names }] of Object.entries(move.to)) for (const n of names) {
    if (place.has(n)) throw new Error(`${n} is named for two files.`)
    place.set(n, to)
  }
  for (const n of move.stay) place.set(n, move.from)
  let above = move.from
  const home = pieces.map(p => {
    const named = p.names.map(n => place.get(n)).find(Boolean)
    const ruled = named ? undefined : move.place?.(ts, p.names[0] ?? "", p.node)
    if (ruled) targets[ruled.file] ??= { what: ruled.what }
    return named || ruled ? above = named ?? ruled!.file : p.names.length ? above : move.from
  })
  // Only the file that holds a `let` can change it, so it goes to the one that does.
  pieces.forEach((p, i) => {
    if (!p.lets) return
    const by = [...new Set(pieces.flatMap((_, j) => p.names.some(n => uses[j]!.sets.has(n)) ? [home[j]!] : []))]
    if (by.length > 1 && strict) throw new Error(`${p.names.join(", ")} is changed in ${by.join(" and ")}, and only one file can do that.`)
    if (by[0]) home[i] = by[0]
  })
  const where = new Map<string, string>(), order = new Map<string, number>(), types = new Set<string>()
  pieces.forEach((p, i) => p.names.forEach(n => {
    where.set(n, home[i]!); order.set(n, p.start)
    if (ts.isTypeAliasDeclaration(p.node) || ts.isInterfaceDeclaration(p.node)) types.add(n)
  }))
  // What a file needs while it loads must not come round in a circle: then it would not be there yet.
  const early = new Map<string, Set<string>>()
  pieces.forEach((p, i) => { for (const n of uses[i]!.at) if (where.get(n) !== home[i] && !types.has(n)) early.set(home[i]!, (early.get(home[i]!) ?? new Set()).add(where.get(n)!)) })
  const linked = new Map<string, Set<string>>()
  pieces.forEach((p, i) => { for (const n of uses[i]!.mine) if (where.get(n) !== home[i] && !types.has(n)) linked.set(home[i]!, (linked.get(home[i]!) ?? new Set()).add(where.get(n)!)) })
  const reaches = (a: string, b: string, seen = new Set<string>()): boolean => a === b || !seen.has(a) && (seen.add(a), [...(linked.get(a) ?? [])].some(x => reaches(x, b, seen)))
  if (strict) for (const [a, set] of early) for (const b of set) if (reaches(b, a)) throw new Error(`${a} needs ${b} while it loads, and ${b} needs ${a}.`)

  if (move.alone && strict) pieces.forEach((p, i) => { for (const n of uses[i]!.mine) if (home[i] !== move.from && where.get(n) === move.from && !types.has(n)) throw new Error(`${p.names[0] ?? home[i]} needs ${n}, which stays in ${move.from}, and nothing may import that.`) })

  const exported = (p: Piece) => ts.canHaveModifiers(p.node) && ts.getModifiers(p.node)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)
  const usedOutside = new Set(pieces.flatMap((_, i) => [...uses[i]!.mine].filter(n => where.get(n) !== home[i])))
  const text = (i: number, to: string) => {
    const p = pieces[i]!, edits: [number, number, string][] = []
    const at = p.node.getStart(file)
    if (p.names.length && !exported(p) && (to !== move.from || p.names.some(n => usedOutside.has(n)))) edits.push([at, at, "export "])
    if (posix.dirname(to) !== posix.dirname(move.from)) {
      const look = (n: TS.Node) => {
        if (ts.isMetaProperty(n)) throw new Error(`${p.names[0]} asks where its file is (import.meta) and cannot move.`)
        const lit = ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword ? n.arguments[0] : ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) ? n.argument.literal : undefined
        if (lit && ts.isStringLiteral(lit)) edits.push([lit.getStart(file), lit.end, JSON.stringify(moved(lit.text, move.from, to))])
        ts.forEachChild(n, look)
      }
      look(p.node)
    }
    let s = "", last = p.start
    for (const [a, b, x] of edits.sort((x, y) => x[0] - y[0])) { s += code.slice(last, a) + x; last = b }
    return s + code.slice(last, p.end)
  }
  for (const to of [move.from, ...Object.keys(targets)]) {
    const mine = pieces.map((_, i) => i).filter(i => home[i] === to)
    if (!mine.length && to !== move.from) continue
    const names = [...new Set(mine.flatMap(i => [...uses[i]!.mine].filter(n => where.get(n) !== to)))].sort((a, b) => order.get(a)! - order.get(b)!)
    const sibling = names.map((n): Bound => ({ name: n, original: n, kind: "named", typeOnly: types.has(n), at: 1e9 + order.get(n)!, from: slash(posix.relative(posix.dirname(move.from), where.get(n)!)) }))
    const bare = to === move.from ? imports.filter(i => !i.importClause).map(i => i.getText(file)) : []
    const head = to === move.from ? (imports[0] ? code.slice(0, imports[0].getStart(file)) : "") : `/** ${targets[to]!.what} */\n`
    const lines = [...bare, ...importsFor([...mine.flatMap(i => [...uses[i]!.theirs]), ...sibling], move.from, to)]
    let body = mine.map(i => text(i, to)).join("").replace(/^\n+/, "")
    if (to === move.from) {
      const door = Object.keys(targets).map(file => {
        const gone = pieces.flatMap((p, i) => home[i] === file && exported(p) ? p.names : [])
        const mark = (n: string) => types.has(n) ? `type ${n}` : n
        // One that waits while the others load gives their types on, for that nothing is loaded.
        return gone.length ? `export ${move.alone ? "type " : ""}{ ${(move.alone ? gone : gone.map(mark)).join(", ")} } from ${JSON.stringify(slash(posix.relative(posix.dirname(move.from), file)))}` : ""
      }).filter(Boolean)
      if (door.length) body = `${door.join("\n")}\n\n${body}`
    }
    const text_ = `${head}${lines.join("\n")}\n\n${body.trimEnd()}\n`
    out.set(to, move.finish?.(to, text_) ?? text_)
  }
  for (const [path, text] of Object.entries(move.extra ?? {})) out.set(path, text)
  return out
}
