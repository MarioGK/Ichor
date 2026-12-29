/**
 * What one file can reach, read from its text alone: its imports, and every path that it can name.
 * Paths are worked out from `import.meta`, `join`, `resolve`, `new URL`, templates and constants. What cannot be worked out stays
 * a gap (`GAP`), and a gap always widens the answer. The result depends only on path and text, so it can be kept by content.
 */
import { posix } from "node:path"
import ts from "typescript"

/** Raise it with every change of this file: facts from an older version are then never used. */
export const FACTS_VERSION = 16
/** Stands for the repository, so that facts do not depend on where the checkout is. */
export const HERE = "/@repo"
/** A part of a path that only the running program knows. */
export const GAP = "\0"

export type Facts = {
  /** What the runtime loads: specifiers as written. */
  imports: string[]
  /** Paths below HERE that may also be run or loaded, with GAP for unknown parts. */
  paths: string[]
  /** Paths below HERE that are only read as data. */
  reads: string[]
  /** Paths without a known beginning: they may stand below the repository or below this file. */
  loose: string[]
  /** Lists or copies the repository itself, or asks Git about it: every file counts. */
  whole?: string
  /** A dynamic input with no usable path at all. */
  uncertain?: string
  /** Lists a folder, or runs Git in one, that a caller names. */
  listsGiven?: string
  /** Gives the repository folder to other code. */
  givesRoot?: boolean
}

const FOLD_LIMIT = 200
const PATHLIKE = /[\w@.*{}\0-]*(?:\/[\w@.*{},\0[\]()+-]+)+\/?|[\w@.-]+\.(?:[cm]?[jt]sx?|json|jsonc|lock|toml|css|html|md|sh|py|svg|png|wav|txt|env|ya?ml|webmanifest)\b|\b(?:Dockerfile|Containerfile)\b/g
const READS = new Set(["readFileSync", "readFile", "existsSync", "statSync", "lstatSync", "stat", "access", "accessSync", "file", "exists"])
const LISTS = new Set(["readdirSync", "readdir", "opendir", "opendirSync", "cpSync", "cp", "scan", "scanSync", "watch"])
const NEUTRAL = new Set(["chdir", "relative", "startsWith", "replace", "replaceAll", "stringify", "equal", "strictEqual", "log", "error", "cwd", "realpathSync"])
const GIT_ALONE = /^(?:--version|version|init|clone|help)$/
const TOP = ["src", "deploy", "docs", "vendor", "secrets", ".claude"]

const kindOf = (path: string) => /\.tsx$/.test(path) ? ts.ScriptKind.TSX : /\.jsx$/.test(path) ? ts.ScriptKind.JSX : /\.[cm]?js$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS
export const isCode = (path: string) => /\.[cm]?[jt]sx?$/.test(path) && !path.endsWith(".d.ts")
/** Other text that names files which are then loaded or run. Markdown and JSON are only data. */
export const isText = (path: string) => /\.(?:css|html|sh|py|ya?ml|toml|nft|service)$|(?:^|\/)(?:Dockerfile|Containerfile)$/.test(path)

class Bag {
  paths = new Set<string>(); reads = new Set<string>(); loose = new Set<string>()
  /** Every path inside a known text: a plain path, a command line or a program written as text. */
  text(value: string, readOnly = false) {
    if (value.startsWith(HERE) && !/[\s"'`;]/.test(value)) { (readOnly ? this.reads : this.paths).add(posix.normalize(value)); return }
    for (const [whole] of value.matchAll(/\/@repo[^\s"'`;,)<>]*/g)) this.paths.add(posix.normalize(whole))
    for (const [token] of value.replaceAll(/\/@repo[^\s"'`;,)<>]*/g, " ").matchAll(PATHLIKE)) {
      if (token.length < 300 && !/^[\0/.*]*$/.test(token)) this.loose.add(token)
    }
  }
  done(rest: Omit<Facts, "paths" | "reads" | "loose">): Facts {
    return { ...rest, paths: [...this.paths].sort(), reads: [...this.reads].sort(), loose: [...this.loose].sort() }
  }
}

type Bind = { init: ts.Expression } | { each: ts.Expression } | { param: ts.FunctionLikeDeclaration; at: number } | "gap"

export function factsOf(path: string, text: string): Facts {
  const bag = new Bag()
  if (!isCode(path)) {
    if (isText(path)) bag.text(text)
    return bag.done({ imports: [] })
  }
  text = text.replace(/^#!/, "//")
  const own = posix.join(HERE, path), dir = posix.dirname(own), inTools = path.startsWith("deploy/")
  // The runtime's own parser decides what is loaded: imports of types alone are gone there too.
  const imports = new Bun.Transpiler({ loader: /\.[cm]?js$/.test(path) ? "jsx" : path.endsWith("x") ? "tsx" : "ts" }).scanImports(text).map(i => i.path)
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kindOf(path))
  const readers = new Set<string>(), filesystem = new Set<string>()
  const outside = new Set<string>()
  for (const s of file.statements) if (ts.isImportDeclaration(s) && ts.isStringLiteral(s.moduleSpecifier) && !s.moduleSpecifier.text.startsWith(".")) {
    const c = s.importClause, b = c?.namedBindings
    if (/^(?:node:)?fs(?:\/promises)?$/.test(s.moduleSpecifier.text)) {
      if (c?.name) filesystem.add(c.name.text)
      if (b && ts.isNamespaceImport(b)) filesystem.add(b.name.text)
      else if (b) for (const item of b.elements) if (READS.has((item.propertyName ?? item.name).text)) readers.add(item.name.text)
    }
    for (const n of [c, ...(b ? ts.isNamespaceImport(b) ? [b] : b.elements : [])]) if (n?.name) outside.add(n.name.text)
  }
  // Names by the block that they belong to, and what is assigned to a name later anywhere.
  const scopes = new Map<ts.Node, Map<string, Bind[]>>(), later = new Map<string, Bind[]>(), calls = new Map<string, ts.CallExpression[]>(), loosely = new Set<string>(), added = new Map<string, ts.CallExpression[]>(), exported = new Set<string>(), declared = new Map<string, number>()
  const isScope = (n: ts.Node) => ts.isSourceFile(n) || ts.isBlock(n) || ts.isFunctionLike(n) || ts.isForOfStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isCatchClause(n) || ts.isCaseBlock(n) || ts.isModuleBlock(n)
  const bind = (name: string, b: Bind, at: ts.Node) => {
    let scope = at
    while (!isScope(scope)) scope = scope.parent
    const names = scopes.get(scope) ?? new Map<string, Bind[]>(), all = names.get(name)
    scopes.set(scope, names)
    if (all) all.push(b); else names.set(name, [b])
  }
  const bindsOf = (n: ts.Identifier): Bind[] | undefined => {
    for (let at: ts.Node | undefined = n; at; at = at.parent) {
      const found = scopes.get(at)?.get(n.text)
      if (found) return later.has(n.text) ? [...found, ...later.get(n.text)!] : found
    }
    return later.get(n.text)
  }
  const isExported = (n: ts.Node) => ts.canHaveModifiers(n) && !!ts.getModifiers(n)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)

  const gather = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n)) {
      const list = n.parent as ts.VariableDeclarationList | ts.CatchClause, over = list.parent
      if (!ts.isIdentifier(n.name)) names(n.name)
      else if (n.initializer) bind(n.name.text, { init: n.initializer }, n)
      else if (over && ts.isForOfStatement(over)) bind(n.name.text, { each: over.expression }, n)
      else bind(n.name.text, "gap", n)
      if (over && ts.isVariableStatement(over) && isExported(over) && ts.isIdentifier(n.name)) exported.add(n.name.text)
    } else if (ts.isParameter(n)) {
      const fn = n.parent as ts.FunctionLikeDeclaration
      if (ts.isIdentifier(n.name)) bind(n.name.text, n.dotDotDotToken ? "gap" : { param: fn, at: fn.parameters.indexOf(n) }, n)
      else names(n.name)
    } else if (ts.isImportClause(n) || ts.isImportSpecifier(n) || ts.isNamespaceImport(n)) {
      if (n.name) bind(n.name.text, "gap", file)
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment && ts.isIdentifier(n.left)) {
      const all = later.get(n.left.text) ?? []
      later.set(n.left.text, [...all, n.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken ? "gap" : { init: n.right }])
    } else if (ts.isFunctionDeclaration(n) && n.name && isExported(n)) exported.add(n.name.text)
    else if (ts.isExportSpecifier(n)) exported.add((n.propertyName ?? n.name).text)
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression) && ["add", "push", "unshift"].includes(n.expression.name.text)) {
      const to = n.expression.expression.text, all = added.get(to)
      if (all) all.push(n); else added.set(to, [n])
    }
    // Two functions of one name are never told apart by who calls them.
    if ((ts.isVariableDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)) && n.name && ts.isIdentifier(n.name)) declared.set(n.name.text, (declared.get(n.name.text) ?? 0) + 1)
    if (ts.isIdentifier(n)) {
      if (ts.isCallExpression(n.parent) && n.parent.expression === n) { const all = calls.get(n.text); if (all) all.push(n.parent); else calls.set(n.text, [n.parent]) }
      else if (!(ts.isVariableDeclaration(n.parent) && n.parent.name === n) && !(ts.isFunctionDeclaration(n.parent) && n.parent.name === n)
        && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n)) loosely.add(n.text)
    }
    ts.forEachChild(n, gather)
  }
  const names = (n: ts.BindingName) => { if (!ts.isIdentifier(n)) for (const e of n.elements) if (ts.isBindingElement(e)) { if (ts.isIdentifier(e.name)) bind(e.name.text, "gap", e); else names(e.name) } }
  gather(file)

  const memo = new Map<ts.Node, string[]>(), open = new Set<ts.Node>()
  const cross = (parts: string[][], how: (args: string[]) => string): string[] => {
    if (parts.reduce((n, p) => n * p.length, 1) > FOLD_LIMIT) parts = parts.map(p => p.length > 1 ? [GAP] : p)
    let rows: string[][] = [[]]
    for (const part of parts) rows = rows.flatMap(row => part.map(v => [...row, v]))
    return [...new Set(rows.map(how))]
  }
  const nameOf = (e: ts.Expression): string => ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : ""
  const isMeta = (e: ts.Expression) => ts.isMetaProperty(e)
  const known = (values: string[]) => values.some(v => v !== GAP)
  /** All texts that an expression can be. GAP where the program alone knows. */
  function fold(e: ts.Expression): string[] {
    const before = memo.get(e)
    if (before) return before
    if (open.has(e)) return [GAP]
    open.add(e)
    let out: string[]
    try { out = [...new Set(folded(e))] } finally { open.delete(e) }
    if (out.length > FOLD_LIMIT) out = [GAP]
    // A circle leaves a GAP in it, which only widens, so also inner results are kept: without that the work grows without end.
    memo.set(e, out)
    return out
  }
  function each(e: ts.Expression): string[] {
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) return each(e.expression)
    if (ts.isArrayLiteralExpression(e)) return e.elements.flatMap(x => ts.isSpreadElement(x) ? each(x.expression) : fold(x))
    if (ts.isIdentifier(e)) {
      const all = bindsOf(e)
      if (all?.length === 1 && typeof all[0] === "object" && "init" in all[0] && !open.has(all[0].init)) {
        const init = all[0].init
        open.add(init)
        try { return each(init) } finally { open.delete(init) }
      }
    }
    return [GAP]
  }
  function folded(e: ts.Expression): string[] {
    if (ts.isStringLiteralLike(e)) return [e.text]
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e) || ts.isAwaitExpression(e)) return fold(e.expression)
    if (ts.isTemplateExpression(e)) return cross([[e.head.text], ...e.templateSpans.flatMap(s => [fold(s.expression), [s.literal.text]])], a => a.join(""))
    if (ts.isBinaryExpression(e)) {
      if (e.operatorToken.kind === ts.SyntaxKind.PlusToken) return cross([fold(e.left), fold(e.right)], a => a.join(""))
      if (e.operatorToken.kind === ts.SyntaxKind.BarBarToken || e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return [...fold(e.left), ...fold(e.right)]
      return [GAP]
    }
    if (ts.isConditionalExpression(e)) return [...fold(e.whenTrue), ...fold(e.whenFalse)]
    if (ts.isPropertyAccessExpression(e)) {
      if (isMeta(e.expression)) return e.name.text === "dir" || e.name.text === "dirname" ? [dir] : ["path", "filename", "url"].includes(e.name.text) ? [own] : e.name.text === "file" ? [posix.basename(own)] : [GAP]
      return e.name.text === "pathname" || e.name.text === "href" ? fold(e.expression) : [GAP]
    }
    if (ts.isIdentifier(e)) {
      if (e.text === "__dirname") return [dir]
      if (e.text === "__filename") return [own]
      return (bindsOf(e) ?? ["gap" as const]).flatMap(b => {
        if (b === "gap") return [GAP]
        if ("init" in b) return fold(b.init)
        if ("each" in b) return each(b.each)
        return param(b.param, b.at)
      })
    }
    if (ts.isNewExpression(e) && nameOf(e.expression) === "URL" && e.arguments?.length) {
      const [to, from] = e.arguments
      return from ? cross([fold(to!), fold(from)], ([a, b]) => a!.startsWith(HERE) || /^\w+:/.test(a!) ? a! : b!.startsWith(HERE) ? posix.join(b!.endsWith("/") ? b! : posix.dirname(b!), a!) + (a!.endsWith("/") ? "" : "") : a!) : fold(to!)
    }
    if (ts.isCallExpression(e)) {
      const name = nameOf(e.expression), args = e.arguments
      if (args.some(ts.isSpreadElement)) return [GAP]
      if (name === "join" && ts.isPropertyAccessExpression(e.expression) && ts.isArrayLiteralExpression(e.expression.expression)) return [GAP]
      if ((name === "join" || name === "resolve") && args.length && args.length < 9) return cross(args.map(fold), a => {
        const from = name === "resolve" ? a.findLastIndex(x => x.startsWith("/")) : 0
        const path = posix.join(...a.slice(Math.max(0, from)))
        return name === "resolve" && from < 0 && !path.startsWith(GAP) ? posix.join(HERE, path) : path
      })
      if (name === "dirname" && args.length === 1) return fold(args[0]!).map(v => v === GAP ? GAP : posix.dirname(v))
      if (["fileURLToPath", "pathToFileURL", "realpathSync", "String", "normalize", "stringify"].includes(name) && args.length) return fold(args[0]!)
      if (name === "cwd" && ts.isPropertyAccessExpression(e.expression) && nameOf(e.expression.expression) === "process") return [HERE]
      if (name === "toString" && ts.isPropertyAccessExpression(e.expression)) return fold(e.expression.expression)
    }
    return [GAP]
  }
  /** A parameter is what the callers in this file give, when nobody else can call it. */
  function param(fn: ts.FunctionLikeDeclaration, at: number): string[] {
    const own = fn.parameters[at]!.initializer, base = own ? fold(own) : []
    const name = ts.isFunctionDeclaration(fn) ? fn.name?.text : ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name) ? fn.parent.name.text : undefined
    if (!name) {
      // ["a", "b"].map(x => …)
      const call = fn.parent
      if (at === 0 && ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && ["map", "flatMap", "forEach", "filter", "some", "every", "find"].includes(call.expression.name.text)) return [...base, ...each(call.expression.expression)]
      return [...base, GAP]
    }
    if (exported.has(name) || loosely.has(name) || (declared.get(name) ?? 0) > 1) return [...base, GAP]
    return [...base, ...(calls.get(name) ?? []).flatMap(c => c.arguments.some(ts.isSpreadElement) ? [GAP] : c.arguments[at] ? fold(c.arguments[at]!) : [])]
  }

  /** Whether a caller in another file decides what this is. A home folder or a variable of the system is nobody's gift. */
  const given = (e: ts.Node, seen = new Set<ts.Node>()): boolean => {
    if (seen.has(e)) return false
    seen.add(e)
    if (ts.isIdentifier(e) && !isName(e)) {
      if (outside.has(e.text)) return false
      for (const b of bindsOf(e) ?? []) {
        if (b === "gap") return true
        if ("init" in b ? given(b.init, seen) : "each" in b ? given(b.each, seen) : false) return true
        if ("param" in b) {
          const fn = b.param, up = fn.parent, name = ts.isFunctionDeclaration(fn) ? fn.name?.text : ts.isVariableDeclaration(up) && ts.isIdentifier(up.name) ? up.name.text : undefined
          if (!name) { if (!(ts.isCallExpression(up) && ts.isPropertyAccessExpression(up.expression) && !given(up.expression.expression, seen))) return true }
          else if (exported.has(name) || loosely.has(name)) return true
          else for (const c of calls.get(name) ?? []) { const a = c.arguments[b.at] ?? c.arguments.find(ts.isSpreadElement); if (a && given(a, seen)) return true }
        }
      }
      return false
    }
    let found = false
    ts.forEachChild(e, c => { found ||= given(c, seen) })
    return found
  }

  /** The expressions that a place in a loop or a constant can be, each on its own. */
  const leaves = (e: ts.Expression, seen = new Set<ts.Node>()): ts.Expression[] => {
    if (seen.has(e)) return []
    seen.add(e)
    if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) return leaves(e.expression, seen)
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(e.operatorToken.kind)) return [...(e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? [] : leaves(e.left, seen)), ...leaves(e.right, seen)]
    if (!ts.isIdentifier(e)) return [e]
    const all = bindsOf(e)
    if (!all?.length) return [e]
    return all.flatMap(b => b === "gap" ? [e] : "param" in b ? handed(b.param, b.at, seen) ?? [e] : "init" in b ? leaves(b.init, seen) : members(b.each, seen))
  }
  /** What the callers in this file hand to a function that nobody else can call. Its own call for a folder below adds no new place. */
  const handed = (fn: ts.FunctionLikeDeclaration, at: number, seen: Set<ts.Node>): ts.Expression[] | undefined => {
    const name = ts.isFunctionDeclaration(fn) ? fn.name?.text : ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name) ? fn.parent.name.text : undefined
    if (!name || exported.has(name) || loosely.has(name) || (declared.get(name) ?? 0) > 1 || fn.parameters[at]!.initializer) return
    const own = fn.parameters[at]!.name.getText(), out: ts.Expression[] = []
    for (const c of calls.get(name) ?? []) {
      let a = c.arguments[at]
      if (a && ts.isIdentifier(a)) { const only = bindsOf(a); if (only?.length === 1 && only[0] !== "gap" && "init" in only[0]!) a = only[0].init }
      if (!a || c.arguments.some(ts.isSpreadElement)) return
      const inside = c.pos >= fn.pos && c.end <= fn.end
      if (inside && ts.isCallExpression(a) && nameOf(a.expression) === "join" && a.arguments[0]?.getText() === own && !a.arguments.slice(1).some(x => fold(x).some(v => v.includes("..")))) continue
      if (inside && ts.isTemplateExpression(a) && !a.head.text && a.templateSpans[0]!.expression.getText() === own && a.templateSpans[0]!.literal.text.startsWith("/") && !a.getText().includes("..")) continue
      out.push(...leaves(a, seen))
    }
    return out
  }
  /** What a list or a set holds. The list itself when that cannot be told. */
  const members = (e: ts.Expression, seen: Set<ts.Node>): ts.Expression[] => {
    if (ts.isArrayLiteralExpression(e)) return e.elements.flatMap(x => ts.isSpreadElement(x) ? members(x.expression, seen) : leaves(x, seen))
    if (ts.isNewExpression(e) && nameOf(e.expression) === "Set") return e.arguments?.[0] ? members(e.arguments[0], seen) : []
    if (ts.isCallExpression(e)) {
      const fn = nameOf(e.expression) === "map" ? e.arguments[0] : ts.isPropertyAccessExpression(e.expression) && nameOf(e.expression.expression) === "Array" && e.expression.name.text === "from" ? e.arguments[1] : undefined
      if (fn && ts.isArrowFunction(fn) && ts.isExpression(fn.body)) return leaves(fn.body, seen)
    }
    if (ts.isIdentifier(e) && !seen.has(e)) {
      const all = bindsOf(e), only = all?.length === 1 ? all[0] : undefined
      if (only && only !== "gap" && "init" in only) {
        seen.add(e)
        // Another function that is handed the list could add to it; adding by name is seen here.
        const more = [...added.get(e.text) ?? []]
        return [...members(only.init, seen), ...more.flatMap(c => c.arguments.flatMap(a => ts.isSpreadElement(a) ? [a.expression] : leaves(a, seen)))]
      }
    }
    return [e]
  }
  const system = (e: ts.Expression) => ts.isPropertyAccessExpression(e) && /^[A-Z][A-Z0-9_]+$/.test(e.name.text)
    || ts.isCallExpression(e) && nameOf(e.expression) === "trim" && ts.isPropertyAccessExpression(e.expression) && ts.isPropertyAccessExpression(e.expression.expression) && /^[A-Z][A-Z0-9_]+$/.test(e.expression.expression.name.text)
  /** Whether a caller can make this place the repository. With a known end it cannot: that end is noted as a path instead. */
  const openPlace = (e: ts.Expression) => leaves(e).some(x => fold(x).some(v => {
    if (!v.startsWith(GAP)) return false
    const end = v.replace(/^[\0/]+/, "")
    if (end && !end.startsWith("..") && v[1] === "/") { bag.loose.add(v); return false }
    return !system(x) && given(x)
  }))

  let whole: string | undefined, uncertain: string | undefined, listsGiven: string | undefined, givesRoot = false
  const line = (n: ts.Node) => file.getLineAndCharacterOfPosition(n.getStart()).line + 1
  const isRoot = (v: string) => v.startsWith(HERE) && posix.join(v, "/") === `${HERE}/`

  /** Git in the repository itself reads its history and all its files. */
  const git = (n: ts.Node, words: string[]) => {
    let call: ts.Node = n
    while (call.parent && !ts.isStatement(call.parent) && !ts.isVariableDeclaration(call.parent) && !ts.isArrowFunction(call.parent)) {
      call = call.parent
      if (ts.isCallExpression(call) && !(ts.isPropertyAccessExpression(call.parent))) break
    }
    if (words.some(w => GIT_ALONE.test(w)) && !words.some(w => w === "-C" || w === "--git-dir")) return
    const places: string[] = [], from: ts.Expression[] = []
    const put = (x: ts.Expression) => { places.push(...fold(x)); from.push(x) }
    const look = (x: ts.Node): void => {
      if (ts.isPropertyAssignment(x) && x.name.getText() === "cwd") put(x.initializer)
      else if (ts.isShorthandPropertyAssignment(x) && x.name.text === "cwd") put(x.name)
      else if (ts.isCallExpression(x) && nameOf(x.expression) === "cwd" && x.arguments[0]) put(x.arguments[0])
      else if (ts.isArrayLiteralExpression(x)) { const at = x.elements.findIndex(y => ts.isStringLiteralLike(y) && /^(-C|--git-dir)$/.test(y.text)); if (at >= 0 && x.elements[at + 1]) put(x.elements[at + 1] as ts.Expression) }
      else if (ts.isObjectLiteralExpression(x) && x.properties.some(ts.isSpreadAssignment)) put(x)
      ts.forEachChild(x, look)
    }
    look(call)
    if (places.some(isRoot) || (!places.length && inTools && ts.isCallExpression(call) && /^(spawn|spawnSync|exec|execSync|execFile|execFileSync)$/.test(nameOf(call.expression)))) whole ??= `Git in the repository, ${path}:${line(n)}`
    else if (!from.length || from.some(x => ts.isObjectLiteralExpression(x) ? given(x) : openPlace(x))) listsGiven ??= `${path}:${line(n)}`
  }

  const visit = (n: ts.Node, used: boolean): void => {
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isTypeNode(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n)) return
    if (ts.isTaggedTemplateExpression(n)) {
      const said = ts.isNoSubstitutionTemplateLiteral(n.template) ? n.template.text : n.template.head.text
      if (/(?:^|[\s;&|(])git\s/.test(said)) git(n, said.split(/\s+/).slice(1, 2))
    }
    if (ts.isCallExpression(n)) {
      const name = nameOf(n.expression)
      const loads = n.expression.kind === ts.SyntaxKind.ImportKeyword || name === "require"
      const arg = n.arguments[0], object = ts.isPropertyAccessExpression(n.expression) ? n.expression.expression : undefined
      // Browser callbacks such as entry.file() and io.access() do not read the filesystem.
      const reads = object ? (name === "file" && nameOf(object) === "Bun") ||
        (READS.has(name) && filesystem.has(nameOf(object))) : readers.has(name)
      if (arg && (loads || reads)) {
        const values = fold(arg)
        if (!values.length || values.some(v => v === GAP || (loads && v.startsWith(GAP)))) {
          const why = `unresolved ${loads ? "import" : "read"} in ${path}:${line(n)}`
          // A test can supply an arbitrary external input. A helper can read any file in the checkout.
          if (path.startsWith("deploy/tests/")) uncertain ??= why
          else whole ??= why
        }
        if (reads) for (const v of values)
          if (v && !v.startsWith(GAP) && !posix.isAbsolute(v) && !v.startsWith("../")) bag.reads.add(posix.join(HERE, v))
      }
      if (LISTS.has(name) && n.arguments[0]) {
        const places = fold(n.arguments[0]), glob = /^scan/.test(name) && ts.isPropertyAccessExpression(n.expression) ? n.expression.expression : undefined
        const pattern = glob && ts.isNewExpression(glob) && glob.arguments?.[0] ? fold(glob.arguments[0]) : undefined
        for (const p of places) {
          const at = p === "." || p === "./" ? HERE : p
          if (pattern?.every(x => !x.startsWith(GAP)) && at.startsWith(HERE)) for (const x of pattern) bag.reads.add(posix.join(at, x))
          else if (isRoot(at) || at.startsWith(`${HERE}/${GAP}`)) whole ??= `lists the repository, ${path}:${line(n)}`
          else if (at.startsWith(GAP) && !listsGiven && openPlace(n.arguments[0])) listsGiven = `${path}:${line(n)}`
        }
      }
    }
    if (ts.isStringLiteralLike(n) && n.text === "git") {
      const beside = ts.isArrayLiteralExpression(n.parent) && n.parent.elements[0] === n ? n.parent.elements : ts.isCallExpression(n.parent) && n.parent.arguments[0] === n ? n.parent.arguments : undefined
      if (beside) {
        const next = beside[1], words = (next && ts.isArrayLiteralExpression(next) ? [...next.elements] : beside.slice(1)).slice(0, 2).filter(ts.isStringLiteralLike).map(x => x.text)
        git(n, words)
      }
    }
    let here = used
    if (ts.isExpression(n) && !(ts.isIdentifier(n) && isName(n))) {
      const values = fold(n)
      if (known(values)) {
        if (!used) record(n, values)
        here = true
      } else here = false
    } else if (!ts.isTemplateSpan(n)) here = false
    ts.forEachChild(n, c => visit(c, here))
  }
  const isName = (n: ts.Identifier) => {
    const p = n.parent
    return (ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isPropertyAssignment(p) && p.name === n) || (ts.isVariableDeclaration(p) && p.name === n)
      || (ts.isParameter(p) && p.name === n) || ts.isBindingElement(p) || (ts.isFunctionDeclaration(p) && p.name === n) || ts.isJsxAttribute(p) || (ts.isMethodDeclaration(p) && p.name === n)
  }
  const record = (n: ts.Expression, values: string[]) => {
    let p: ts.Node = n.parent
    while (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p)) p = p.parent
    // A constant counts where it is used. One that others import counts here.
    if (ts.isVariableDeclaration(p) && p.initializer === n && ts.isIdentifier(p.name) && !exported.has(p.name.text) && !ts.isStringLiteralLike(n)) return
    const call = ts.isCallExpression(p) && p.arguments.includes(n) ? nameOf(p.expression) : ""
    const loads = ts.isCallExpression(p) && (p.expression.kind === ts.SyntaxKind.ImportKeyword || call === "require")
    for (const v of values) {
      if (v === GAP) continue
      if (loads && /^\.{1,2}\//.test(v)) { bag.paths.add(posix.join(dir, v.replace(/[?#].*$/, ""))); continue }
      if (isRoot(v)) {
        const quiet = (ts.isPropertyAssignment(p) && p.name.getText() === "cwd") || (ts.isShorthandPropertyAssignment(p) && p.name.text === "cwd") || ts.isBinaryExpression(p) || ts.isTemplateSpan(p) || NEUTRAL.has(call) || LISTS.has(call)
        if (!quiet) givesRoot = true
        continue
      }
      if (inTools && (TOP.includes(v) || (/(?:^|[\s;&|(])(?:find|ls|grep|rg|cp|tar|rsync|cat)\s/.test(v)))) {
        for (const top of TOP) if (new RegExp(`(?:^|[\\s"'])${top.replace(".", "\\.")}/?(?:$|[\\s"'])`).test(v)) bag.paths.add(`${HERE}/${top}`)
      }
      bag.text(v, READS.has(call))
    }
  }
  visit(file, false)
  return bag.done({ imports, uncertain, ...(whole ? { whole } : {}), ...(listsGiven ? { listsGiven } : {}), ...(givesRoot ? { givesRoot } : {}) })
}

if (!Bun.isMainThread) {
  self.onmessage = async ({ data }: MessageEvent<{ root: string; paths: string[] }>) => {
    for (const path of data.paths) {
      let facts: Facts | undefined
      // A file that vanished or cannot be read as code is tried again, and explained, by the one who asked.
      try { facts = factsOf(path, await Bun.file(`${data.root}/${path}`).text()) } catch {}
      postMessage({ path, facts })
    }
    postMessage({ done: true })
  }
}
