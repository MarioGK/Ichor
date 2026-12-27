/** Loopback only. Cut the SDK connection either side of fakeTs's commit.
 * Hooks can also hold a request or its reply until the test releases it. */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { once } from "node:events"
import { fakeTs } from "./fake-ts.ts"

export type Operation = {
  op: "Upsert" | "Delete" | "Get"
  collection: string
  id: string
  data?: Record<string, unknown>
}
type Fault = "reset" | "reject" | "unavailable" | undefined
type Hook = (ops: Operation[]) => Fault | Promise<Fault>

function operations(path: string, method: string, body: string): Operation[] {
  if (path.endsWith("/transactions")) return JSON.parse(body).operations
  const match = path.match(/\/collections\/([^/]+)\/documents\/([^/]+)$/)
  if (!match) return []
  return [{ op: method === "DELETE" ? "Delete" : "Get",
    collection: decodeURIComponent(match[1]!), id: decodeURIComponent(match[2]!) }]
}

export async function storeFaults() {
  const ts = fakeTs({})
  const attempts: Operation[][] = [], committed: Operation[] = []
  const hooks: { before?: Hook; after?: Hook } = {}
  const errors: unknown[] = []
  async function proxy(req: IncomingMessage, res: ServerResponse) {
    const method = req.method!, path = req.url!
    let body = ""
    req.setEncoding("utf8")
    for await (const chunk of req) body += chunk
    const ops = operations(path.split("?")[0]!, method, body)
    if (ops.length) attempts.push(ops)
    function interrupt(fault: Fault) {
      if (fault === "reset") res.destroy()
      else if (fault) {
        res.writeHead(fault === "reject" ? 400 : 503, { "content-type": "application/json" })
        res.end(JSON.stringify({ error: { code: fault, message: "fixture fault" } }))
      }
      return !!fault
    }
    if (ops.length && interrupt(await hooks.before?.(ops))) return
    const upstream = await fetch(ts.env.TS_URL + path, {
      method, body: body || undefined, redirect: "error",
      headers: { "content-type": "application/json", authorization: "Bearer " + ts.env.TS_KEY },
    })
    const type = upstream.headers.get("content-type") ?? "application/json"
    if (type.startsWith("text/event-stream")) {
      res.writeHead(200, { "content-type": type })
      const reader = upstream.body!.getReader()
      res.on("close", () => void reader.cancel())
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        res.write(next.value)
      }
      res.end()
      return
    }
    const reply = await upstream.text()
    if (ops.length && upstream.ok) {
      committed.push(...ops.filter(x => x.op !== "Get"))
      if (interrupt(await hooks.after?.(ops))) return
    }
    res.writeHead(upstream.status, { "content-type": type })
    res.end(reply)
  }
  const server = createServer((req, res) => {
    void proxy(req, res).catch(error => { errors.push(error); res.destroy() })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw Error("Missing loopback port")
  return {
    ts, hooks, attempts, committed, errors,
    env: { ...ts.env, TS_URL: "http://127.0.0.1:" + address.port },
    async close() {
      server.close()
      server.closeAllConnections()
      await ts.close()
    },
  }
}
