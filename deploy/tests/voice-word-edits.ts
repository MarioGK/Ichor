import assert from "node:assert/strict"
import { capabilityFixture } from "../capability-fixture.ts"

const f = await capabilityFixture()
try {
  const { orders } = await import("../../src/orders/word.ts")
  const { defaults } = await import("../../src/rent-sizes.ts")
  const { get, save } = f.store
  const first = { word: "TerraScale", heard: ["terra scale"] }
  const other = { word: "Itálica", heard: ["italics"] }
  const words = () => get("settings", "main")!.words
  save("settings", { id: "main", rent: { ...defaults, on: false }, words: [first, other] })
  const edit = { was: first.word, expected: first, replace: true }
  assert.throws(() => orders.word({ ...edit, word: "Italica" }), /already/)
  assert.deepEqual(words(), [first, other])
  assert.throws(() => orders["word.add"]({ word: "terrascale", expected: null }), /changed/)
  orders["word.add"]({ word: first.word, heard: ["terror scale"], expected: first })
  const updated = { ...first, heard: ["terra scale", "terror scale"] }
  assert.deepEqual(words(), [updated, other])
  assert.throws(() => orders.word({ ...edit, word: "Different" }), /changed/)
  assert.throws(() => orders["word.gone"]({ word: first.word, expected: first }), /changed/)
  assert.deepEqual(words(), [updated, other])
  orders.word({ ...edit, word: "Terra", heard: ["tear a"], expected: updated })
  const renamed = { word: "Terra", heard: ["tear a"] }
  assert.deepEqual(words(), [renamed, other])
  orders["word.gone"]({ word: renamed.word, expected: renamed })
  assert.deepEqual(words(), [other])
  assert.throws(() => orders.word({ ...edit, word: "Resurrected" }), /changed/)
  orders["word.add"]({ word: "Italica", heard: "italic" })
  assert.deepEqual(words(), [{ ...other, heard: ["italics", "italic"] }], "old one-tap corrections still merge")
  const full = Array.from({ length: 200 }, (_, i) => ({ word: "Name" + i, heard: [] }))
  save("settings", { ...get("settings", "main")!, words: full })
  assert.throws(() => orders["word.add"]({ word: "Another", expected: null }), /200/)
  assert.deepEqual(words(), full)
  console.log("Checked edits preserve unrelated words. Stale add, rename, overwrite, removal and overflow rejected. Legacy corrections still merge.")
} finally { f.close() }
