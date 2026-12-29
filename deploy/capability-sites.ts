import ts from "typescript"
import { inputs } from "./capability-controls.ts"

const cosmetic = new Set(["title", "label", "aria-label"])
const event = /^(on[A-Z]|save$|apply$|select$|press$|confirm$|update$|commit$|execute$|trigger$|write$|checked$|on$|data-setting$|tabIndex$|onchange$|send$|submit$|act$|choose$|toggle$|run$|pick$|href$|action$|tell$|set[A-Z])/
const commands = /^(actions|commands|moves|handlers|menu|shortcuts)$/i
const target = /^(s|id|name|type|value|target|to|route|path|url|src|form|formAction|method|download|command|payload|what|setting|disabled|readOnly|data-.*)$/

/** Manifest keys are relative to src/. Keep every sorted occurrence of scope/anchor.
 * JSX is tag.sorted,event,names:sorted attributes separated by spaces, including spreads.
 * option:element and command:property retain expressions except display fields on descriptors.
 * order:literal, dynamic:expression and payload:operation.field retain their review anchors.
 * call:expression binds dispatch to its receiver, branches and payload, including wrappers.
 * Effects use method:arguments[ @ receiver] and write:assignment. No source positions or clipping.
 */
export function sites(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const found: string[] = []
  const wire = new Set<string>()
  const web = file.startsWith("web/") || file.endsWith(".tsx")
  // Walk syntax tokens so trivia disappears without collapsing spaces inside literals.
  function compact(n: ts.Node): string {
    if (ts.isStringLiteral(n)) return JSON.stringify(n.text)
    if (ts.isJsxText(n)) return ""
    if (ts.isObjectLiteralExpression(n)) return object(n.properties)
    if (ts.isPropertyAccessExpression(n))
      return compact(n.expression) + (n.questionDotToken ? "?." : ".") + compact(n.name)
    if (ts.isElementAccessExpression(n))
      return compact(n.expression) + (n.questionDotToken ? "?." : "") + "[" + compact(n.argumentExpression) + "]"
    if (ts.isBlock(n)) return "{ " + n.statements.map(compact).join("; ") + " }"
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n))
      return "<" + compact(n.tagName) + " " + attributes(n).join(" ") + (ts.isJsxSelfClosingElement(n) ? "/>" : ">")
    const children = n.getChildren(tree)
    if (!children.length) return n.getText(tree)
    let result = ""
    for (const child of children) {
      const part = compact(child)
      if (!part || (part === ";" && ts.isStatement(n))) continue
      const tight = !result || /^[.,;:)\]}]/.test(part) ||
        /[(.\[{]$/.test(result) || part === "(" && (ts.isCallExpression(n) || ts.isNewExpression(n)) ||
        part === "?." || result.endsWith("?.") ||
        ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)
      result += (tight ? "" : " ") + part
    }
    return result
  }
  function object(properties: readonly ts.ObjectLiteralElementLike[]) {
    return "{ " + properties.map(compact).join(", ") + " }"
  }
  function presentation(p: ts.ObjectLiteralElementLike) {
    return p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && cosmetic.has(p.name.text)
  }
  function option(e: ts.Expression) {
    return ts.isObjectLiteralExpression(e) ? object(e.properties.filter(p => !presentation(p))) : compact(e)
  }
  function attributes(n: ts.JsxOpeningElement | ts.JsxSelfClosingElement) {
    return n.attributes.properties.flatMap(a => {
      if (ts.isJsxSpreadAttribute(a)) return ["{..." + compact(a.expression) + "}"]
      const key = a.name.getText(tree)
      const launcher = n.tagName.getText(tree) === "SchedulesLauncher" && (key === "owner" || key === "historyHref")
      if (!launcher && !event.test(key) && !target.test(key)) return []
      const value = a.initializer
      if (!value) return [key]
      return [key + "=" + (ts.isJsxExpression(value) && value.expression ? "{" + compact(value.expression) + "}" : compact(value))]
    }).sort()
  }
  function command(p: ts.ObjectLiteralElementLike) {
    if (ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(p.initializer))
      return compact(p.name) + ": " + option(p.initializer)
    return compact(p)
  }
  const live = new Set(["order", "change"])
  for (const s of tree.statements) {
    if (!ts.isImportDeclaration(s) || !s.moduleSpecifier.getText().includes("live.ts")) continue
    const names = s.importClause?.namedBindings
    if (names && ts.isNamedImports(names)) for (const e of names.elements)
      if (live.has((e.propertyName ?? e.name).text)) live.add(e.name.text)
  }
  function visit(n: ts.Node, scope: string) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) || ts.isVariableDeclaration(n)) && n.name && ts.isIdentifier(n.name))
      scope = n.name.text
    if (web && (ts.isVariableDeclaration(n) || ts.isParameter(n)) && n.initializer && ts.isIdentifier(n.initializer) && live.has(n.initializer.text) && ts.isIdentifier(n.name))
      live.add(n.name.text)
    const record = (key: string) => { found.push(scope + "/" + key) }
    if (web && (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n))) {
      const tag = compact(n.tagName)
      const attrs = n.attributes.properties.map(a => ts.isJsxAttribute(a) ? a.name.getText(tree) : "...")
      const handlers = attrs.filter(k => event.test(k)).sort()
      if (handlers.length || tag === "SchedulesLauncher" || /^(button|select|textarea|input|form|a|summary)$|Button$|Switch$|Toggle$|Choice$|Control$|Picker$|Slider$|MenuItem$|^Text$/.test(tag)) {
        record(tag + "." + handlers.join(",") + ":" + attributes(n).join(" "))
      }
    }
    // Broken releases get their rollback action from the stuck status. The
    // delivered quest's TakeBack button now only opens a local preview.
    if (file === "status/owner.ts" && ts.isPropertyAssignment(n) && compact(n.name) === "what" &&
        ts.isStringLiteral(n.initializer) && n.initializer.text === "back") record(compact(n))
    if (!web && ts.isCallExpression(n) && ts.isIdentifier(n.expression) && ["deleteQuest", "approveMissingVerdict"].includes(n.expression.text)) {
      let parent: ts.Node | undefined = n.parent
      while (parent && !ts.isFunctionDeclaration(parent) && !ts.isMethodDeclaration(parent)) parent = parent.parent
      found.push((parent?.name?.getText(tree) ?? scope) + "/" + n.expression.text)
    }
    if (inputs[file]) {
      // These orders parse the entire request instead of reading x.field.
      const request = ((file === "orders/inbox-snooze.ts" && scope === "request") ||
          (file === "orders/watch.ts" && scope === "watchServers")) &&
          ts.isVariableDeclaration(n) && n.initializer && ts.isCallExpression(n.initializer) &&
          compact(n.initializer.expression) === "strictObject" ? n.initializer
        : file === "orders/project-delete.ts" && scope === "request" && ts.isCallExpression(n) &&
          compact(n.expression) === "v.strictObject" ? n : undefined
      if (request) {
        const shape = request.arguments[0]
        if (!shape || !ts.isObjectLiteralExpression(shape)) throw Error("unresolved request shape " + file)
        for (const field of shape.properties) {
          if (!ts.isPropertyAssignment(field) || !ts.isIdentifier(field.name)) throw Error("unresolved order field " + file)
          wire.add(field.name.text)
          record("input:" + compact(field))
        }
      }
      if (ts.isPropertyAccessExpression(n) && compact(n.expression) === "x") wire.add(n.name.text)
      if (ts.isElementAccessExpression(n) && compact(n.expression) === "x") {
        if (!ts.isStringLiteralLike(n.argumentExpression)) throw Error("unresolved order field " + file + " " + compact(n))
        wire.add(n.argumentExpression.text)
      }
      if (ts.isCallExpression(n) && compact(n.expression) === "Object.hasOwn" && n.arguments[0] && compact(n.arguments[0]) === "x") {
        const key = n.arguments[1]
        if (!key || !ts.isStringLiteralLike(key)) throw Error("unresolved order field " + file + " " + compact(n))
        wire.add(key.text)
      }
    }
    if (file === "policies/manage.ts" && ts.isCaseClause(n) && ts.isStringLiteral(n.expression))
      record("policy:" + n.expression.text)
    if (file === "orders/habit.ts" && ts.isPropertyAccessExpression(n) && compact(n) === "x.tidyOnly") record("field:tidyOnly")
    if (web && ts.isCallExpression(n)) {
      const name = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text :
        ts.isIdentifier(n.expression) ? n.expression.text : compact(n.expression).split(".").pop() ?? ""
      const first = n.arguments[0]
      // These callbacks receive an already identified retry payload, not an order name.
      // Bind both the intercept and its final transport calls to the reviewed receiver and arguments.
      const replay = file === "web/game/retry-preview-host.tsx" && scope === "takeQueuedRetryCalls" &&
        ["handler.order(call.raw)", "handler.change(call.raw, call.ms)"].includes(compact(n))
      if (replay || file === "web/live.ts" && (["retryPreviewIntercept.order", "retryPreviewIntercept.change"].includes(compact(n.expression))
        || name === "sendOrder" || name === "sendChange")) {
        record("call:" + compact(n))
      } else if (first && live.has(name) && !["web/composer.tsx", "web/voice-upload.ts", "web/saying.ts", "web/game/takeback.tsx"].includes(file)) {
        const dispatch = (arg: ts.Expression): void => {
          if (ts.isConditionalExpression(arg)) { dispatch(arg.whenTrue); dispatch(arg.whenFalse); return }
          if (ts.isStringLiteralLike(arg)) { record("order:" + arg.text); return }
          record("dynamic:" + compact(arg))
        }
        dispatch(first)
        if (n.arguments.length > 1 || ts.isConditionalExpression(first)) record("call:" + compact(n))
        const body = n.arguments[1]
        if (body && ts.isObjectLiteralExpression(body))
          for (const p of body.properties) record("payload:" + compact(first) + "." + (p.name ? compact(p.name) : compact(p)))
      } else if (first && (live.has(name) || /^(fetch|setItem|removeItem|savePrefs|saveDevice|addEventListener|tell|move|dispatch|sendBeacon|requestSubmit)$/.test(name)
        || (file === "web/settings/rent-console.tsx" && name === "run")
        || (file === "web/habits.tsx" && name === "act") || (file === "web/settings/rent-parts.tsx" && name === "send"))) {
        // Wrapper checks consume the first argument verbatim.
        const wrapper = ["act", "send", "request"].includes(name)
        const receiver = ts.isPropertyAccessExpression(n.expression) ? " @ " + compact(n.expression.expression) : ""
        record(name + ":" + (wrapper ? compact(first) : n.arguments.map(compact).join(", ") + receiver))
        if (wrapper && (n.arguments.length > 1 || receiver)) record("call:" + compact(n))
      }
    }
    if (web && ts.isArrayLiteralExpression(n) && (/actions|commands|buttons|options|moves|tools|menu|routes|tabs/i.test(scope) ||
      (ts.isPropertyAccessExpression(n.parent) && n.parent.name.text === "map") ||
      n.elements.some(e => ts.isObjectLiteralExpression(e) && e.properties.some(p => p.name && /^(action|command|run|onClick|execute|what|handler)$/.test(compact(p.name))))))
      for (const e of n.elements) record("option:" + option(e))
    if (web && ts.isPropertyAssignment(n) && /^(action|what|command|handler|on[A-Z]\w*)$/.test(compact(n.name))
      && !(compact(n.name) === "what" && ts.isStringLiteral(n.initializer) && n.initializer.text.includes(" ")))
      record(compact(n))
    if (web && ts.isBinaryExpression(n) && /(?:Storage\[|Storage\.|\.on(?:click|submit|change)$)/.test(compact(n.left)) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken)
      record("write:" + compact(n))
    if (web && ts.isObjectLiteralExpression(n) && commands.test(scope))
      for (const p of n.properties) if (!presentation(p)) record("command:" + command(p))
    if (file === "main.ts" && ts.isPropertyAssignment(n) && ts.isStringLiteral(n.name) && n.name.text.startsWith("/"))
      record("route:" + n.name.text)
    if (!web && (scope === "route" || file === "rent-console.ts") && ts.isBinaryExpression(n) && ts.isStringLiteral(n.right) && /^(what|action|path|rest)$/.test(compact(n.left)))
      record(compact(n.left) + ":" + n.right.text)
    ts.forEachChild(n, child => visit(child, scope))
  }
  visit(tree, "module")
  if (inputs[file]) equalSets(wire, inputs[file], file + " order field")
  return found.sort()
}

export function equalSets(actual: Iterable<string>, expected: Iterable<string>, label: string) {
  const have = new Set(actual), want = new Set(expected)
  const errors = [
    ...[...want].filter(k => !have.has(k)).map(k => `missing ${label} ${k}`),
    ...[...have].filter(k => !want.has(k)).map(k => `stale ${label} ${k}`),
  ]
  if (errors.length) throw Error(errors.join("\n"))
}
