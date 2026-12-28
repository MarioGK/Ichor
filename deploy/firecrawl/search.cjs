// Runs inside the pinned Firecrawl image. Install its v2 search engine as the only
// worker. No crawl API, browser, job storage, model credentials or admin routes.
const { createServer } = require("node:http")
const { createService, coreParts, run } = require("/app/dist/src/service")
const { search } = require("/app/dist/src/search/v2")
const { logger } = require("/app/dist/src/lib/logger")

function serve() {
  let busy = 0
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000 }, async (req, res) => {
    const send = (code, data) => {
      if (res.destroyed || res.writableEnded) return
      res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" })
      res.end(JSON.stringify(data))
    }
    if (req.method === "GET" && req.url === "/health") return send(200, { service: "firecrawl-search" })
    if (req.method !== "POST" || req.url !== "/v2/search") return send(404, {})
    if (req.headers["content-type"] !== "application/json" || !(Number(req.headers["content-length"]) <= 1024)) return send(400, {})
    if (busy >= 3) return send(503, {})
    busy++
    try {
      let body = ""
      for await (const chunk of req) body += chunk
      const { query } = JSON.parse(body)
      if (typeof query !== "string" || !/^[\p{L}\p{N} .+-]{3,120}$/u.test(query)) return send(400, {})
      const result = await search({ query, num_results: 10, timeout: 3500, logger })
      const web = (result.web ?? []).filter(r => r.url?.startsWith("https://") && r.url.length <= 500)
        .slice(0, 10).map(({ url }) => ({ url }))
      send(200, { success: true, data: { web } })
    } catch {
      send(400, {})
    } finally { busy-- }
  })
  server.maxConnections = 12
  server.setTimeout(12000)
  server.listen(3002, "0.0.0.0")
}

const extension = { name: "ichor", workers: { lookup: { run: serve } } }
run(createService({ extensions: [extension] }, coreParts()), "lookup", __filename)
