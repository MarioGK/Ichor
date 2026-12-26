/** Bundles Ichor's web page and the @pierre/diffs syntax worker for production and development. */
import type { BunPlugin } from "bun"
import tailwind from "bun-plugin-tailwind"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { DIFF_LANGUAGES, DIFF_WORKER_PREFIX, DIFF_WORKER_URL } from "./web/diff-langs.ts"

export { DIFF_WORKER_PREFIX, DIFF_WORKER_URL }

export type BundledFile = { body: Blob; cache: string; type?: string; lazyChunk?: string }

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
  /** In development Bun serves the page with hot reload, so only the worker is bundled. */
  dev?: boolean
  /** HTML entry to bundle in production. Defaults to src/web/index.html. */
  entry?: string
  /** Whether to minify outputs. Defaults to !dev. */
  minify?: boolean
  /** Directory for a persisted production web bundle. Defaults to ICHOR_DIST or <repo>/.dist. */
  distDir?: string
  /** Skip reading from distDir and force a fresh build. */
  fresh?: boolean
}

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const DEFAULT_ENTRY = fileURLToPath(new URL("./web/index.html", import.meta.url))
const DEFAULT_DIST = join(ROOT, ".dist")
const WORKER_ENTRY = resolve(ROOT, "node_modules/@pierre/diffs/dist/worker/worker.js")

const NO_CACHE = "no-cache"
const IMMUTABLE = "public, max-age=31536000, immutable"

type WorkerManifest = {
  files: Array<{ urlPath: string; file: string; type: string; isEntry: boolean }>
}

type DistManifest = {
  version: string
  minify: boolean
  fingerprint: string
  files: Array<{ urlPath: string; file: string; cache: string; type: string; isLazyChunk?: boolean }>
}

const urlToDiskRel = (urlPath: string) => urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "")

function cacheRoot(): string {
  return resolve(process.env.ICHOR_CACHE || join(ROOT, ".cache"))
}

function diffWorkerCacheDir(dev: boolean, minify: boolean): string {
  const h = createHash("sha256")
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
      files.set(entry.urlPath, {
        body: Bun.file(diskPath),
        cache: dev || entry.isEntry ? NO_CACHE : IMMUTABLE,
        type: entry.type,
      })
    }
    return files
  } catch {
    return undefined
  }
}

async function saveDiffWorkerCache(dir: string, entries: Array<{ urlPath: string; file: string; type: string; isEntry: boolean; bytes: Uint8Array }>): Promise<void> {
  const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`
  try {
    mkdirSync(tmp, { recursive: true })
    const manifest: WorkerManifest = { files: [] }
    for (const entry of entries) {
      const dest = join(tmp, entry.file)
      mkdirSync(dirname(dest), { recursive: true })
      await Bun.write(dest, entry.bytes)
      manifest.files.push({ urlPath: entry.urlPath, file: entry.file, type: entry.type, isEntry: entry.isEntry })
    }
    writeFileSync(join(tmp, "manifest.json"), JSON.stringify(manifest))
    try {
      renameSync(tmp, dir)
    } catch {
      // Another process populated the cache concurrently.
      if (!existsSync(join(dir, "manifest.json"))) {
        rmSync(dir, { recursive: true, force: true })
        renameSync(tmp, dir)
      }
    }
  } catch {
    // Cache write failure is non-fatal; the in-memory bundle is still valid.
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

function sourceFingerprint(): string {
  const h = createHash("sha256")
  const rows: string[] = []
  const addFile = (full: string) => {
    try {
      const st = statSync(full)
      if (st.isFile()) rows.push(`${relative(ROOT, full)}\0${st.size}\0${Math.trunc(st.mtimeMs)}\n`)
    } catch {}
  }
  addFile(join(ROOT, "bun.lock"))
  addFile(join(ROOT, "package.json"))
  addFile(join(ROOT, "tsconfig.json"))
  const walk = (dir: string) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.isFile()) {
        try {
          const st = statSync(full)
          rows.push(`${relative(ROOT, full)}\0${st.size}\0${Math.trunc(st.mtimeMs)}\n`)
        } catch {}
      }
    }
  }
  walk(join(ROOT, "src"))
  rows.sort()
  for (const r of rows) h.update(r)
  return h.digest("hex")
}

async function loadDistBundle(distDir: string, minify: boolean): Promise<Map<string, BundledFile> | undefined> {
  const manifestPath = join(distDir, "manifest.json")
  if (!existsSync(manifestPath)) return undefined
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as DistManifest
    if (manifest.minify !== minify || !Array.isArray(manifest.files) || manifest.files.length === 0) return undefined
    const currentVersion = process.env.ICHOR_VERSION ?? ""
    if (manifest.version && currentVersion && manifest.version !== currentVersion) return undefined
    if (manifest.fingerprint !== sourceFingerprint()) return undefined

    const files = new Map<string, BundledFile>()
    const lazyLoads: Promise<void>[] = []
    for (const entry of manifest.files) {
      const diskPath = join(distDir, entry.file)
      const st = statSync(diskPath)
      if (!st.isFile() || st.size === 0) return undefined
      const file: BundledFile = {
        body: Bun.file(diskPath),
        cache: entry.cache,
        type: entry.type,
      }
      files.set(entry.urlPath, file)
      if (entry.isLazyChunk) {
        lazyLoads.push(Bun.file(diskPath).text().then(text => { file.lazyChunk = text }))
      }
    }
    await Promise.all(lazyLoads)
    return files
  } catch {
    return undefined
  }
}

/**
 * Bundles the production web app + diff worker and writes them atomically to `distDir`
 * so subsequent `bundleWeb({ dev: false })` calls (e.g., `deploy/starts.ts` and `src/main.ts`)
 * load straight from disk without re-running `Bun.build()`.
 */
export async function writeWebBundle(distDir?: string, options: BundleOptions = {}): Promise<{ distDir: string; fileCount: number; manifest: DistManifest }> {
  const target = resolve(distDir || options.distDir || process.env.ICHOR_DIST || DEFAULT_DIST)
  const minify = options.minify ?? true
  const fingerprint = sourceFingerprint()
  const built = await bundleWeb({ ...options, dev: false, minify, distDir: target, fresh: true })

  const parent = dirname(target)
  mkdirSync(parent, { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`
  const old = `${target}.old-${process.pid}-${Date.now()}`
  try {
    mkdirSync(tmp, { recursive: true })
    const manifest: DistManifest = {
      version: process.env.ICHOR_VERSION ?? "",
      minify,
      fingerprint,
      files: [],
    }
    const writes: Promise<void>[] = []
    for (const [urlPath, file] of built) {
      const rel = urlToDiskRel(urlPath)
      const dest = join(tmp, rel)
      mkdirSync(dirname(dest), { recursive: true })
      writes.push((async () => {
        if (file.lazyChunk !== undefined) await Bun.write(dest, file.lazyChunk)
        else await Bun.write(dest, new Uint8Array(await file.body.arrayBuffer()))
      })())
      manifest.files.push({
        urlPath,
        file: rel,
        cache: file.cache,
        type: file.type ?? builtContentType(rel, file.body.type),
        ...(file.lazyChunk !== undefined ? { isLazyChunk: true } : {}),
      })
    }
    await Promise.all(writes)
    writeFileSync(join(tmp, "manifest.json"), JSON.stringify(manifest))

    if (existsSync(target)) renameSync(target, old)
    try {
      renameSync(tmp, target)
    } catch (e) {
      if (existsSync(old) && !existsSync(target)) renameSync(old, target)
      throw e
    }
    rmSync(old, { recursive: true, force: true })
    return { distDir: target, fileCount: manifest.files.length, manifest }
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true })
    throw e
  }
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

/**
 * Omits unused WebAssembly modules (@pierre/highlights, shiki/wasm, shiki/engine/oniguruma,
 * @pierre/patches -> pure JS diff), unused bundled themes, and unused Shiki languages.
 * The worker never resolves languages itself (the main thread resolves and sends them),
 * so its build drops shiki/langs altogether.
 */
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

/**
 * Bundles Ichor's page (production only) and the same-origin @pierre/diffs module worker
 * (production and development). Returns a Map of URL path -> { body, cache } ready for src/main.ts.
 */
export async function bundleWeb(options: BundleOptions = {}): Promise<Map<string, BundledFile>> {
  const dev = !!options.dev
  const minify = options.minify ?? !dev
  const entry = options.entry ? resolve(options.entry) : DEFAULT_ENTRY
  const isDefaultEntry = entry === DEFAULT_ENTRY
  const distDir = resolve(options.distDir || process.env.ICHOR_DIST || DEFAULT_DIST)

  if (!dev && isDefaultEntry && !options.fresh) {
    const cached = await loadDistBundle(distDir, minify)
    if (cached) return cached
  }

  const files = new Map<string, BundledFile>()
  const define = { "process.env.NODE_ENV": dev ? '"development"' : '"production"' }

  if (!dev) {
    const page = await Bun.build({
      entrypoints: [entry],
      splitting: true,
      minify,
      publicPath: "/",
      define,
      plugins: [tailwind, trimDiffsPlugin(false)],
    })
    failIfBroken("page", page)
    for (const o of page.outputs) {
      const path = o.path.startsWith("./") ? o.path.slice(1) : o.path.startsWith("/") ? o.path : `/${o.path}`
      const type = builtContentType(path, o.type)
      if (path.endsWith(".html")) files.set("/", { body: o, cache: NO_CACHE, type })
      else files.set(path, {
        body: o,
        cache: IMMUTABLE,
        type,
        ...(o.kind === "chunk" && path.endsWith(".js") ? { lazyChunk: await o.text() } : {}),
      })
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
    const toCache: Array<{ urlPath: string; file: string; type: string; isEntry: boolean; bytes: Uint8Array }> = []
    for (const o of worker.outputs) {
      const rel = o.path.replace(/^\.\/?/, "")
      const path = `${DIFF_WORKER_PREFIX}${rel}`
      const isEntry = path === DIFF_WORKER_URL
      const type = builtContentType(path, o.type)
      const bytes = new Uint8Array(await o.arrayBuffer())
      toCache.push({ urlPath: path, file: rel, type, isEntry, bytes })
      files.set(path, { body: new Blob([bytes], { type }), cache: dev || isEntry ? NO_CACHE : IMMUTABLE, type })
    }
    await saveDiffWorkerCache(workerCache, toCache)
  }

  return files
}

if (import.meta.main) {
  const distDir = process.argv[2] ? resolve(process.argv[2]) : undefined
  const t0 = performance.now()
  const res = await writeWebBundle(distDir)
  console.log(`Bundled ${res.fileCount} files to ${res.distDir} in ${Math.round(performance.now() - t0)} ms`)
}
