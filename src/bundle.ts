/** Bundles Ichor's web page and the @pierre/diffs syntax worker for production and development. */
import type { BunPlugin } from "bun"
import { resolve } from "node:path"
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
}

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)))
const DEFAULT_ENTRY = fileURLToPath(new URL("./web/index.html", import.meta.url))
const WORKER_ENTRY = resolve(ROOT, "node_modules/@pierre/diffs/dist/worker/worker.js")

const NO_CACHE = "no-cache"
const IMMUTABLE = "public, max-age=31536000, immutable"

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
  const files = new Map<string, BundledFile>()
  const define = { "process.env.NODE_ENV": dev ? '"development"' : '"production"' }

  if (!dev) {
    const page = await Bun.build({
      entrypoints: [entry],
      splitting: true,
      minify,
      publicPath: "/",
      define,
      plugins: [trimDiffsPlugin(false)],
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
  for (const o of worker.outputs) {
    const rel = o.path.replace(/^\.\/?/, "")
    const path = `${DIFF_WORKER_PREFIX}${rel}`
    const isEntry = path === DIFF_WORKER_URL
    files.set(path, { body: o, cache: dev || isEntry ? NO_CACHE : IMMUTABLE, type: builtContentType(path, o.type) })
  }

  return files
}
