import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { FullThreadEntry } from "../../src/full-thread.ts"
import { Activity, callTitle, groupCalls, Timeline } from "../../src/web/game/thread-guide.tsx"
import { mergeThreadHistory as merge, readThreadUpdates as updates } from "../../src/web/game/thread-history.ts"

const entries: FullThreadEntry[] = [
  { i: 1, role: "user", text: "Compare **the build**." },
  { i: 2, role: "assistant", text: "I chose to run tests." },
  { i: 3, role: "tool", kind: "command_execution", title: "Reading src/example_path.ts · exit 0", text: "/bin/bash -lc 'cat src/example_path.ts'" },
  { i: 4, role: "tool", kind: "command_execution", title: "Reading tools · exit 2", status: "failed", text: "head tools.ts" },
  { i: 5, role: "tool", kind: "command_execution", title: "Run tests · exit 0", text: "bun run test" },
  { i: 6, role: "assistant", kind: "todo_list", text: "[running] Review output\n[pending] Publish results" },
]
assert.deepEqual(groupCalls(entries).map(row => row.length), [1, 1, 2, 1, 1])
assert.equal(callTitle(entries[2]!), "Reading src/example_path.ts · exit 0")
const timeline = renderToStaticMarkup(createElement(Timeline, { entries, jump: () => {} }))
for (const key of ["turn", "decision", "error", "milestone"]) assert.ok(timeline.includes(`data-thread-jump="${key}"`))
assert.ok(!timeline.includes("**"))
const activity = renderToStaticMarkup(createElement(Activity, { entries, disconnected: false }))
for (const text of ["Review output", "Compare the build.", "Publish results"]) assert.ok(activity.includes(text))
const later = [...entries, { i: 7, role: "user" as const, text: "New request" }]
const resumed = renderToStaticMarkup(createElement(Activity, { entries: later, disconnected: false }))
assert.ok(!resumed.includes("Publish results"), "A preceding turn's plan leaked into the latest request")
console.log("PASS grouped shell reads, human titles, four timeline landmarks and current-turn activity")

const visible = entries.filter(entry => entry.role !== "tool")
let history = merge(undefined, { entries: visible, running: true, mark: "prose" }, { tools: false })
history = merge(history, { entries: entries.slice(2), before: 3, running: true, mark: "calls" }, { tools: true })
assert.equal(history.before, undefined)
assert.equal(history.calls?.before, 3)
assert.equal(history.entries[0], entries[0])
const reply: FullThreadEntry = { i: 128, role: "assistant", status: "streaming", text: "Writ" }
history = merge(history, { entries: [...visible, reply], running: true, mark: "partial" }, { tools: false })
history = merge(history, { entries: [{ ...reply, text: "Writing" }], running: true, mark: "updated" }, { tools: false })
assert.equal(history.entries.at(-1)?.text, "Writing")
assert.equal(history.entries.length, 7)
assert.equal(history.calls?.last, 6)
console.log("PASS same-ordinal streaming update and independent message and tool cursors")

const all = [
  ...entries,
  ...Array.from({ length: 121 }, (_, i) => ({ i: i + 7, role: "tool" as const, text: "Read file" })),
  { ...reply, status: "completed", text: "Written" },
]
const cursors: (string | null)[] = []
let stalled = false
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const query = new URL(request.url).searchParams
    if (query.get("child") !== "worker%:1" || query.get("tools") !== "1") return new Response(null, { status: 400 })
    if (query.get("have") === "final") return Response.json({ same: true })
    const before = query.get("before")
    cursors.push(before)
    const rows = all.filter(item => !before || item.i < Number(before)).slice(-60)
    return Response.json({
      entries: rows, running: false, mark: "final",
      before: stalled && before ? Number(before) : rows[0]?.i === 1 ? undefined : rows[0]?.i,
    })
  },
})
try {
  const url = server.url + "?child=worker%25%3A1"
  const signal = new AbortController().signal
  const next = await updates(url, true, history, signal)
  assert.ok(next)
  assert.deepEqual(cursors, [null, "69", "9"])
  const final = merge(history, next, { tools: true })
  assert.deepEqual(final.entries, all)
  assert.equal(final.running, false)
  assert.equal(await updates(url, true, final, signal), undefined)
  stalled = true
  await assert.rejects(updates(url, true, history, signal), /Invalid cursor/)
  console.log("PASS caught up 121 hidden calls, latest text, final status, unchanged mark and stalled cursor")
} finally {
  server.stop(true)
}
