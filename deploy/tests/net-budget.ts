/**
 * Verifies network-budget gating (3G / 2G / slow-2g / saveData / high RTT / low downlink / iOS Safari mobile),
 * bounded LRU ChangesView cache retention & eviction, shared questSummaryCache helpers, and production
 * entry bundle sizes & deferred heavy modules.
 */
import assert from "node:assert/strict"
import { brotliCompressSync } from "node:zlib"
import { bundleWeb } from "../../src/bundle.ts"
import {
  changesViewKey,
  createChangesCache,
  getLatestQuestSummary,
  getQuestSummary,
  setQuestSummary,
} from "../../src/web/changes/cache-store.ts"
import type { ChangesSummary, FilePatchState } from "../../src/web/changes/types.ts"
import { isConstrainedNetwork, shouldPrefetch, slowNetworkScale } from "../../src/web/net-budget.ts"

// --- 1. Network budget helpers ---

// Fast links
assert.equal(isConstrainedNetwork({ effectiveType: "4g", downlink: 10, rtt: 50 }), false)
assert.equal(shouldPrefetch({ effectiveType: "4g", downlink: 10, rtt: 50 }, { hidden: false }), true)
assert.equal(shouldPrefetch({ effectiveType: "4g", downlink: 10, rtt: 50 }, { hidden: true }), false)
assert.equal(slowNetworkScale({ effectiveType: "4g", downlink: 10, rtt: 50 }), 1)

// Constrained effective types
for (const eff of ["3g", "2g", "slow-2g"]) {
  assert.equal(isConstrainedNetwork({ effectiveType: eff }), true, `${eff} must be constrained`)
  assert.equal(shouldPrefetch({ effectiveType: eff }, { hidden: false }), false, `${eff} must not prefetch`)
}
assert.equal(slowNetworkScale({ effectiveType: "3g" }), 2.5)
assert.equal(slowNetworkScale({ effectiveType: "2g" }), 4)
assert.equal(slowNetworkScale({ effectiveType: "slow-2g" }), 4)

// saveData
assert.equal(isConstrainedNetwork({ effectiveType: "4g", saveData: true, downlink: 20, rtt: 30 }), true)
assert.equal(shouldPrefetch({ effectiveType: "4g", saveData: true }, { hidden: false }), false)
assert.equal(slowNetworkScale({ effectiveType: "4g", saveData: true }), 2.5)

// High RTT (> 250 ms)
assert.equal(isConstrainedNetwork({ effectiveType: "4g", rtt: 250, downlink: 10 }), false)
assert.equal(isConstrainedNetwork({ effectiveType: "4g", rtt: 251, downlink: 10 }), true)
assert.equal(shouldPrefetch({ effectiveType: "4g", rtt: 400 }, { hidden: false }), false)
assert.equal(slowNetworkScale({ effectiveType: "4g", rtt: 400 }), 2.5)

// Low downlink (< 2.5 Mbps, positive)
assert.equal(isConstrainedNetwork({ effectiveType: "4g", downlink: 2.5, rtt: 50 }), false)
assert.equal(isConstrainedNetwork({ effectiveType: "4g", downlink: 2.4, rtt: 50 }), true)
assert.equal(isConstrainedNetwork({ effectiveType: "4g", downlink: 0, rtt: 50 }), false)
assert.equal(shouldPrefetch({ effectiveType: "4g", downlink: 1.2 }, { hidden: false }), false)
assert.equal(slowNetworkScale({ effectiveType: "4g", downlink: 1.2 }), 2.5)

// Absent Network Information API (e.g. iOS Safari)
assert.equal(isConstrainedNetwork(null, { mobile: true }), true, "unknown mobile must be constrained")
assert.equal(shouldPrefetch(null, { hidden: false }, { mobile: true }), false, "unknown mobile must not prefetch")
assert.equal(isConstrainedNetwork(null, { mobile: false }), false, "unknown desktop may prefetch")
assert.equal(shouldPrefetch(null, { hidden: false }, { mobile: false }), true, "unknown desktop may prefetch")
assert.equal(slowNetworkScale(null), 1)

console.log("Network budget checks passed (4g, 3g, 2g, slow-2g, saveData, rtt, downlink, hidden, iOS Safari).")

// --- 2. Bounded LRU ChangesView cache ---

const makeSummary = (view: string, files = 1): ChangesSummary => ({
  view,
  title: "Quest changes",
  mark: `m-${view}`,
  open: false,
  total: files,
  added: files * 2,
  removed: files,
  more: false,
  files: Array.from({ length: files }, (_, i) => ({
    path: `src/f${i}.ts`,
    state: "changed",
    kind: "text",
    added: 2,
    removed: 1,
    large: false,
    generated: false,
  })),
})

const makePatches = (bytes: number): Map<string, FilePatchState> => {
  const m = new Map<string, FilePatchState>()
  m.set("src/f0.ts", {
    mark: "m",
    parts: [],
    loading: false,
    loadingMore: false,
    touchedAt: Date.now(),
    bytes,
  })
  return m
}

const cache = createChangesCache({ maxViews: 3, maxBytes: 5_000 })
cache.set(changesViewKey("q1", "quest"), { views: null, summary: makeSummary("quest"), patches: makePatches(100), foldedMap: { "src/f0.ts": false } })
cache.set(changesViewKey("q2", "quest"), { views: null, summary: makeSummary("quest"), patches: makePatches(100) })
cache.set(changesViewKey("q3", "quest"), { views: null, summary: makeSummary("quest"), patches: makePatches(100) })
assert.equal(cache.stats().count, 3)

// Touch q1 so it stays MRU; adding q4 evicts q2 (LRU).
assert.ok(cache.get(changesViewKey("q1", "quest")))
assert.equal(cache.get(changesViewKey("q1", "quest"))?.foldedMap["src/f0.ts"], false)
cache.set(changesViewKey("q4", "quest"), { views: null, summary: makeSummary("quest"), patches: makePatches(100) })
assert.equal(cache.stats().count, 3, "must cap at maxViews")
assert.equal(cache.get(changesViewKey("q2", "quest")), undefined, "LRU entry must be evicted")
assert.ok(cache.get(changesViewKey("q1", "quest")), "touched entry must remain cached")

// Byte-budget eviction: adding a 600 B patch leaves room only under 1000 B.
const byteCache = createChangesCache({ maxViews: 10, maxBytes: 1_000 })
byteCache.set("a", { views: null, summary: null, patches: makePatches(400) })
byteCache.set("b", { views: null, summary: null, patches: makePatches(400) })
byteCache.set("c", { views: null, summary: null, patches: makePatches(400) })
assert.ok(byteCache.stats().bytes <= 1_000, `byte budget exceeded: ${byteCache.stats().bytes}`)
assert.equal(byteCache.stats().count, 2)

// Oversized single entry is ignored rather than exceeding maxBytes.
byteCache.set("huge", { views: null, summary: null, patches: makePatches(1_500) })
assert.equal(byteCache.get("huge"), undefined)
assert.ok(byteCache.stats().bytes <= 1_000)

// Shared questSummaryCache helpers
setQuestSummary("q-test:delivered:abc:", "q-test", { files: ["a.ts"], count: { files: 1, added: 3, removed: 1 } })
assert.deepEqual(getQuestSummary("q-test:delivered:abc:")?.files, ["a.ts"])
assert.deepEqual(getLatestQuestSummary("q-test")?.count, { files: 1, added: 3, removed: 1 })

console.log("Changes cache store LRU, byte-budget eviction, and shared quest summary checks passed.")

// --- 3. Production entry bundle measurement & deferred-module assertions ---

const files = await bundleWeb({ dev: false, fresh: true })
const html = await files.get("/")!.body.text()
const closure = new Set(["/"])
for (const m of html.matchAll(/<(?:script[^>]+src|link[^>]+rel="(?:stylesheet|icon|modulepreload)"[^>]+href)="([^"]+)"/gi)) {
  if (m[1]!.startsWith("/")) closure.add(m[1]!)
}
const js = new Bun.Transpiler({ loader: "js" })
for (const p of closure) {
  if (!p.endsWith(".js")) continue
  const f = files.get(p)
  if (!f) continue
  const src = await f.body.text()
  for (const dep of js.scanImports(src)) {
    if (dep.kind === "import-statement") closure.add(new URL(dep.path, "http://ichor" + p).pathname)
  }
}

let raw = 0, gz = 0, br = 0
let jsRaw = 0, jsGz = 0, jsBr = 0
let cssRaw = 0, cssGz = 0, cssBr = 0
for (const p of [...closure].sort()) {
  const f = files.get(p)
  if (!f) continue
  const bytes = new Uint8Array(await f.body.arrayBuffer())
  const g = Bun.gzipSync(bytes).byteLength
  const b = brotliCompressSync(bytes).byteLength
  raw += bytes.byteLength; gz += g; br += b
  if (p.endsWith(".js")) { jsRaw += bytes.byteLength; jsGz += g; jsBr += b }
  if (p.endsWith(".css")) { cssRaw += bytes.byteLength; cssGz += g; cssBr += b }
}
console.log(`Entry bundle total (${closure.size} assets): raw=${raw} B, gzip=${gz} B, brotli=${br} B`)
console.log(`Entry JS: raw=${jsRaw} B, gzip=${jsGz} B, brotli=${jsBr} B`)
console.log(`Entry CSS: raw=${cssRaw} B, gzip=${cssGz} B, brotli=${cssBr} B`)

// Verify heavy deferred modules stay out of the initial entry chunk via Bun metafile.
const meta = await Bun.build({
  entrypoints: ["./src/web/index.html"],
  splitting: true,
  minify: true,
  target: "browser",
  metafile: true,
})
const entryOut = Object.values(meta.metafile!.outputs)
  .find(o => Object.keys(o.inputs).some(k => k.endsWith("src/web/app.tsx")))!
const entryInputs = Object.keys(entryOut.inputs)
for (const forbidden of [
  "src/web/effects/sound.ts",
  "src/web/game/search.tsx",
  "src/web/game/retry-preview.tsx",
  "src/web/game/sigil/levels.ts",
  "src/web/game/sigil/relics.ts",
  "src/web/game/sigil/world.ts",
  "src/web/game/sigil/catalogue.ts",
  "src/web/game/sigil/subjects.ts",
]) {
  assert.equal(
    entryInputs.some(k => k.endsWith(forbidden)),
    false,
    `${forbidden} must stay out of initial entry bundle`,
  )
}
console.log("Verified heavy modules deferred from initial entry bundle.")
