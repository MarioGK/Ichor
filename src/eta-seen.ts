import { isSeen, observeEta } from "./eta-observation.ts"
import { resolveQuest } from "./quest-ref.ts"

// Even fully escaped JSON fits. Count actual bytes for requests without a length.
const limit = 4096
const empty = (status: number) => new Response(null, { status })

export async function etaSeen(r: Request, source: "page" | "cli" | "api", project?: string) {
  if (!r.body) return empty(400)
  if (Number(r.headers.get("content-length")) > limit) return empty(413)
  let body: unknown
  try {
    const bytes = new Uint8Array(limit)
    let size = 0
    const reader = r.body.getReader()
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      if (size + chunk.value.length > limit) { await reader.cancel(); return empty(413) }
      bytes.set(chunk.value, size)
      size += chunk.value.length
    }
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)))
  } catch { return empty(400) }
  if (!isSeen(body)) return empty(400)

  // apiPost resolves a name to its first match. Require the same unambiguous scope as quest reads.
  const params = new URL(r.url).searchParams
  if (params.has("project")) {
    const q = resolveQuest(body.quest, params)
    if (!q) return empty(404)
    if ("status" in q) return empty(q.status)
    if (q.id !== body.quest || (project !== undefined && project !== q.project)) return empty(404)
    project = q.project
  }
  try {
    return empty(await observeEta(body, source, project) ? 204 : 400)
  } catch {
    return new Response(null, { status: 503, headers: { "retry-after": "2" } })
  }
}
