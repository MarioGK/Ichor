/** Inventory the application independently. Never use a capability provider to discover its own obligations. */
import ts from "typescript"
import { VOICE_DELIVERY_MODES } from "../src/voice-delivery.ts"
import type { Entry, Exclusion, Source } from "../src/capabilities/types.ts"
import { reviewed, controls, fields, permissionFields, operationLists, inputs } from "./capability-controls.ts"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { equalSets, sites } from "./capability-sites.ts"
import { serverSettings } from "../src/server-settings.ts"
import { obligations, excludedSources } from "./admin-inventory.ts"
import { reviewDiff } from "./capability-diff.ts"
export { sites, reviewDiff }

type ReadSource = (file: string) => string
const readSource: ReadSource = file => readFileSync("src/" + file, "utf8")

function finish(errors: string[]) {
  if (errors.length) throw Error(errors.join("\n"))
}

function scan(read: ReadSource, errors: string[], includeOperations = false) {
  const rows = new Map<string, string[]>()
  const files = readdirSync("src", { recursive: true, encoding: "utf8" })
  for (const file of files.map(name => name.toString()).sort()) {
    if (!/\.[jt]sx?$/.test(file) || file.startsWith("capabilities/")) continue
    const source = read(file)
    const entries: string[] = []
    try {
      entries.push(...sites(file, source))
    } catch (error) {
      // The shared extractor validates wire fields. Keep its findings alongside
      // the operations from this same source, even when field validation fails.
      const message = error instanceof Error ? error.message : String(error)
      for (const line of message.split("\n").sort()) {
        const sign = line.startsWith("missing ") ? "-1 " : line.startsWith("stale ") ? "+1 " : ""
        errors.push(sign + "src/" + file + " " + line)
      }
    }
    if (includeOperations && operationLists[file]) entries.push(...validatorSites(file, source, errors))
    if (entries.length) rows.set(file, entries)
  }
  for (const file of Object.keys(inputs)) if (!existsSync("src/" + file)) errors.push("stale order input file " + file)
  return rows
}

export function inventory() {
  const errors: string[] = []
  const rows = scan(readSource, errors)
  finish(errors)
  return rows
}

function unique(values: readonly string[], label: string) {
  const seen = new Set<string>()
  for (const value of values) {
    if (seen.has(value)) throw Error(`duplicate ${label} ${value}`)
    seen.add(value)
  }
  return seen
}

function differences(actual: Iterable<string>, expected: Iterable<string>, label: string) {
  const have = new Set(actual), want = new Set(expected)
  return [
    ...[...want].filter(k => !have.has(k)).map(k => `missing ${label} ${k}`),
    ...[...have].filter(k => !want.has(k)).map(k => `stale ${label} ${k}`),
  ]
}

const dynamic: Record<string, readonly [string, string, readonly string[]]> = {
  "web/habits.tsx": ["result/dynamic:name", "act", ["habit", "habit.gone", "schedule.run"]],
  "web/settings/rent-parts.tsx": ["a/dynamic:order", "send", ["rent.key", "rent.key.gone", "server.gone"]],
}

export function checkSites(rows: ReadonlyMap<string, readonly string[]>, orders: ReadonlySet<string>) {
  return validateSites(rows, orders, [])
}

function validateSites(rows: ReadonlyMap<string, readonly string[]>, orders: ReadonlySet<string>, errors: string[]) {
  errors.push(...reviewDiff(rows, new Map(Object.entries(reviewed))))
  const required = new Set<string>()
  for (const file of [...new Set([...rows.keys(), ...Object.keys(dynamic)])].sort()) {
    const actual = rows.get(file) ?? []
    for (const anchor of actual) {
      if (anchor.includes("/dynamic:") && dynamic[file]?.[0] !== anchor)
        errors.push(`unresolved dynamic dispatch src/${file} ${anchor}`)
      const order = anchor.match(/^[^/]+\/order:([\w.]+)$/)?.[1]
      if (order !== undefined && !orders.has(order)) errors.push(`unknown order.${order} src/${file}`)
    }
    const rule = dynamic[file]
    if (rule) {
      const [dispatch, wrapper, names] = rule
      if (!actual.includes(dispatch)) errors.push(`stale dynamic dispatch ${file} ${dispatch}`)
      const calls = actual.filter(a => a.includes("/" + wrapper + ":") && a !== "a/send:next")
      errors.push(...differences(calls.map(a => a.slice(a.indexOf(":") + 1)), names.map(n => JSON.stringify(n)), file))
      for (const name of names) {
        const order = wrapper === "request" ? "rent." + name : name
        if (!orders.has(order)) errors.push(`unknown order.${order} src/${file}`)
      }
    }
  }
  for (const [id, [file, anchor]] of Object.entries(controls)) {
    if (!anchor || !rows.get(file)?.some(a => a.includes(anchor))) errors.push(`stale control.${id} src/${file} ${anchor}`)
    required.add("control." + id)
  }
  finish(errors)
  return required
}

export function identity(source: Source): string {
  switch (source.kind) {
    case "setting": return `setting.${source.place}.${source.tab}.${source.item}`
    case "move": return "move." + source.what
    case "order": return "order." + source.name + (source.field === undefined ? "" : ":" + source.field)
    case "control": return "control." + source.id
    default: throw Error("unknown source kind")
  }
}

// The reviewed site inventory already includes operationLists. Add only observed
// literals here so a validator edit and a UI edit appear in the same comparison.
function validatorSites(file: string, source: string, errors: string[]) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true)
  const variants: string[] = []
  function visit(node: ts.Node) {
    // A handler may dispatch directly before parsing the ordinary request (quest templates).
    if (ts.isBinaryExpression(node) && ["===", "==", "!==", "!="].includes(node.operatorToken.getText(tree))) {
      const action = (n: ts.Expression) => ts.isPropertyAccessExpression(n) && n.expression.getText(tree) === "x" && n.name.text === "action"
      const value = action(node.left) ? node.right : action(node.right) ? node.left : undefined
      if (value && ts.isStringLiteralLike(value)) variants.push(value.text)
      else if (value) errors.push("unresolved operation " + file + " " + value.getText(tree))
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ["one", "vOne"].includes(node.expression.text)) {
      const values = node.arguments[node.expression.text === "one" ? 1 : 0]
      // Project choices reuse literals (e.g. auto) across different fields.
      const project = file === "project-change.ts"
      const field = project ? node.arguments[0]?.getText(tree).match(/^x\.(\w+)$/)?.[1] : undefined
      if (project && node.expression.text === "vOne" && values?.getText(tree) === "VOICE_DELIVERY_MODES")
        variants.push(...VOICE_DELIVERY_MODES.map(mode => "voiceDelivery:" + mode))
      else if ((project && !field) || !values || !ts.isArrayLiteralExpression(values) || !values.elements.length) errors.push("unresolved operations in " + file)
      else for (const el of values.elements) {
        if (!ts.isStringLiteralLike(el)) errors.push("unresolved operation " + file + " " + el.getText())
        else {
          const variant = field ? field + ":" + el.text : el.text
          if (variants.includes(variant)) errors.push(`duplicate ${file} ${variant}`)
          variants.push(variant)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return variants.map(v => "operation:" + v)
}

function fieldDiff(actual: Iterable<string>, expected: Iterable<string>, file: string, label: string) {
  return differences(actual, expected, label).sort().map(message =>
    (message.startsWith("missing ") ? "-1" : "+1") + " src/" + file + " " + message)
}

function checkPermissions(orders: Record<string, { who: string; fields?: readonly string[] }>, errors: string[]) {
  const restricted = Object.entries(orders).filter(([, right]) => right.fields)
  errors.push(...fieldDiff(restricted.map(([name]) => name), Object.keys(permissionFields), "rights.ts", "permission field list"))
  for (const [name, right] of restricted) {
    const names = right.fields!
    if (new Set(names).size !== names.length) errors.push("duplicate " + name + " field")
    errors.push(...fieldDiff(names, permissionFields[name]?.split(" ") ?? [], "rights.ts", "order." + name + " field"))
  }
}

export async function discover(read: ReadSource = readSource) {
  const { tabs } = await import("../src/web/settings/tabs.ts")
  const { ORDERS, MOVES } = await import("../src/rights.ts")
  const { WHAT } = await import("../src/asked.ts")
  const { allOrders } = await import("../src/orders.ts")
  const orders = new Set(Object.keys(await allOrders()))
  equalSets(orders, Object.keys(ORDERS), "order")
  equalSets(unique(WHAT, "move"), Object.keys(MOVES), "move")
  for (const tab of tabs) {
    if (!Object.keys(tab.items).length) throw Error("unclassified empty tab " + tab.place + "." + tab.id)
  }
  const settings = tabs.flatMap(t => Object.entries(t.items).map(([name, item]) => {
    if (item.id !== name) throw Error(`mismatched item ${t.place}.${t.id}.${name} vs ${item.id}`)
    return `setting.${t.place}.${t.id}.${name}`
  }))
  unique(tabs.map(t => t.place + "." + t.id), "tab")
  const errors: string[] = []
  const rows = scan(read, errors, true)
  checkPermissions(ORDERS, errors)
  const { rentFields } = await import("../src/fleet-change.ts")
  errors.push(...fieldDiff(rentFields, fields.rent!, "fleet-change.ts", "order.rent field"))
  errors.push(...fieldDiff(rentFields.filter(k => !k.startsWith("all_")), fields["rent.of"]!, "fleet-change.ts", "order.rent.of field"))
  errors.push(...fieldDiff(operationLists["orders/brainstorm.ts"]!, fields.brainstorm!, "orders/brainstorm.ts", "order.brainstorm variant"))
  const outside = validateSites(rows, orders, errors)
  const variants = Object.entries(fields).flatMap(([order, names]) => names.map(name => `order.${order}:${name}`))
  const serverOnly = serverSettings.map(s => `setting.${s.place}.${s.tab}.${s.item}`)
  const required = unique([...serverOnly, ...settings, ...[...orders].map(k => "order." + k), ...WHAT.map(k => "move." + k), ...outside, ...variants], "source")
  const totals = { tabs: tabs.length, settings: settings.length, orders: orders.size, moves: WHAT.length,
    controls: outside.size, variants: variants.length, sites: [...rows.values()].reduce((n, a) => n + a.length, 0) }
  return { required, totals, rows, orders }
}

const filler = /^(?:unknown|unavailable|not available|not applicable|protected|internal|ui only|todo|tbd|placeholder|not implemented|not supported|n\/a)[.!]?$/i

export function audit(required: ReadonlySet<string>, entries: readonly Entry[], exclusions: readonly Exclusion[]) {
  unique(entries.map(e => e.id), "entry")
  for (const exclusion of exclusions) {
    const key = identity(exclusion.source)
    if (/[*?]/.test(key)) throw Error("wildcard exclusion " + key)
  }
  const claims = [...entries.flatMap(e => e.sources.map(identity)), ...exclusions.map(e => identity(e.source))]
  equalSets(unique(claims, "source"), required, "source")
  const reasons = new Set<string>()
  for (const e of exclusions) {
    const key = identity(e.source), reason = e.reason?.trim()
    if (!["protected-ui", "internal"].includes(e.kind) || !reason || reason.length < 16 ||
      filler.test(reason) || reasons.has(reason) || /\b(?:all other|catch.all|placeholder|todo|tbd)\b/i.test(reason))
      throw Error("invalid exclusion " + key)
    reasons.add(reason)
  }
  for (const e of entries) {
    if (!e.sources.length || !e.adapter?.intent?.kind) throw Error("empty adapter " + e.id)
    for (const method of ["validate", "inspect", "simulate"] as const) {
      const fn = e.adapter[method]
      if (typeof fn !== "function" || /(?:\{\s*(?:return\s*(?:undefined|\{\s*\})?;?)?\s*\}|=>\s*(?:undefined|\(\{\}\)))$/.test(fn.toString().trim()))
        throw Error(`empty adapter ${e.id}.${method}`)
    }
  }

  // Discovery above establishes which sources must exist. The independently
  // reviewed assignments also catch a source moved to another otherwise valid ID.
  const expected = obligations.trim().split("\n").flatMap(row => {
    const [id, , , , ...sources] = row.split(" ")
    return sources.map(key => key + " -> " + id)
  })
  const actual = entries.flatMap(entry => entry.sources.map(source => identity(source) + " -> " + entry.id))
  equalSets(actual, expected, "assignment")
  equalSets(exclusions.map(e => identity(e.source) + " " + e.kind), excludedSources.trim().split("\n"), "exclusion")
}

/** Only inspect the isolated read fixture. No validation or execution request is sent to the server. */
export function observations(entries: readonly Entry[], context: Parameters<Entry["adapter"]["inspect"]>[0]) {
  const unknowns = new Map<string, string[]>()
  for (const e of entries) {
    const result = e.adapter.inspect(context)
    const reason = result?.unknown?.trim()
    if (!result || !Array.isArray(result.evidence) || !["fresh", "stale", "unknown"].includes(result.freshness)
      || (result.current === undefined && result.effective === undefined && !reason)
      || (reason && filler.test(reason)))
      throw Error("placeholder observation " + e.id)
    if (reason && result.current === undefined && result.effective === undefined) {
      const ids = unknowns.get(reason) ?? []
      ids.push(e.id)
      unknowns.set(reason, ids)
    }
  }
  for (const ids of unknowns.values()) {
    if (ids.length === entries.length || ids.length > Math.max(10, entries.length / 3))
      throw Error("blanket placeholder observations " + ids.join(", "))
  }
}
