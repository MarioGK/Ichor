import { readFileSync } from "node:fs"

const read = (name: string) => readFileSync(`/root/keys/${name}`, "utf8").trim()
const base = read("model_url").replace(/\/+$/, "").replace(/\/v1$/, ""), key = read("model_key")
const PATHS: Record<string, string> = { "/v1/messages": "POST", "/v1/messages/count_tokens": "POST", "/v1/models": "GET", "/v1/responses": "POST", "/v1/chat/completions": "POST" }
const NOT_ON = /^(host|connection|content-length|transfer-encoding|authorization|x-api-key|cookie|accept-encoding|x-forwarded-.*|x-goog-api-key)$/

Bun.serve({
  hostname: "127.0.0.1", port: 8317, idleTimeout: 0, maxRequestBodySize: 64 * 1024 * 1024,
  async fetch(r) {
    const url = new URL(r.url)
    if (PATHS[url.pathname] !== r.method) return Response.json({ type: "error", error: { type: "not_found_error", message: "Not for the Gods." } }, { status: 404 })
    const headers = new Headers()
    r.headers.forEach((v, k) => { if (!NOT_ON.test(k)) headers.set(k, v) })
    headers.set("authorization", `Bearer ${key}`)
    headers.set("accept-encoding", "identity")
    url.searchParams.delete("key"); url.searchParams.delete("auth_token")
    try {
      const x = await fetch(`${base}${url.pathname}${url.search}`, { method: r.method, headers, body: r.body, signal: r.signal, redirect: "manual", timeout: false, duplex: "half" } as RequestInit)
      if (x.status === 401 || x.status === 403) return Response.json({ type: "error", error: { type: "api_error", message: `The model proxy refused the key of Ichor (${x.status}).` } }, { status: 502 })
      const back = new Headers()
      x.headers.forEach((v, k) => { if (!/^(connection|content-length|transfer-encoding|content-encoding|set-cookie)$/.test(k) && !v.includes(key)) back.set(k, v) })
      return new Response(x.body, { status: x.status, headers: back })
    } catch (e) {
      if (!r.signal.aborted) console.error(`The model proxy did not answer (${(e as { code?: string }).code ?? (e as Error).name}).`)
      return Response.json({ type: "error", error: { type: "api_error", message: "The model proxy did not answer." } }, { status: 502 })
    }
  },
})
console.log("The way to the models is open.")
