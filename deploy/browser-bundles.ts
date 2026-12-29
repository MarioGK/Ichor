/** Cache immutable web assets only. Every fixture still starts its own app, database and browser session. */
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { lock } from "./file-lock.ts"

const repo = resolve(import.meta.dir, "..")
const digest = () => new Bun.CryptoHasher("sha256")
const hashes = new Map<string, { stamp: string; hash: string }>()

function add(h: ReturnType<typeof digest>, root: string, file: string) {
  const stat = lstatSync(file, { bigint: true })
  if (stat.isDirectory()) {
    for (const name of readdirSync(file).sort()) add(h, root, join(file, name))
    return
  }
  if (!stat.isFile()) throw new Error("Browser fixtures require regular files at " + file)
  const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":")
  let entry = hashes.get(file)
  if (entry?.stamp !== stamp) {
    entry = { stamp, hash: digest().update(readFileSync(file)).digest("hex") }
    hashes.set(file, entry)
  }
  h.update(relative(root, file)).update("\0").update(entry.hash)
}

export function webSourceFingerprint(root = repo) {
  const h = digest().update(JSON.stringify([Bun.version, Bun.revision, process.platform, process.arch, process.env.ICHOR_VERSION]))
  for (const p of ["src", "vendor", "bun.lock", "bun.lockb", "bunfig.toml", "package.json", "tsconfig.json", "deploy/browser-bundles.ts"]) {
    const path = join(root, p)
    if (existsSync(path)) add(h, root, path)
  }
  return h.digest("hex")
}

const signature = (dir: string) => {
  const h = digest()
  add(h, dir, dir)
  return h.digest("hex")
}
const clean = (dir: string) => rmSync(dir, { recursive: true, force: true })

/** Verify every cache hit. Never evict a fresh directory, since another worker can still be serving it. */
async function cached(root: string, kind: string, build: (dir: string) => Promise<void>) {
  const key = webSourceFingerprint(root)
  const base = resolve(process.env.ICHOR_CACHE || join(root, ".cache"), "ichor-test-" + kind)
  const target = join(base, key), assets = join(target, "assets"), receipt = join(target, "checksum")
  const valid = () => {
    try { return readFileSync(receipt, "utf8") === signature(assets) } catch { return false }
  }
  if (valid()) return assets
  mkdirSync(base, { recursive: true })
  const guard = await lock(join(base, ".lock"), "building " + kind + " for process " + process.pid, 120_000)
  try {
    if (valid()) return assets
    const tmp = mkdtempSync(join(base, ".building-"))
    try {
      const dir = join(tmp, "assets")
      await build(dir)
      if (key !== webSourceFingerprint(root)) throw new Error("Source changed during browser fixture build. Run again.")
      writeFileSync(join(tmp, "checksum"), signature(dir))
      if (existsSync(target)) clean(target)
      renameSync(tmp, target)
    } finally { clean(tmp) }
    for (const e of readdirSync(base, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === key || !/^[0-9a-f]{64}$/.test(e.name)) continue
      const path = join(base, e.name)
      try { if (Date.now() - lstatSync(path).mtimeMs > 3 * 86_400_000) clean(path) } catch {}
    }
    return assets
  } finally { guard.free() }
}

/** Custom app entries, working trees and developer builds keep their own bundle settings. */
export async function ensureWebDist(opts: { cwd?: string; entry?: string; env?: Record<string, string> } = {}) {
  if (opts.entry || (opts.cwd && resolve(opts.cwd) !== repo) || opts.env?.ICHOR_DEV || opts.env?.ICHOR_DIST || process.env.ICHOR_DEV) return
  if (process.env.ICHOR_DIST) return process.env.ICHOR_DIST
  return cached(repo, "dist", async dir => {
    const { writeWebBundle } = await import("../src/bundle.ts")
    await writeWebBundle(dir)
  })
}

let previous: { dir: string; map: Map<string, Blob> } | undefined
export async function loadFakeLiveBundle(root = repo) {
  const dir = await cached(root, "fake", async target => {
    const result = await Bun.build({ entrypoints: [join(root, "src/web/index.html")], splitting: true, minify: true,
      publicPath: "/", define: { "process.env.NODE_ENV": '"production"' } })
    if (!result.success) throw new Error(result.logs.map(l => l.message).join("\n"))
    mkdirSync(target, { recursive: true })
    const index = await Promise.all(result.outputs.map(async (output, i) => {
      const file = String(i)
      await Bun.write(join(target, file), output)
      return { path: output.path.replace(/^\.?\/?/, "/"), type: output.type }
    }))
    writeFileSync(join(target, "index.json"), JSON.stringify(index))
  })
  if (previous?.dir === dir) return previous.map
  const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8")) as { path: string; type: string }[]
  const map = new Map<string, Blob>()
  index.forEach((entry, i) => map.set(entry.path, Bun.file(join(dir, String(i)), { type: entry.type })))
  if (!map.has("/index.html")) throw new Error("Missing fixture page")
  previous = { dir, map }
  return map
}
