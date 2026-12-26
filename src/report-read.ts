/** A report is read one body at a time, from the same full views used to make the page previews. */
import { belongs } from "./access.ts"
import { session, type Me } from "./auth.ts"
import { MAX_CITE_CHARS, standsInMarkdown } from "./cite.ts"
import { member, seen } from "./member.ts"
import { forOwner } from "./owner-view.ts"
import { bodyRef } from "./report-preview.ts"
import { get } from "./store.ts"
import type { Quest, Report, Task } from "./types.ts"

type Selector = { quest: string } & (
  | { source: "answer"; ref: string }
  | { source: "part"; ref: string; index: number }
  | { source: "task"; ref: string; task: string }
  | { source: "cite"; text: string }
)

const headers = { "cache-control": "private, no-store" }
const fail = (status: number) => new Response(null, { status, headers })
const present = (x: unknown): x is string => typeof x === "string" && !!x.trim()

function selector(value: unknown): Selector | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return
  const { quest, source, ref, index, task, text } = value as Record<string, unknown>
  if (!present(quest)) return
  const count = Object.keys(value).length
  if (source === "cite" && count === 3 && present(text) && text.length <= MAX_CITE_CHARS) return { quest, source, text }
  if (!present(ref)) return
  if (source === "answer" && count === 3) return { quest, source, ref }
  if (source === "task" && count === 4 && present(task)) return { quest, source, ref, task }
  if (source === "part" && count === 4 && typeof index === "number" && Number.isSafeInteger(index) && index >= 0) {
    return { quest, source, ref, index }
  }
}

// Allow even a fully JSON-escaped citation. Limit bytes as they arrive, including without Content-Length.
const MAX_BYTES = 16_384
async function parse(r: Request) {
  if (!r.body || Number(r.headers.get("content-length")) > MAX_BYTES) return
  const bytes = new Uint8Array(MAX_BYTES)
  let size = 0
  const reader = r.body.getReader()
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    if (size + chunk.value.length > MAX_BYTES) { await reader.cancel(); return }
    bytes.set(chunk.value, size)
    size += chunk.value.length
  }
  return selector(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size))))
}

function cited(report: Report, passage: string) {
  if (report.text && standsInMarkdown(passage, report.text)) {
    return Response.json({ text: report.text, ref: bodyRef(report.text), source: "answer" }, { headers })
  }
  for (const [index, { text }] of (report.parts ?? []).entries()) {
    if (standsInMarkdown(passage, text)) return Response.json({ text, ref: bodyRef(text), source: "part", index }, { headers })
  }
  return fail(404)
}

function read(me: Me, x: Selector) {
  const q = get("quest", x.quest)
  if (!q || !belongs(me, q.project)) return fail(404)
  let text: string | undefined
  if (x.source === "task") {
    // A scout may have finished even while the quest has no report yet.
    const t = get("task", x.task)
    if (!t || t.quest !== q.id || t.role !== "scout") return fail(404)
    const task = me.owner ? forOwner("task", t) : member(seen(me), "task", t) as Task | undefined
    text = task?.summary
  } else {
    const quest = me.owner ? forOwner("quest", q) : member(seen(me), "quest", q) as Quest | undefined
    const report = quest?.report
    if (!report) return fail(404)
    if (x.source === "cite") return cited(report, x.text)
    text = x.source === "answer" ? report.text : report.parts?.[x.index]?.text
  }
  if (!present(text)) return fail(404)
  const ref = bodyRef(text)
  return ref === x.ref ? Response.json({ text, ref }, { headers }) : fail(409)
}

export async function readReport(r: Request, ours: boolean): Promise<Response> {
  if (!ours) return fail(403)
  if (!session(r)) return fail(401)
  const x = await parse(r).catch(() => undefined)
  if (!x) return fail(400)
  // A slow upload can outlive a session. No awaits between this check and returning the visible body.
  const me = session(r)
  return me ? read(me, x) : fail(401)
}
