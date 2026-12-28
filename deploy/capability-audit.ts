/** Inventory the application independently. Never use a capability provider to discover its own obligations. */
import ts from "typescript"
import type { Entry, Exclusion, Source } from "../src/capabilities/types.ts"
import { reviewed, controls, fields, permissionFields, operationLists, inputs } from "./capability-controls.ts"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { equalSets, sites } from "./capability-sites.ts"

export { sites }

export function inventory() {
  const rows = new Map<string, string[]>()
  for (const file of readdirSync("src", { recursive: true, encoding: "utf8" }).sort()) {
    if (!/\.[jt]sx?$/.test(file) || file.startsWith("capabilities/")) continue
    const entries = sites(file, readFileSync("src/" + file, "utf8"))
    if (entries.length) rows.set(file, entries)
  }
  for (const file of Object.keys(inputs)) if (!existsSync("src/" + file)) throw Error("stale order input file " + file)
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

const dynamic: Record<string, readonly [string, string, readonly string[]]> = {
  "web/habits.tsx": ["result/dynamic:name", "act", ["habit", "habit.gone", "schedule.run"]],
  "web/settings/rent-parts.tsx": ["a/dynamic:order", "send", ["rent.key", "rent.key.gone", "server.gone"]],
  "web/settings/rent-controls.tsx": ['answer/dynamic:"rent." + action', "request", ["sleep", "wake"]],
}

export function checkSites(rows: ReadonlyMap<string, readonly string[]>, orders: ReadonlySet<string>) {
  const required = new Set<string>()
  for (const file of new Set([...rows.keys(), ...Object.keys(reviewed)])) {
    const actual = rows.get(file) ?? []
    const remaining = [...reviewed[file] ?? []]
    for (const anchor of actual) {
      const index = remaining.indexOf(anchor)
      if (anchor.includes("/dynamic:") && dynamic[file]?.[0] !== anchor)
        throw Error(`unresolved dynamic dispatch src/${file} ${anchor}`)
      if (index === -1) throw Error(`unclassified site src/${file} ${anchor}`)
      remaining.splice(index, 1)
      const order = anchor.match(/^[^/]+\/order:([\w.]+)$/)?.[1]
      if (order && !orders.has(order)) throw Error(`unknown order.${order} src/${file}`)
    }
    if (remaining.length) throw Error(`stale site src/${file} ${remaining[0]}`)
    const rule = dynamic[file]
    if (rule) {
      const [dispatch, wrapper, names] = rule
      if (!actual.includes(dispatch)) throw Error(`stale dynamic dispatch ${file} ${dispatch}`)
      const calls = actual.filter(a => a.includes("/" + wrapper + ":") && a !== "a/send:next")
      equalSets(calls.map(a => a.slice(a.indexOf(":") + 1)), names.map(n => JSON.stringify(n)), file)
      for (const name of names) {
        const order = wrapper === "request" ? "rent." + name : name
        if (!orders.has(order)) throw Error(`unknown order.${order} src/${file}`)
      }
    }
  }
  for (const [id, [file, anchor]] of Object.entries(controls)) {
    if (!anchor || !rows.get(file)?.some(a => a.includes(anchor))) throw Error(`stale control.${id} src/${file} ${anchor}`)
    required.add("control." + id)
  }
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

// Follow the validators, including owner-only operations absent from the member allowlist.
function checkServer(rows: Map<string, string[]>, orders: Record<string, { who: string; fields?: readonly string[] }>) {
  const restricted = Object.entries(orders).filter(([, right]) => right.fields)
  equalSets(restricted.map(([name]) => name), Object.keys(permissionFields), "permission field list")
  for (const [name, right] of restricted)
    equalSets(unique(right.fields!, name), permissionFields[name]!.split(" "), "order." + name + " field")

  for (const [file, expected] of Object.entries(operationLists)) {
    const tree = ts.createSourceFile(file, readFileSync("src/" + file, "utf8"), ts.ScriptTarget.Latest, true)
    const variants: string[] = []
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ["one", "vOne"].includes(node.expression.text)) {
        const values = node.arguments[node.expression.text === "one" ? 1 : 0]
        if (!values || !ts.isArrayLiteralExpression(values)) throw Error("unresolved operations in " + file)
        for (const el of values.elements) {
          if (!ts.isStringLiteralLike(el)) throw Error("unresolved operation " + file + " " + el.getText())
          variants.push(el.text)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(tree)
    equalSets(unique(variants, file), expected, file + " operation")
    rows.set(file, [...rows.get(file) ?? [], ...variants.map(v => "operation:" + v)])
  }
}

export async function discover() {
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
  const rows = inventory()
  checkServer(rows, ORDERS)
  const outside = checkSites(rows, orders)
  const { rentFields } = await import("../src/fleet-change.ts")
  equalSets(rentFields, fields.rent!, "order.rent field")
  equalSets(rentFields.filter(k => !k.startsWith("all_")), fields["rent.of"]!, "order.rent.of field")
  equalSets(operationLists["orders/brainstorm.ts"]!, fields.brainstorm!, "order.brainstorm variant")
  const variants = Object.entries(fields).flatMap(([order, names]) => names.map(name => `order.${order}:${name}`))
  const required = unique([...settings, ...[...orders].map(k => "order." + k), ...WHAT.map(k => "move." + k), ...outside, ...variants], "source")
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
