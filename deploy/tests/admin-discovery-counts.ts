import assert from "node:assert/strict"
import { adminFixture } from "../admin-fixture.ts"

// Copy this file alone into historical archives. With no arguments the regular
// test runner checks today's authorized registry instead of a historical total.
const f = await adminFixture()
try {
  const { catalogFor } = await import("../../src/admin/mcp-catalog.ts")
  const { writerHints } = await import("../../src/god/admin-catalog.ts")
  const catalog = catalogFor(f.context()).length
  const hints = writerHints(f.context(), "Please mute the sounds on this phone").length
  console.log("catalogFor", catalog, "writerHints", hints)
  const args = process.argv.slice(2)
  if (args.length) {
    assert.ok(args.length === 2 && args.every(n => /^\d+$/.test(n)), "Expected catalog and hint counts")
    assert.deepEqual([catalog, hints], args.map(Number))
  } else {
    const { registry } = await import("../../src/capabilities/registry.ts")
    const owner = f.context()
    assert.equal(catalog, registry.filter(e => f.authorized(owner, e, undefined, "read")).length)
    assert.equal(hints, 4)
  }
} finally { f.close() }
