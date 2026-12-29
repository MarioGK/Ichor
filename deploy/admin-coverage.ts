import assert from "node:assert/strict"
import Ajv from "ajv"
import type { catalogFor } from "../src/admin/mcp-catalog.ts"
import type { Entry } from "../src/capabilities/types.ts"

type Row = ReturnType<typeof catalogFor>[number]
export type Expected = { entry: Entry; writable: boolean; target?: string }

export function exact(label: string, expected: string[], actual: string[]) {
  function unique(values: string[]) {
    const seen = new Set<string>()
    for (const value of values) {
      if (seen.has(value)) throw Error(label + " duplicate " + value)
      seen.add(value)
    }
    return seen
  }
  const wanted = unique(expected), found = unique(actual)
  const errors = [...expected.filter(x => !found.has(x)).map(x => "missing " + x),
    ...actual.filter(x => !wanted.has(x)).map(x => "extra " + x)]
  if (errors.length) throw Error(label + " " + errors.join(", "))
}

const ajv = new Ajv()
function typed(id: string, value: unknown) {
  assert.ok(value && typeof value === "object", id)
  const s = value as Record<string, unknown>
  if ("const" in s) return assert.notEqual(s.const, undefined, id)
  if (Array.isArray(s.enum)) return assert.ok(s.enum.length && !s.enum.includes(undefined), id)
  if (Array.isArray(s.oneOf)) {
    assert.ok(s.oneOf.length, id)
    for (const option of s.oneOf) typed(id, option)
  } else if (s.type === "array") typed(id, s.items)
  else if (s.type === "object") {
    assert.ok(s.properties && typeof s.properties === "object" && Object.keys(s.properties).length, id)
    assert.equal(s.additionalProperties, false, id)
    assert.ok(Array.isArray(s.required) && s.required.every(k => Object.hasOwn(s.properties as object, k)), id)
    for (const field of Object.values(s.properties)) typed(id, field)
  } else assert.ok(["boolean", "integer", "number", "string", "null"].includes(String(s.type)), id)
}

export function schema(id: string, change: Row["change"], target?: string) {
  assert.ok(change && change.type === "object" && change.additionalProperties === false, id)
  assert.ok(ajv.validateSchema(change), id + " invalid schema")
  const keys = target === undefined ? ["id", "value"] : ["id", "value", "target"]
  exact(id + " required", keys, change.required)
  exact(id + " properties", keys, Object.keys(change.properties))
  assert.deepEqual(change.properties.id, { const: id }, id)
  if (target !== undefined) assert.deepEqual(change.properties.target, target === "*" ? { type: "string" } : { const: target }, id)
  typed(id, change.properties.value)
}

export function catalog(label: string, expected: Expected[], rows: Row[]) {
  exact(label + " visible", expected.map(x => x.entry.id), rows.map(r => r.id))
  const byId = new Map(rows.map(row => [row.id, row]))
  for (const { entry: e, writable, target } of expected) {
    const row = byId.get(e.id)!
    const key = label + " " + e.id
    assert.deepEqual([row.title, row.scope, row.risk, row.intent, row.mode],
      [e.title, e.scope, e.risk, e.adapter.intent.kind, writable ? "one-off" : e.risk === "protected" ? "human" : "read-only"], key)
    if (writable) schema(e.id, row.change, target)
    else assert.equal(row.change, undefined, key)
  }
}

export function hints(label: string, eligible: Map<string, Entry>, lines: string[], first: string[]) {
  assert.ok(lines.length <= 4, label + " hint limit")
  const ids = lines.map(line => line.split("|")[0]!)
  exact(label + " hints", [...new Set(ids)], ids)

  for (const [i, id] of ids.entries()) {
    const e = eligible.get(id)
    assert.ok(e, label + " unauthorized hint " + id)
    const target = ["quest", "server"].includes(e.scope) ? " named target" : ""
    const prefix = [id, e.title, e.scope + target, e.risk, ""].join("|")
    assert.ok(lines[i]!.startsWith(prefix) && lines[i]!.length > prefix.length, label + " " + id)
  }
  for (const [i, id] of first.entries()) assert.equal(ids[i], id, label + " missing hint " + id)
  return ids
}
