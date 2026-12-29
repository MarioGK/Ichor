/** A fixture cache may save building immutable assets. It cannot hide edits or reuse damaged outputs. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bundleWeb } from "../../src/bundle.ts"
import { ensureWebDist, loadFakeLiveBundle, webSourceFingerprint } from "../browser-bundles.ts"

const root = mkdtempSync(join(tmpdir(), "browser-bundle-")), cache = join(root, "cache")
const file = join(root, "src/web/index.html"), saved = process.env.ICHOR_CACHE
const savedTest = process.env.ICHOR_TEST, savedDist = process.env.ICHOR_DIST
const source = (text: string) => {
  writeFileSync(file, "<!doctype html><title>" + text + "</title>")
  utimesSync(file, 100_000, 100_000)
}
try {
  process.env.ICHOR_CACHE = cache
  delete process.env.ICHOR_DIST
  mkdirSync(join(root, "src/web"), { recursive: true })
  assert.equal(await ensureWebDist({ cwd: root }), undefined)
  assert.equal(await ensureWebDist({ env: { ICHOR_DEV: "1" } }), undefined)
  assert.equal(await ensureWebDist({ env: { ICHOR_DIST: root } }), undefined)
  assert.equal(await ensureWebDist({ entry: "other.ts" }), undefined)

  source("first")
  const fp = webSourceFingerprint(root)
  const [a, b] = await Promise.all([loadFakeLiveBundle(root), loadFakeLiveBundle(root)])
  assert.match(await a.get("/index.html")!.text(), /first/)
  assert.match(await b.get("/index.html")!.text(), /first/)
  const dir = join(cache, "ichor-test-fake", fp, "assets")
  const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as { path: string }[]
  const asset = join(dir, String(index.findIndex(x => x.path === "/index.html")))
  assert.match(readFileSync(asset, "utf8"), /first/)
  writeFileSync(asset, "corrupt")
  const repaired = await loadFakeLiveBundle(root)
  assert.match(await repaired.get("/index.html")!.text(), /first/)
  assert.match(readFileSync(asset, "utf8"), /first/)

  source("later")
  assert.notEqual(webSourceFingerprint(root), fp)
  assert.match(await (await loadFakeLiveBundle(root)).get("/index.html")!.text(), /later/)

  // Verify src/bundle.ts ICHOR_TEST=1 verified auto-cache: populates, hits without Bun.build,
  // repairs corrupted assets on disk, and never bypasses fresh:true or non-test callers.
  const webCacheRoot = join(cache, "ichor-web-dist")
  process.env.ICHOR_TEST = "1"
  const built1 = await bundleWeb({ dev: false })
  assert.ok(built1.has("/"), "bundleWeb populated root HTML")
  assert.ok(existsSync(webCacheRoot), "ICHOR_TEST=1 created ichor-web-dist cache")
  const cachedDirs = readdirSync(webCacheRoot).filter(n => /^min-[0-9a-f]{64}$/.test(n))
  assert.equal(cachedDirs.length, 1, "exactly one fingerprinted dist cache directory")
  const cachedDir = join(webCacheRoot, cachedDirs[0]!)

  // Hit must not invoke Bun.build.
  const origBuild = Bun.build
  Bun.build = (async () => { throw new Error("Verified ichor-web-dist cache was needlessly rebuilt") }) as typeof Bun.build
  try {
    const built2 = await bundleWeb({ dev: false })
    assert.equal(built2.size, built1.size, "cached bundle has identical asset count")
    assert.ok(built2.get("/")?.etag === built1.get("/")?.etag, "cached bundle preserves ETag")
  } finally {
    Bun.build = origBuild
  }

  // Corrupting a cached asset on disk must fail integrity verification and trigger automatic rebuild & repair.
  const cachedIndex = join(cachedDir, "index.html")
  const origHtml = readFileSync(cachedIndex, "utf8")
  writeFileSync(cachedIndex, "X".repeat(origHtml.length))
  let rebuiltOnCorrupt = 0
  Bun.build = (async (...args: Parameters<typeof Bun.build>) => {
    rebuiltOnCorrupt++
    return origBuild(...args)
  }) as typeof Bun.build
  try {
    const built3 = await bundleWeb({ dev: false })
    assert.ok(rebuiltOnCorrupt >= 1, "corrupted cached asset must trigger rebuild")
    assert.equal(await built3.get("/")!.body.text(), origHtml, "rebuilt output matches original HTML")
    assert.equal(readFileSync(cachedIndex, "utf8"), origHtml, "corrupted disk asset was repaired")
  } finally {
    Bun.build = origBuild
  }

  // fresh:true and non-test runs must always invoke Bun.build directly.
  let freshBuilds = 0
  Bun.build = (async (...args: Parameters<typeof Bun.build>) => {
    freshBuilds++
    return origBuild(...args)
  }) as typeof Bun.build
  try {
    await bundleWeb({ dev: false, fresh: true })
    assert.ok(freshBuilds >= 1, "fresh:true must bypass ICHOR_TEST cache")
    delete process.env.ICHOR_TEST
    const beforeNonTest = freshBuilds
    await bundleWeb({ dev: false })
    assert.ok(freshBuilds > beforeNonTest, "non-test bundleWeb must not use ICHOR_TEST auto-cache")
  } finally {
    Bun.build = origBuild
  }

  console.log("Browser assets survived concurrent cold starts, corrupt output, same-size/same-time source changes, and verified ICHOR_TEST bundle caching.")
} finally {
  if (saved === undefined) delete process.env.ICHOR_CACHE
  else process.env.ICHOR_CACHE = saved
  if (savedTest === undefined) delete process.env.ICHOR_TEST
  else process.env.ICHOR_TEST = savedTest
  if (savedDist === undefined) delete process.env.ICHOR_DIST
  else process.env.ICHOR_DIST = savedDist
  rmSync(root, { recursive: true, force: true })
}
