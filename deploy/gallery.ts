/**
 * Starts the Ichor Game Kit gallery on a free port (not part of the product).
 * Usage: bun deploy/gallery.ts [--port <n>]
 */
import { fileURLToPath } from "node:url"
import galleryHtml from "./gallery.html"

let port = 0
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]!
  if (a === "--port") port = Number(process.argv[++i] ?? 0)
  else if (a.startsWith("--port=")) port = Number(a.slice("--port=".length))
}

export async function startGallery(requestedPort = 0) {
  const built = await Bun.build({
    entrypoints: [fileURLToPath(new URL("./gallery.html", import.meta.url))],
    minify: false,
    publicPath: "/",
  })
  if (!built.success) {
    throw new Error(`Gallery bundle failed: ${built.logs.map(l => l.message).join("; ")}`)
  }
  const files = new Map<string, Blob>()
  for (const o of built.outputs) {
    const p = o.path.replace(/^\./, "")
    if (p.endsWith(".html")) files.set("/", o)
    else files.set(p, o)
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: requestedPort,
    routes: {
      "/__raw": galleryHtml,
    },
    fetch(req) {
      const url = new URL(req.url)
      const hit = files.get(url.pathname) ?? (url.pathname === "/index.html" ? files.get("/") : undefined)
      if (hit) {
        return new Response(hit, { headers: { "cache-control": "no-store" } })
      }
      return new Response("Not found", { status: 404 })
    },
  })
  return {
    server,
    port: server.port,
    url: `http://127.0.0.1:${server.port}`,
    stop: () => server.stop(true),
  }
}

if (import.meta.main) {
  const g = await startGallery(port)
  console.log(`Ichor Game Kit gallery live at ${g.url}`)
  const stop = () => {
    g.stop()
    process.exit(0)
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
}
