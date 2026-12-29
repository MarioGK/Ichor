import type { BunPlugin } from "bun"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DIFF_LANGUAGES, DIFF_WORKER_PREFIX, DIFF_WORKER_URL } from "./web/diff-langs.ts"
import { precompress } from "./http-compress.ts"

export { DIFF_WORKER_PREFIX, DIFF_WORKER_URL }

export type BundledFile = {
  body: Blob
  cache: string
  type?: string
  lazyChunk?: string
  etag?: string
  br?: Uint8Array
  gz?: Uint8Array
  rawBytes?: Uint8Array
}

function builtContentType(path: string, type: string): string {
  if (type && type !== "application/octet-stream") return type
  if (path.endsWith(".js") || path.endsWith(".mjs")) return "text/javascript;charset=utf-8"
  if (path.endsWith(".css")) return "text/css;charset=utf-8"
  if (path.endsWith(".html")) return "text/html;charset=utf-8"
  if (path.endsWith(".svg")) return "image/svg+xml"
  if (path.endsWith(".wasm")) return "application/wasm"
  return type || "application/octet-stream"
}

export type BundleOptions = {
  dev?: boolean
  entry?: string
  minify?: boolean
  distDir?: string
  fresh?: boolean
}

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const DEFAULT_ENTRY = fileURLToPath(new URL("./web/index.html", import.meta.url))
const DEFAULT_DIST = join(ROOT, ".dist")
const WORKER_ENTRY = resolve(ROOT, "node_modules/@pierre/diffs/dist/worker/worker.js")

const NO_CACHE = "no-cache"
const IMMUTABLE = "public, max-age=31536000, immutable"

type WorkerManifest = {
  files: Array<{
    urlPath: string
    file: string
    type: string
    isEntry: boolean
    etag?: string
    brFile?: string
    gzFile?: string
  }>
}

type DistManifest = {
  version: string
  minify: boolean
  fingerprint: string
  inputs?: string[]
  integrity?: string
  files: Array<{
    urlPath: string
    file: string
    cache: string
    type: string
    size?: number
    isLazyChunk?: boolean
    etag?: string
    brFile?: string
    gzFile?: string
  }>
}

type TestCachePointer = {
  dir: string
  fingerprint: string
  inputs: string[]
}

const fileHashes = new Map<string, { stamp: string; hash: string }>()

const urlToDiskRel = (urlPath: string) => urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "")

function cacheRoot(): string {
  return resolve(process.env.ICHOR_CACHE || join(ROOT, ".cache"))
}

function diffWorkerCacheDir(dev: boolean, minify: boolean): string {
  const h = new Bun.CryptoHasher("sha256")
  const lockPath = join(ROOT, "bun.lock")
  if (existsSync(lockPath)) h.update(readFileSync(lockPath))
  else {
    const pkgPath = join(ROOT, "package.json")
    if (existsSync(pkgPath)) h.update(readFileSync(pkgPath))
  }
  const langsPath = join(ROOT, "src/web/diff-langs.ts")
  if (existsSync(langsPath)) h.update(readFileSync(langsPath))
  const hash = h.digest("hex")
  const variant = !dev && minify ? "prod" : `${dev ? "dev" : "prod"}-${minify ? "min" : "raw"}`
  return join(cacheRoot(), variant === "prod" ? `diff-worker-${hash}` : `diff-worker-${hash}-${variant}`)
}

function loadDiffWorkerCache(dir: string, dev: boolean): Map<string, BundledFile> | undefined {
  const manifestPath = join(dir, "manifest.json")
  if (!existsSync(manifestPath)) return undefined
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as WorkerManifest
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) return undefined
    const files = new Map<string, BundledFile>()
    for (const entry of manifest.files) {
      const diskPath = join(dir, entry.file)
      const st = statSync(diskPath)
      if (!st.isFile() || st.size === 0) return undefined
      let etag = entry.etag
      let br: Uint8Array | undefined
      let gz: Uint8Array | undefined
      if (!dev) {
        if (entry.brFile) {
          const brPath = join(dir, entry.brFile)
          if (existsSync(brPath)) br = new Uint8Array(readFileSync(brPath))
        }
        if (entry.gzFile) {
          const gzPath = join(dir, entry.gzFile)
          if (existsSync(gzPath)) gz = new Uint8Array(readFileSync(gzPath))
        }
        if (!etag) {
          const raw = new Uint8Array(readFileSync(diskPath))
          const pc = precompress(raw, entry.type)
          etag = pc.etag
          br = pc.br
          gz = pc.gz
        }
      }
      files.set(entry.urlPath, {
        body: Bun.file(diskPath),
        cache: dev || entry.isEntry ? NO_CACHE : IMMUTABLE,
        type: entry.type,
        ...(etag ? { etag } : {}),
        ...(br ? { br } : {}),
        ...(gz ? { gz } : {}),
      })
    }
    return files
  } catch {
    return undefined
  }
}

async function saveDiffWorkerCache(
  dir: string,
  entries: Array<{ urlPath: string; file: string; type: string; isEntry: boolean; bytes: Uint8Array; etag?: string; br?: Uint8Array; gz?: Uint8Array }>,
): Promise<void> {
  const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`
  try {
    mkdirSync(tmp, { recursive: true })
    const manifest: WorkerManifest = { files: [] }
    for (const entry of entries) {
      const dest = join(tmp, entry.file)
      mkdirSync(dirname(dest), { recursive: true })
      await Bun.write(dest, entry.bytes)
      let brFile: string | undefined
      let gzFile: string | undefined
      if (entry.br) {
        brFile = `${entry.file}.br`
        await Bun.write(join(tmp, brFile), entry.br)
      }
      if (entry.gz) {
        gzFile = `${entry.file}.gz`
        await Bun.write(join(tmp, gzFile), entry.gz)
      }
      manifest.files.push({
        urlPath: entry.urlPath,
        file: entry.file,
        type: entry.type,
        isEntry: entry.isEntry,
        ...(entry.etag ? { etag: entry.etag } : {}),
        ...(brFile ? { brFile } : {}),
        ...(gzFile ? { gzFile } : {}),
      })
    }
    writeFileSync(join(tmp, "manifest.json"), JSON.stringify(manifest))
    try {
      renameSync(tmp, dir)
    } catch {
      if (!existsSync(join(dir, "manifest.json"))) {
        rmSync(dir, { recursive: true, force: true })
        renameSync(tmp, dir)
      }
    }
  } catch {
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

function extractMetaInputs(metafile: { inputs?: Record<string, unknown> } | undefined): string[] {
  if (!metafile?.inputs) return []
  const out = new Set<string>()
  for (const raw of Object.keys(metafile.inputs)) {
    const clean = raw.replace(/^[^:]+:/, "")
    const full = resolve(ROOT, clean)
    const rel = relative(ROOT, full).replaceAll("\\", "/")
    if (!rel || rel.startsWith("..") || rel.startsWith("node_modules/")) continue
    if (existsSync(full)) out.add(rel)
  }
  return [...out].sort()
}

function hashFile(full: string): string {
  try {
    const st = statSync(full, { bigint: true })
    if (!st.isFile()) return "missing"
    const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
    let cached = fileHashes.get(full)
    if (cached?.stamp !== stamp) {
      cached = { stamp, hash: new Bun.CryptoHasher("sha256").update(readFileSync(full)).digest("hex") }
      fileHashes.set(full, cached)
    }
    return cached.hash
  } catch {
    return "missing"
  }
}

function sourceFingerprint(extraInputs: readonly string[] = []): string {
  const h = new Bun.CryptoHasher("sha256")
  h.update(JSON.stringify([Bun.version, Bun.revision, process.platform, process.arch, process.env.ICHOR_VERSION ?? ""]))
  const tracked = new Set<string>()
  const addPath = (full: string) => {
    const rel = relative(ROOT, full).replaceAll("\\", "/")
    if (rel && !rel.startsWith("..")) tracked.add(rel)
  }
  for (const top of ["bun.lock", "bun.lockb", "bunfig.toml", "package.json", "tsconfig.json", "src/bundle.ts", "src/http-compress.ts"]) {
    const full = join(ROOT, top)
    if (existsSync(full)) addPath(full)
  }
  const walk = (dir: string) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.isFile()) addPath(full)
    }
  }
  walk(join(ROOT, extraInputs.length ? "src/web" : "src"))
  if (existsSync(join(ROOT, "vendor"))) walk(join(ROOT, "vendor"))
  for (const rel of extraInputs) {
    if (typeof rel !== "string" || !rel || rel.startsWith("..") || relative(ROOT, resolve(ROOT, rel)).replaceAll("\\", "/") !== rel) throw Error("Invalid bundle input")
    tracked.add(rel)
  }
  for (const rel of [...tracked].sort()) {
    h.update(rel).update("\0").update(hashFile(join(ROOT, rel))).update("\n")
  }
  return h.digest("hex")
}

async function loadDistBundle(
  distDir: string,
  minify: boolean,
  expectedFingerprint?: string,
  verifyIntegrity = false,
): Promise<Map<string, BundledFile> | undefined> {
  const manifestPath = join(distDir, "manifest.json")
  if (!existsSync(manifestPath)) return undefined
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as DistManifest
    if (manifest.minify !== minify || !Array.isArray(manifest.files) || manifest.files.length === 0) return undefined
    const currentVersion = process.env.ICHOR_VERSION ?? ""
    if (manifest.version && currentVersion && manifest.version !== currentVersion) return undefined
    const inputs = Array.isArray(manifest.inputs) ? manifest.inputs.filter((x): x is string => typeof x === "string") : []
    if (manifest.fingerprint !== (expectedFingerprint ?? sourceFingerprint(inputs))) return undefined
    if (verifyIntegrity && (typeof manifest.integrity !== "string" || !/^[0-9a-f]{64}$/.test(manifest.integrity))) return undefined

    const files = new Map<string, BundledFile>()
    const lazyLoads: Promise<void>[] = []
    const integrityHash = verifyIntegrity ? new Bun.CryptoHasher("sha256") : undefined
    for (const entry of manifest.files) {
      const diskPath = join(distDir, entry.file)
      const st = statSync(diskPath)
      if (!st.isFile() || st.size === 0) return undefined
      if (entry.size !== undefined && st.size !== entry.size) return undefined
      let br: Uint8Array | undefined
      let gz: Uint8Array | undefined
      if (entry.brFile) {
        const brPath = join(distDir, entry.brFile)
        if (!existsSync(brPath)) { if (verifyIntegrity) return undefined }
        else br = new Uint8Array(readFileSync(brPath))
      }
      if (entry.gzFile) {
        const gzPath = join(distDir, entry.gzFile)
        if (!existsSync(gzPath)) { if (verifyIntegrity) return undefined }
        else gz = new Uint8Array(readFileSync(gzPath))
      }
      if (integrityHash) {
        const raw = new Uint8Array(readFileSync(diskPath))
        integrityHash.update(entry.urlPath).update("\0").update(entry.file).update("\0").update(raw).update("\0")
        if (br) integrityHash.update(br)
        integrityHash.update("\0")
        if (gz) integrityHash.update(gz)
        integrityHash.update("\n")
      }
      const file: BundledFile = {
        body: Bun.file(diskPath),
        cache: entry.cache,
        type: entry.type,
        ...(entry.etag ? { etag: entry.etag } : {}),
        ...(br ? { br } : {}),
        ...(gz ? { gz } : {}),
      }
      files.set(entry.urlPath, file)
      if (entry.isLazyChunk) {
        lazyLoads.push(Bun.file(diskPath).text().then(text => { file.lazyChunk = text }))
      }
    }
    if (integrityHash && integrityHash.digest("hex") !== manifest.integrity) return undefined
    await Promise.all(lazyLoads)
    return files
  } catch {
    return undefined
  }
}

async function persistDistBundle(
  target: string,
  built: Map<string, BundledFile>,
  minify: boolean,
  fingerprint: string,
  allowConcurrentRace = false,
  inputs: string[] = [],
): Promise<DistManifest> {
  const parent = dirname(target)
  mkdirSync(parent, { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const old = `${target}.old-${process.pid}-${Date.now()}`
  try {
    mkdirSync(tmp, { recursive: true })
    const manifest: DistManifest = {
      version: process.env.ICHOR_VERSION ?? "",
      minify,
      fingerprint,
      inputs,
      files: [],
    }
    const integrityHash = new Bun.CryptoHasher("sha256")
    const entries = [...built.entries()].sort((a, b) => a[0].localeCompare(b[0]))
    const writes: Promise<void>[] = []
    for (const [urlPath, file] of entries) {
      const rel = urlToDiskRel(urlPath)
      const dest = join(tmp, rel)
      mkdirSync(dirname(dest), { recursive: true })
      const brFile = file.br ? `${rel}.br` : undefined
      const gzFile = file.gz ? `${rel}.gz` : undefined
      const raw = file.rawBytes !== undefined
        ? file.rawBytes
        : file.lazyChunk !== undefined
          ? new TextEncoder().encode(file.lazyChunk)
          : new Uint8Array(await file.body.arrayBuffer())
      integrityHash.update(urlPath).update("\0").update(rel).update("\0").update(raw).update("\0")
      if (file.br) integrityHash.update(file.br)
      integrityHash.update("\0")
      if (file.gz) integrityHash.update(file.gz)
      integrityHash.update("\n")
      writes.push((async () => {
        await Bun.write(dest, raw)
        if (file.br && brFile) await Bun.write(join(tmp, brFile), file.br)
        if (file.gz && gzFile) await Bun.write(join(tmp, gzFile), file.gz)
      })())
      manifest.files.push({
        urlPath,
        file: rel,
        cache: file.cache,
        type: file.type ?? builtContentType(rel, file.body.type),
        size: raw.byteLength,
        ...(file.lazyChunk !== undefined ? { isLazyChunk: true } : {}),
        ...(file.etag ? { etag: file.etag } : {}),
        ...(brFile ? { brFile } : {}),
        ...(gzFile ? { gzFile } : {}),
      })
    }
    manifest.integrity = integrityHash.digest("hex")
    await Promise.all(writes)
    writeFileSync(join(tmp, "manifest.json"), JSON.stringify(manifest))

    if (allowConcurrentRace) {
      try {
        renameSync(tmp, target)
      } catch {
        if (existsSync(target)) {
          try { renameSync(target, old) } catch {}
          try { renameSync(tmp, target) } catch {}
          rmSync(old, { recursive: true, force: true })
        }
      }
    } else {
      if (existsSync(target)) renameSync(target, old)
      try {
        renameSync(tmp, target)
      } catch (e) {
        if (existsSync(old) && !existsSync(target)) renameSync(old, target)
        throw e
      }
      rmSync(old, { recursive: true, force: true })
    }
    return manifest
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

export async function writeWebBundle(distDir?: string, options: BundleOptions = {}): Promise<{ distDir: string; fileCount: number; manifest: DistManifest }> {
  const target = resolve(distDir || options.distDir || process.env.ICHOR_DIST || DEFAULT_DIST)
  const minify = options.minify ?? true
  const built = await bundleWebWithInputs({ ...options, dev: false, minify, distDir: target, fresh: true })
  const fingerprint = sourceFingerprint(built.inputs)
  const manifest = await persistDistBundle(target, built.files, minify, fingerprint, false, built.inputs)
  return { distDir: target, fileCount: manifest.files.length, manifest }
}

function shikiLangsSource(): string {
  const loaders: string[] = []
  const entries: string[] = []
  let i = 0
  for (const [id, aliases] of Object.entries(DIFF_LANGUAGES)) {
    const fn = `l${i++}`
    loaders.push(`const ${fn} = () => import(${JSON.stringify(`@shikijs/langs/${id}`)});`)
    entries.push(`${JSON.stringify(id)}: ${fn}`)
    for (const alias of aliases) entries.push(`${JSON.stringify(alias)}: ${fn}`)
  }
  return `${loaders.join("\n")}\nexport const bundledLanguages = {\n${entries.join(",\n")}\n};\n`
}

const WASM_STUB = [
  `export default undefined;`,
  `export const themes = {};`,
  `export function createOnigurumaEngine() { throw new Error("WebAssembly highlighting is disabled by CSP."); }`,
  `export function codeToTokens() { throw new Error("WebAssembly highlighting is disabled by CSP."); }`,
  `export function isSupportedLanguage() { return false; }`,
  `export function registerLanguages() {}`,
  `export class LiveTokenizer {}`,
].join("\n")

const THEMES_STUB = `export const themes = { getTheme: () => undefined };\n`
const PATCHES_SHIM = `export { createTwoFilesPatch, diffChars, diffWordsWithSpace } from "diff";\n`

function trimDiffsPlugin(forWorker: boolean): BunPlugin {
  const langsModule = forWorker ? `export const bundledLanguages = {};\n` : shikiLangsSource()
  return {
    name: "ichor-trim-diffs",
    setup(build) {
      build.onResolve(
        { filter: /^(@pierre\/highlights(\/.*)?|@pierre\/theming\/themes|@pierre\/patches|shiki\/wasm|shiki\/engine\/oniguruma|shiki\/langs)$/ },
        args => ({ path: args.path, namespace: "ichor-trim" }),
      )
      build.onLoad({ filter: /.*/, namespace: "ichor-trim" }, args => {
        if (args.path === "@pierre/patches") return { contents: PATCHES_SHIM, loader: "js", resolveDir: ROOT }
        if (args.path === "@pierre/theming/themes") return { contents: THEMES_STUB, loader: "js", resolveDir: ROOT }
        if (args.path === "shiki/langs") return { contents: langsModule, loader: "js", resolveDir: ROOT }
        return { contents: WASM_STUB, loader: "js", resolveDir: ROOT }
      })
    },
  }
}

function failIfBroken(what: string, result: Awaited<ReturnType<typeof Bun.build>>) {
  if (result.success) return
  const msg = result.logs.map(l => l.message || String(l)).join("\n")
  throw new Error(`Failed to bundle ${what}:\n${msg}`)
}

export async function bundleWeb(options: BundleOptions = {}): Promise<Map<string, BundledFile>> {
  return (await bundleWebWithInputs(options)).files
}

async function bundleWebWithInputs(options: BundleOptions = {}): Promise<{ files: Map<string, BundledFile>; inputs: string[] }> {
  const dev = !!options.dev
  const minify = options.minify ?? !dev
  const entry = options.entry ? resolve(options.entry) : DEFAULT_ENTRY
  const isDefaultEntry = entry === DEFAULT_ENTRY
  const distDir = resolve(options.distDir || process.env.ICHOR_DIST || DEFAULT_DIST)

  if (!dev && isDefaultEntry && !options.fresh) {
    const cached = await loadDistBundle(distDir, minify)
    if (cached) return { files: cached, inputs: [] }
  }

  const useTestCache = process.env.ICHOR_TEST === "1" && !dev && isDefaultEntry && !options.fresh && !options.distDir && !process.env.ICHOR_DIST
  const testCacheBase = useTestCache ? join(cacheRoot(), "ichor-web-dist") : undefined
  const modeTag = minify ? "min" : "raw"
  const pointerFile = testCacheBase ? join(testCacheBase, `${modeTag}-latest.json`) : undefined
  if (testCacheBase && pointerFile && existsSync(pointerFile)) {
    try {
      const ptr = JSON.parse(readFileSync(pointerFile, "utf8")) as TestCachePointer
      if (ptr && typeof ptr.fingerprint === "string" && /^[0-9a-f]{64}$/.test(ptr.fingerprint) && ptr.dir === `${modeTag}-${ptr.fingerprint}` && Array.isArray(ptr.inputs)) {
        const currentFp = sourceFingerprint(ptr.inputs)
        if (currentFp === ptr.fingerprint) {
          const cached = await loadDistBundle(join(testCacheBase, ptr.dir), minify, currentFp, true)
          if (cached) return { files: cached, inputs: ptr.inputs }
        }
      }
    } catch {}
  }

  const files = new Map<string, BundledFile>()
  let inputs: string[] = []
  const define = { "process.env.NODE_ENV": dev ? '"development"' : '"production"' }

  if (!dev) {
    const page = await Bun.build({
      entrypoints: [entry],
      splitting: true,
      minify,
      publicPath: "/",
      metafile: true,
      define,
      plugins: [trimDiffsPlugin(false)],
    })
    failIfBroken("page", page)
    inputs = extractMetaInputs(page.metafile as { inputs?: Record<string, unknown> } | undefined)
    for (const o of page.outputs) {
      const path = o.path.startsWith("./") ? o.path.slice(1) : o.path.startsWith("/") ? o.path : `/${o.path}`
      const type = builtContentType(path, o.type)
      const rawBytes = new Uint8Array(await o.arrayBuffer())
      const pc = precompress(rawBytes, type)
      if (path.endsWith(".html")) {
        files.set("/", {
          body: new Blob([rawBytes], { type }),
          cache: NO_CACHE,
          type,
          rawBytes,
          etag: pc.etag,
          ...(pc.br ? { br: pc.br } : {}),
          ...(pc.gz ? { gz: pc.gz } : {}),
        })
      } else {
        files.set(path, {
          body: new Blob([rawBytes], { type }),
          cache: IMMUTABLE,
          type,
          rawBytes,
          etag: pc.etag,
          ...(pc.br ? { br: pc.br } : {}),
          ...(pc.gz ? { gz: pc.gz } : {}),
          ...(o.kind === "chunk" && path.endsWith(".js") ? { lazyChunk: new TextDecoder().decode(rawBytes) } : {}),
        })
      }
    }
  }

  const workerCache = diffWorkerCacheDir(dev, minify)
  const cachedWorker = loadDiffWorkerCache(workerCache, dev)
  if (cachedWorker) {
    for (const [path, file] of cachedWorker) files.set(path, file)
  } else {
    const worker = await Bun.build({
      entrypoints: [WORKER_ENTRY],
      target: "browser",
      format: "esm",
      splitting: true,
      minify,
      publicPath: DIFF_WORKER_PREFIX,
      naming: {
        entry: "worker.js",
        chunk: "chunk-[hash].[ext]",
        asset: "[name]-[hash].[ext]",
      },
      define,
      plugins: [trimDiffsPlugin(true)],
    })
    failIfBroken("diff worker", worker)
    const toCache: Array<{ urlPath: string; file: string; type: string; isEntry: boolean; bytes: Uint8Array; etag?: string; br?: Uint8Array; gz?: Uint8Array }> = []
    for (const o of worker.outputs) {
      const rel = o.path.replace(/^\.\/?/, "")
      const path = `${DIFF_WORKER_PREFIX}${rel}`
      const isEntry = path === DIFF_WORKER_URL
      const type = builtContentType(path, o.type)
      const bytes = new Uint8Array(await o.arrayBuffer())
      const pc = dev ? undefined : precompress(bytes, type)
      toCache.push({
        urlPath: path,
        file: rel,
        type,
        isEntry,
        bytes,
        ...(pc ? { etag: pc.etag, br: pc.br, gz: pc.gz } : {}),
      })
      files.set(path, {
        body: new Blob([bytes], { type }),
        cache: dev || isEntry ? NO_CACHE : IMMUTABLE,
        type,
        ...(pc ? { rawBytes: bytes, etag: pc.etag, ...(pc.br ? { br: pc.br } : {}), ...(pc.gz ? { gz: pc.gz } : {}) } : {}),
      })
    }
    await saveDiffWorkerCache(workerCache, toCache)
  }

  if (testCacheBase && pointerFile) {
    const testFp = sourceFingerprint(inputs)
    const dirName = `${modeTag}-${testFp}`
    const testCacheDir = join(testCacheBase, dirName)
    try {
      await persistDistBundle(testCacheDir, files, minify, testFp, true, inputs)
      if (sourceFingerprint(inputs) === testFp) {
        const tmpPtr = `${pointerFile}.${process.pid}.${Date.now()}`
        writeFileSync(tmpPtr, JSON.stringify({ dir: dirName, fingerprint: testFp, inputs } satisfies TestCachePointer))
        renameSync(tmpPtr, pointerFile)
      }
      for (const e of readdirSync(testCacheBase, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name === dirName || !/^(?:min|raw)-[0-9a-f]{64}$/.test(e.name)) continue
        const p = join(testCacheBase, e.name)
        try { if (Date.now() - statSync(p).mtimeMs > 3 * 86_400_000) rmSync(p, { recursive: true, force: true }) } catch {}
      }
    } catch {
    }
  }

  return { files, inputs }
}

if (import.meta.main) {
  const distDir = process.argv[2] ? resolve(process.argv[2]) : undefined
  const t0 = performance.now()
  const res = await writeWebBundle(distDir)
  console.log(`Bundled ${res.fileCount} files to ${res.distDir} in ${Math.round(performance.now() - t0)} ms`)
}
