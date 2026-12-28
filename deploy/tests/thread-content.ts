import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { makePlacer } from "../../src/web/places.ts"
import { ThreadText } from "../../src/web/game/thread-content.tsx"
import { exportThread } from "../../src/web/game/thread-export.ts"

const place = makePlacer({ scope: { at: "w", id: "project" }, questId: "q", files: ["src/read.ts"] })
const text = [
  "**See** src/read.ts:17, `src/read.ts:20` and [line](src/read.ts#L13).",
  "[unknown](src/unknown.ts) [blocked](javascript:alert(1))",
  '<img src="https://invalid.example/image" onerror="alert(1)">',
  "```typescript\nconst message = '<script>'\n```",
].join("\n\n")
const html = renderToStaticMarkup(createElement(ThreadText, { place, text }))
assert.match(html, /<strong>See<\/strong>/)
for (const line of [17, 20, 13]) assert.ok(html.includes(`href="#w/project/quest/q/changes/quest/src%2Fread.ts?line=${line}"`))
assert.equal(html.match(/href=/g)?.length, 3)
assert.ok(!html.includes("<img") && !html.includes("<script>") && !html.includes("javascript:"))
assert.ok(html.includes('data-language="typescript"') && html.includes("&lt;script&gt;"))
console.log("PASS thread Markdown resolves only indexed files and keeps hostile HTML inert")

const calls: string[] = []
let fail: "offline" | "stalled" | undefined
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    const query = new URL(request.url).searchParams
    calls.push(query.toString())
    if (query.has("before")) {
      if (fail === "offline") return new Response(null, { status: 503 })
      return Response.json({ entries: [{ i: 1, role: "user", text: "Earlier **prompt**" }], before: fail ? 2 : undefined })
    }
    return Response.json({
      entries: [
        { i: 2, role: "tool", title: "Run checks", text: "```\nraw details" },
        { i: 3, role: "assistant", text: "Last message" },
      ],
      before: 2,
    })
  },
})
try {
  const save = (tools: boolean) => exportThread(server.url + "?child=child%3A1", "Builder", tools, new AbortController().signal)
  for (const tools of [false, true]) {
    const file = await save(tools)
    const body = await file.text()
    assert.match(file.type, /^text\/markdown/)
    assert.ok(body.includes("Earlier **prompt**") && body.indexOf("Earlier") < body.indexOf("Last message"))
    assert.equal(body.includes("raw details"), tools)
    if (tools) assert.ok(body.includes("````text\n```\nraw details\n````"))
    const query = `child=child%3A1&full=1&tools=${Number(tools)}`
    assert.deepEqual(calls.splice(0), [query, query + "&before=2"])
  }
  fail = "offline"
  await assert.rejects(save(true), /unavailable/)
  fail = "stalled"
  await assert.rejects(save(false), /Invalid thread page/)
  console.log("PASS child thread export checks all pages, tool visibility, nested fences and incomplete reads")
} finally {
  server.stop(true)
}
