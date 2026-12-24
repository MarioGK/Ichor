import { randomBytes, timingSafeEqual } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import type { ServerWebSocket } from "bun"
import { act, engine, wish } from "./quests.ts"
import { watchServers } from "./servers.ts"
import { all, get, home, listen, newId, remove, save } from "./store.ts"
import type { Project, Server } from "./types.ts"
import page from "./web/index.html"

const version = process.env.ICHOR_VERSION ?? "dev"

// Whoever has the key can run agents with full rights, so it is asked for everywhere.
const keyFile = `${home}/key`
if (!existsSync(keyFile)) writeFileSync(keyFile, randomBytes(24).toString("hex"), { mode: 0o600 })
const key = readFileSync(keyFile, "utf8").trim()
const same = (a: string) => a.length === key.length && timingSafeEqual(Buffer.from(a), Buffer.from(key))
const known = (r: Request) => same(new Bun.CookieMap(r.headers.get("cookie") ?? "").get("ichor") ?? "")

const models: Project["models"] = { god: "claudeAgent/claude-opus-5-6:medium", leader: "claudeAgent/claude-opus-5-6:high", party: "claudeAgent/claude-opus-5-6:medium", judge: "claudeAgent/claude-opus-5-6:high" }
if (!all("server").length && !process.env.ICHOR_EMPTY) {
  save("server", { id: "gamma", ssh: null, on: true })
  save("server", { id: "delta", ssh: "delta", on: true })
}

const sockets = new Set<ServerWebSocket<undefined>>()
listen(c => { const text = JSON.stringify(c); for (const s of sockets) s.send(text) })

/** What the page can ask for. Each name is one message over the socket. */
const orders: Record<string, (x: any) => unknown> = {
  say(x: { project: string; text: string }) { const p = get("project", x.project); if (p && x.text.trim()) wish(p, x.text.trim()) },
  quest(x: { id: string; what: string; text?: string }) { const q = get("quest", x.id); if (q) act(q, x.what, x.text) },
  project(x: Partial<Project>) {
    const old = x.id ? get("project", x.id) : undefined
    if (old) return save("project", { ...old, ...x, id: old.id, models: { ...old.models, ...x.models } })
    if (!x.url || !/^(https:\/\/|git@|ssh:\/\/)[^\s'"]+$/.test(x.url)) throw new Error("Give the address of a Git repository.")
    return save("project", { id: newId(), name: x.name || (x.url.split("/").at(-1) ?? "").replace(/\.git$/, ""), url: x.url, branch: x.branch || "main", rule: "any", servers: [], push: x.push ?? "ask", models: { ...models, ...x.models } })
  },
  server(x: Partial<Server>) {
    if (!x.id || !/^[a-z0-9-]+$/.test(x.id)) throw new Error("A server needs a short name.")
    const old = get("server", x.id)
    if (x.ssh && !/^[\w.@-]+$/.test(x.ssh)) throw new Error("That is no SSH name.")
    save("server", { id: x.id, ssh: x.ssh === undefined ? (old?.ssh ?? x.id) : x.ssh, on: x.on ?? old?.on ?? true, load: old?.load })
  },
  "server.gone"(x: { id: string }) { remove("server", x.id) },
}

const server = Bun.serve({
  hostname: process.env.ICHOR_HOST ?? "127.0.0.1",
  port: Number(process.env.ICHOR_PORT ?? 4100),
  development: process.env.ICHOR_DEV ? { hmr: true, console: true } : false,
  routes: {
    "/": page,
    "/health": () => Response.json({ version }),
    "/icon.svg": () => new Response(Bun.file(new URL("./web/brand/icon.svg", import.meta.url))),
    "/touch.png": () => new Response(Bun.file(new URL("./web/brand/apple-touch-180.png", import.meta.url))),
    "/open/:key": r => !same(r.params.key) ? new Response("This link is not valid.", { status: 403 })
      : new Response(null, { status: 303, headers: { location: "/", "set-cookie": `ichor=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000` } }),
  },
  fetch(r, s) {
    const url = new URL(r.url)
    if (url.pathname !== "/live") return new Response("Nothing here.", { status: 404 })
    if (!known(r)) return new Response("Open Ichor with your link first.", { status: 401 })
    if (new URL(r.headers.get("origin") ?? "http://none").host !== r.headers.get("host")) return new Response("Wrong origin.", { status: 403 })
    return s.upgrade(r) ? undefined : new Response("This is for the page.", { status: 400 })
  },
  websocket: {
    open(ws) {
      sockets.add(ws)
      ws.send(JSON.stringify({ hello: version, docs: { server: all("server"), project: all("project"), message: all("message"), quest: all("quest"), task: all("task") } }))
    },
    message(ws, data) {
      try {
        const { order, ...x } = JSON.parse(String(data))
        if (!Object.hasOwn(orders, order)) throw new Error("Ichor does not know that.")
        orders[order]!(x)
      } catch (e) { ws.send(JSON.stringify({ wrong: e instanceof Error ? e.message : String(e) })) }
    },
    close(ws) { sockets.delete(ws) },
  },
})

console.log(`Ichor ${version.slice(0, 9)} listens on ${server.url}`)
if (!process.env.ICHOR_EMPTY) { void watchServers(); void engine() }
