// Run the actual branch in isolation. Importing main would start Ichor.
// The old handler runs here too and returns a silent redirect to "/".
import assert from "node:assert/strict"

const source = await Bun.file(new URL("../../src/main.ts", import.meta.url)).text()
const branch = source.split("\n").find(line => line.trimStart().startsWith('if (path === "/share"'))
assert.ok(branch, "Missing POST /share handler")
const handle = new Function("path", "r", branch) as (path: string, r: Request) => Response | undefined
const form = new FormData()
form.append("text", "private draft")
form.append("files", new File(["private contents"], "private.docx"))
const request = new Request("https://ichor.invalid/share", { method: "POST", body: form })
const response = handle("/share", request)
assert.ok(response instanceof Response)
assert.equal(response.status, 303)
assert.equal(response.headers.get("location"), "/?share_err=worker")
assert.equal(response.body, null)
assert.equal(request.bodyUsed, false)
assert.equal(handle("/share", new Request(request.url)), undefined)
assert.equal(handle("/elsewhere", request), undefined)
console.log("POST /share returned 303 /?share_err=worker with the multipart body unread and no payload in the redirect.")
