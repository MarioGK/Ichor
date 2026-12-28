/** Optional local Firecrawl. Only the already screened public keywords cross this
 * boundary. Page reads and citation checks stay in Ichor. */
import { existsSync } from "node:fs"

function localEndpoint() {
  const port = process.env.ICHOR_FIRECRAWL_PORT
  if (port) return /^\d{1,5}$/.test(port) && +port > 0 && +port <= 65535 ? "http://127.0.0.1:" + port : undefined
  const home = process.env.ICHOR_HOME
  if (home && existsSync(home + "/firecrawl")) return "http://192.168.64.1:18382"
}

export const firecrawlEnabled = () => !!localEndpoint()

export async function firecrawlSearch(query: string): Promise<string[]> {
  const endpoint = localEndpoint()
  if (!endpoint) return []
  try {
    const response = await fetch(endpoint + "/v2/search", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, limit: 10, sources: ["web"] }),
      redirect: "error", signal: AbortSignal.timeout(8000),
    })
    if (!response.ok || !response.body) { await response.body?.cancel(); return [] }
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let bytes = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 64_000) { await reader.cancel(); return [] }
      chunks.push(value)
    }
    const result = JSON.parse(Buffer.concat(chunks).toString())
    if (result?.success !== true || !Array.isArray(result.data?.web)) return []
    return result.data.web.slice(0, 10).flatMap((row: { url?: unknown } | null) =>
      typeof row?.url === "string" && row.url.length <= 500 ? [row.url] : [])
  } catch { return [] }
}
