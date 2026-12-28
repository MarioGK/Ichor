/** Standalone test for HTTP compression, ETag/304 negotiation, and bundleWeb precompression. */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import { bundleWeb, writeWebBundle } from "../../src/bundle.ts"
import {
  compressResponse,
  etagMatches,
  isCompressibleType,
  makeEtag,
  pickEncoding,
  precompress,
  servePrecompressed,
} from "../../src/http-compress.ts"

function need(ok: unknown, msg: string): asserts ok { if (!ok) throw new Error(msg) }

// --- 1. isCompressibleType ---
for (const ct of [
  "text/html",
  "text/html; charset=utf-8",
  "text/css",
  "text/plain",
  "text/javascript;charset=utf-8",
  "application/javascript",
  "application/json",
  "application/json; charset=utf-8",
  "application/manifest+json",
  "image/svg+xml",
  "application/xml",
]) {
  need(isCompressibleType(ct), `Expected compressible: ${ct}`)
}
for (const ct of [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/avif",
  "image/gif",
  "font/woff2",
  "audio/wav",
  "audio/mpeg",
  "video/mp4",
  "video/webm",
  "application/zip",
  "application/gzip",
  "application/pdf",
  "application/octet-stream",
]) {
  need(!isCompressibleType(ct), `Expected non-compressible: ${ct}`)
}

// --- 2. pickEncoding ---
need(pickEncoding(null) === null, "Missing header should return null")
need(pickEncoding("") === null, "Empty header should return null")
need(pickEncoding("identity") === null, "identity should return null")
need(pickEncoding("deflate") === null, "deflate-only should return null")
need(pickEncoding("br") === "br", "br should return br")
need(pickEncoding("gzip") === "gzip", "gzip should return gzip")
need(pickEncoding("gzip, deflate, br") === "br", "br should beat gzip on tie")
need(pickEncoding("br;q=0, gzip;q=1") === "gzip", "br;q=0, gzip;q=1 should pick gzip")
need(pickEncoding("br;q=0, gzip;q=0") === null, "both q=0 should return null")
need(pickEncoding("gzip;q=0.8, br;q=0.5") === "gzip", "higher q should win")
need(pickEncoding("gzip;q=0.8, br;q=0.8") === "br", "tie q should prefer br")
need(pickEncoding("*;q=0.5, br;q=0") === "gzip", "wildcard allows gzip when br is q=0")

// --- 3. makeEtag & etagMatches ---
const sampleText = "Ichor HTTP compression test payload. ".repeat(60)
const sampleBytes = new TextEncoder().encode(sampleText)
const tag = makeEtag(sampleBytes)
need(/^"[0-9a-f]{24}"$/.test(tag), `Unexpected ETag format: ${tag}`)
need(etagMatches(tag, tag), "Exact ETag should match")
need(etagMatches(`W/${tag}`, tag), "Weak client ETag should match strong ETag")
need(etagMatches(`"other", W/${tag}, "third"`, tag), "Comma list with weak match should match")
need(etagMatches("*", tag), "Wildcard * should match")
need(!etagMatches(`"different"`, tag), "Different ETag should not match")
need(!etagMatches(null, tag), "Null If-None-Match should not match")

// --- 4. precompress & servePrecompressed ---
const pc = precompress(sampleBytes, "application/javascript; charset=utf-8")
need(pc.etag === tag, "precompress etag mismatch")
need(pc.br && pc.br.byteLength < sampleBytes.byteLength, "br should compress repetitive JS")
need(pc.gz && pc.gz.byteLength < sampleBytes.byteLength, "gz should compress repetitive JS")

// Skip compression for PNG, woff2, and small (<256 B) bodies
const bigBinary = new Uint8Array(2048).fill(65)
const pngPc = precompress(bigBinary, "image/png")
need(!pngPc.br && !pngPc.gz, "PNG must not be precompressed")
const woffPc = precompress(bigBinary, "font/woff2")
need(!woffPc.br && !woffPc.gz, "woff2 must not be precompressed")
const smallBytes = new TextEncoder().encode("short text")
const smallPc = precompress(smallBytes, "text/plain")
need(!smallPc.br && !smallPc.gz, "Small <256 B body must not be precompressed")

// servePrecompressed: br + merged Vary header
const brRes = servePrecompressed(
  new Request("http://127.0.0.1/", { headers: { "accept-encoding": "gzip, deflate, br" } }),
  {
    raw: sampleBytes,
    type: "application/javascript; charset=utf-8",
    cache: "public, max-age=31536000, immutable",
    etag: pc.etag,
    br: pc.br,
    gz: pc.gz,
    extraHeaders: { vary: "accept" },
  },
)
need(brRes.status === 200, "Expected 200 for br")
need(brRes.headers.get("content-encoding") === "br", "Expected content-encoding: br")
need(brRes.headers.get("vary") === "accept, Accept-Encoding", `Bad merged vary: ${brRes.headers.get("vary")}`)
need(brRes.headers.get("etag") === pc.etag, "Missing etag")
need(brRes.headers.get("content-length") === String(pc.br!.byteLength), "Wrong br content-length")
const brDecoded = brotliDecompressSync(new Uint8Array(await brRes.arrayBuffer())).toString("utf8")
need(brDecoded === sampleText, "br roundtrip mismatch")

// servePrecompressed: gzip
const gzRes = servePrecompressed(
  new Request("http://127.0.0.1/", { headers: { "accept-encoding": "br;q=0, gzip;q=1" } }),
  {
    raw: sampleBytes,
    type: "application/javascript; charset=utf-8",
    cache: "no-cache",
    etag: pc.etag,
    br: pc.br,
    gz: pc.gz,
  },
)
need(gzRes.status === 200 && gzRes.headers.get("content-encoding") === "gzip", "Expected gzip response")
need(gzRes.headers.get("vary") === "Accept-Encoding", "Expected Vary: Accept-Encoding")
need(gzRes.headers.get("content-length") === String(pc.gz!.byteLength), "Wrong gzip content-length")
const gzDecoded = gunzipSync(new Uint8Array(await gzRes.arrayBuffer())).toString("utf8")
need(gzDecoded === sampleText, "gzip roundtrip mismatch")

// servePrecompressed: 304 Not Modified (including W/ and comma list)
for (const inm of [pc.etag, `W/${pc.etag}`, `"abc", W/${pc.etag}, "def"`, "*"]) {
  const notMod = servePrecompressed(
    new Request("http://127.0.0.1/", { headers: { "accept-encoding": "br", "if-none-match": inm } }),
    {
      raw: sampleBytes,
      type: "text/html; charset=utf-8",
      cache: "no-cache",
      etag: pc.etag,
      br: pc.br,
      gz: pc.gz,
      extraHeaders: { vary: "accept" },
    },
  )
  need(notMod.status === 304, `Expected 304 for If-None-Match: ${inm}, got ${notMod.status}`)
  need(notMod.headers.get("etag") === pc.etag, "304 missing etag")
  need(notMod.headers.get("cache-control") === "no-cache", "304 missing cache-control")
  need(notMod.headers.get("vary") === "accept, Accept-Encoding", "304 missing merged vary")
  need((await notMod.arrayBuffer()).byteLength === 0, "304 must have empty body")
}

// servePrecompressed: HEAD keeps headers and sends no body
const headRes = servePrecompressed(
  new Request("http://127.0.0.1/", { method: "HEAD", headers: { "accept-encoding": "br" } }),
  {
    raw: sampleBytes,
    type: "application/javascript",
    cache: "public, max-age=31536000, immutable",
    etag: pc.etag,
    br: pc.br,
    gz: pc.gz,
  },
)
need(headRes.status === 200, "HEAD should return 200")
need(headRes.headers.get("content-encoding") === "br", "HEAD should keep content-encoding")
need(headRes.headers.get("content-length") === String(pc.br!.byteLength), "HEAD should keep content-length")
need((await headRes.arrayBuffer()).byteLength === 0, "HEAD must have empty body")

// --- 5. compressResponse ---
const bigJson = JSON.stringify({ items: Array.from({ length: 80 }, (_, i) => ({ id: i, title: `Quest item ${i} with repeated descriptive text` })) })

const dynBr = await compressResponse(
  new Request("http://127.0.0.1/changes", { headers: { "accept-encoding": "br, gzip" } }),
  new Response(bigJson, {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store", "x-test": "1" },
  }),
)
need(dynBr.headers.get("content-encoding") === "br", "Dynamic JSON should use br")
need(dynBr.headers.get("x-test") === "1", "Dynamic compression must preserve custom headers")
need(dynBr.headers.get("cache-control") === "no-store", "Dynamic compression must preserve cache-control")
need(dynBr.headers.get("vary") === "Accept-Encoding", "Dynamic compression must set Vary: Accept-Encoding")
const dynBrBuf = new Uint8Array(await dynBr.arrayBuffer())
need(dynBrBuf.byteLength < Buffer.byteLength(bigJson), "Dynamic br should be smaller")
need(brotliDecompressSync(dynBrBuf).toString("utf8") === bigJson, "Dynamic br roundtrip mismatch")

const dynGz = await compressResponse(
  new Request("http://127.0.0.1/changes", { headers: { "accept-encoding": "gzip" } }),
  new Response(bigJson, { status: 200, headers: { "content-type": "application/json" } }),
)
need(dynGz.headers.get("content-encoding") === "gzip", "Dynamic JSON should use gzip")
const dynGzBuf = new Uint8Array(await dynGz.arrayBuffer())
need(gunzipSync(dynGzBuf).toString("utf8") === bigJson, "Dynamic gzip roundtrip mismatch")

// Skip SSE, 206, HEAD, Range, small bodies
const sseIn = new Response("data: " + "hello ".repeat(100) + "\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
need((await compressResponse(new Request("http://127.0.0.1/ev", { headers: { "accept-encoding": "br" } }), sseIn)).headers.get("content-encoding") === null, "SSE must not be compressed")

const partialIn = new Response(bigJson, { status: 206, headers: { "content-type": "application/json" } })
need((await compressResponse(new Request("http://127.0.0.1/p", { headers: { "accept-encoding": "br" } }), partialIn)).headers.get("content-encoding") === null, "206 must not be compressed")

const headIn = new Response(null, { status: 200, headers: { "content-type": "application/json" } })
need((await compressResponse(new Request("http://127.0.0.1/h", { method: "HEAD", headers: { "accept-encoding": "br" } }), headIn)).headers.get("content-encoding") === null, "HEAD must not be compressed")

const rangeIn = new Response(bigJson, { status: 200, headers: { "content-type": "application/json" } })
need((await compressResponse(new Request("http://127.0.0.1/r", { headers: { "accept-encoding": "br", range: "bytes=0-100" } }), rangeIn)).headers.get("content-encoding") === null, "Range request must not be compressed")

const tinyIn = new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
need((await compressResponse(new Request("http://127.0.0.1/t", { headers: { "accept-encoding": "br" } }), tinyIn)).headers.get("content-encoding") === null, "Small JSON <256 B must not be compressed")

// --- 6. bundleWeb({ dev: false, fresh: true }) + writeWebBundle/loadDistBundle ---
const prodFiles = await bundleWeb({ dev: false, fresh: true })
let entryPath = ""
let entryRaw = 0
let entryBr = 0
let entryGz = 0
for (const [path, file] of prodFiles) {
  if (path.endsWith(".js") && !path.includes("worker") && file.rawBytes && file.rawBytes.byteLength > entryRaw) {
    entryPath = path
    entryRaw = file.rawBytes.byteLength
    entryBr = file.br?.byteLength ?? 0
    entryGz = file.gz?.byteLength ?? 0
    need(Boolean(file.etag), `Missing etag on ${path}`)
    need(Boolean(file.br), `Missing br on ${path}`)
    need(Boolean(file.gz), `Missing gz on ${path}`)
  }
}
need(entryRaw > 0 && entryBr > 0 && entryGz > 0, "Could not find bundled JS entry with br/gz")
const ratio = entryRaw / entryBr
need(ratio > 3.5, `Expected >3.5x br reduction on ${entryPath}, got ${ratio.toFixed(2)}x (${entryRaw} -> ${entryBr})`)

// Verify writeWebBundle persists .br/.gz/etag and loadDistBundle reads them back, plus backwards-compatibility with legacy manifest.json
const tmpDist = mkdtempSync(join(tmpdir(), "ichor-dist-test-"))
try {
  const written = await writeWebBundle(tmpDist)
  need(written.fileCount > 0, "writeWebBundle produced 0 files")
  const loaded = await bundleWeb({ dev: false, distDir: tmpDist })
  const writtenEntry = written.manifest.files
    .filter(f => f.urlPath.endsWith(".js") && !f.urlPath.includes("worker"))
    .sort((a, b) => (loaded.get(b.urlPath)?.body.size ?? 0) - (loaded.get(a.urlPath)?.body.size ?? 0))[0]
  need(Boolean(writtenEntry?.etag && writtenEntry.brFile && writtenEntry.gzFile), "writeWebBundle manifest missing etag/brFile/gzFile")
  const reloadedEntry = loaded.get(writtenEntry!.urlPath)
  need(reloadedEntry?.etag && reloadedEntry.br && reloadedEntry.gz, `loadDistBundle missing precompressed fields for ${writtenEntry?.urlPath}`)
  need(reloadedEntry.etag === writtenEntry!.etag, "Reloaded etag mismatch")
  need(reloadedEntry.br.byteLength < reloadedEntry.body.size, "Reloaded br not smaller than raw")
  need(reloadedEntry.gz.byteLength < reloadedEntry.body.size, "Reloaded gz not smaller than raw")

  // Simulate old manifest without etag/brFile/gzFile
  const manifestPath = join(tmpDist, "manifest.json")
  const legacy = JSON.parse(readFileSync(manifestPath, "utf8"))
  legacy.files = legacy.files.map((f: Record<string, unknown>) => {
    const copy = { ...f }
    delete copy.etag
    delete copy.brFile
    delete copy.gzFile
    return copy
  })
  writeFileSync(manifestPath, JSON.stringify(legacy))
  const legacyLoaded = await bundleWeb({ dev: false, distDir: tmpDist })
  need(legacyLoaded.size === written.fileCount, "Legacy manifest failed to load")
  need(legacyLoaded.get("/") !== undefined, "Legacy manifest missing /")
} finally {
  rmSync(tmpDist, { recursive: true, force: true })
}

console.log(
  `http-compress ok: ${entryPath} raw=${entryRaw}B br=${entryBr}B (${ratio.toFixed(2)}x) gz=${entryGz}B (${(entryRaw / entryGz).toFixed(2)}x)`,
)
