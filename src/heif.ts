/** Static addresses and files for the on-demand HEIC/HEIF worker, kept out of the page bundle. */
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = fileURLToPath(new URL("..", import.meta.url))
const dir = new URL("./web/heif-1.23.7/", import.meta.url)

function findLibheif(): string {
  try {
    return join(dirname(Bun.resolveSync("libheif-js/package.json", ROOT)), "libheif", "libheif.js")
  } catch {
    return join(ROOT, "node_modules", "libheif-js", "libheif", "libheif.js")
  }
}

/** Map of URL address to disk path, for static serving and browser tests. */
export const heifPaths: Readonly<Record<string, string>> = {
  "/heif-1.23.7/worker.js": fileURLToPath(new URL("worker.js", dir)),
  "/heif-1.23.7/libheif.js": findLibheif(),
}

// Wrap the UMD libheif-js build as an ES module so worker.js can import its default factory directly.
const libheifModule = new Blob(
  [`${readFileSync(heifPaths["/heif-1.23.7/libheif.js"]!, "utf8")}\nexport default libheif;\n`],
  { type: "text/javascript;charset=utf-8" },
)

/** Ready-to-register entries for `files` in `src/main.ts`: `for (const [p, f] of heifFiles) files.set(p, f)`. */
export const heifFiles: ReadonlyArray<readonly [string, { body: Blob; cache: string }]> = [
  ["/heif-1.23.7/worker.js", { body: Bun.file(heifPaths["/heif-1.23.7/worker.js"]!), cache: "public, max-age=86400" }],
  ["/heif-1.23.7/libheif.js", { body: libheifModule, cache: "public, max-age=31536000, immutable" }],
]
