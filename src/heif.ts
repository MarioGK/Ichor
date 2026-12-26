/** Static addresses and files for the on-demand HEIC/HEIF worker, kept out of the page bundle. */
import { fileURLToPath } from "node:url"

const dir = new URL("./web/heif-1.23.7/", import.meta.url)

/** Map of URL address to disk path, for static serving and browser tests. */
export const heifPaths: Readonly<Record<string, string>> = {
  "/heif-1.23.7/worker.js": fileURLToPath(new URL("worker.js", dir)),
  "/heif-1.23.7/libheif.js": fileURLToPath(new URL("libheif.js", dir)),
}

/** Ready-to-register entries for `files` in `src/main.ts`: `for (const [p, f] of heifFiles) files.set(p, f)`. */
export const heifFiles: ReadonlyArray<readonly [string, { body: Blob; cache: string }]> = [
  ["/heif-1.23.7/worker.js", { body: Bun.file(heifPaths["/heif-1.23.7/worker.js"]!), cache: "public, max-age=86400" }],
  ["/heif-1.23.7/libheif.js", { body: Bun.file(heifPaths["/heif-1.23.7/libheif.js"]!), cache: "public, max-age=31536000, immutable" }],
]
