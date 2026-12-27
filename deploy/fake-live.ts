/**
 * The real pages against a made-up live connection: a test, or a video, says what happens, and the page hears it as from Ichor.
 * No server of Ichor runs and nothing real is touched.
 */
import { join } from "node:path"
import { isPage } from "../src/address.ts"
import { freePort } from "./side.ts"

type Doc = Record<string, unknown> & { id: string }
export type Docs = Record<string, Doc[]>
const models = Object.fromEntries(["god", "leader", "party", "judge", "helper"].map(k => [k, "a/b"]))
export const god = (id: string, more: object = {}) => ({ id, name: id, url: `git@github.com:made/${id}.git`, branch: "main", rule: "any", servers: [], push: "ask", models, memory: [], at: 1, ...more })
export const quest = (n: number, project: string, state: string, more: object = {}) => ({ id: `q${n}`, n, project, title: `Quest ${n}`, goal: `What quest ${n} brings.`, state, round: 1, at: Date.now() - 3600e3, files: [], events: [{ at: Date.now() - 3600e3, what: "posted" }], ...more })
export const part = (q: number, n: number, state: string, more: object = {}) => ({ id: `t${q}-${n}`, quest: `q${q}`, n, title: `Part ${n}`, brief: "b", after: [], tries: 0, state, ...more })
export const leader = (id: string, project: string, more: object = {}) => ({ id, project, name: id, field: "pages", avatar: 3, xp: 0, level: 3, delivered: 2, memory: [], skills: [], at: 1, ...more })

let built: Map<string, Blob> | undefined
export async function fakeLive(docs: Docs) {
  if (!built) {
    const b = await Bun.build({ entrypoints: [join(import.meta.dir, "../src/web/index.html")], splitting: true, minify: true, publicPath: "/", define: { "process.env.NODE_ENV": '"production"' } })
    built = new Map(b.outputs.map(o => [o.path.replace(/^\.?\/?/, "/"), o as Blob]))
    built.set("/party-v1.png", Bun.file(join(import.meta.dir, "../src/web/atlas/party-journey.png")))
    built.set("/companions-v1.png", Bun.file(join(import.meta.dir, "../src/web/atlas/companions.png")))
    built.set("/weather-v1.webp", Bun.file(join(import.meta.dir, "../src/web/atlas/weather.webp")))
    built.set("/realm-v1.webp", Bun.file(join(import.meta.dir, "../src/web/atlas/realm.webp")))
  }
  const all: Docs = { user: [{ id: "me", name: "Olive", email: "o@example.invalid", role: "owner", at: 1, feast: 1 }], ...docs }
  const open = new Set<Bun.ServerWebSocket<unknown>>(), orders: Record<string, unknown>[] = [], port = await freePort()
  const hello = () => JSON.stringify({ hello: "one", me: all.user![0], docs: all, mark: "m1", store: { kind: "file", ok: true }, home: { state: "off", pending: 0 }, speech: false })
  const server = Bun.serve({
    port, hostname: "127.0.0.1",
    fetch(req, s) {
      const path = new URL(req.url).pathname
      if (path === "/live") return s.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 })
      const f = built!.get(isPage(path) ? "/index.html" : path)
      return f ? new Response(f) : new Response("not here", { status: 404 })
    },
    websocket: {
      open(ws) { open.add(ws); ws.send(hello()) },
      message(ws, m) {
        if (String(m) === "?") return void ws.send(JSON.stringify({ mark: "m1" }))
        try {
          const o = JSON.parse(String(m)) as Record<string, unknown>
          orders.push(o)
          // As in Ichor, what this person has seen go live is kept for them and not for the device.
          if (JSON.stringify(o).includes('"feast"') && typeof o.at === "number") say("user", { ...all.user![0]!, feast: Math.max(Number(all.user![0]!.feast ?? 0), o.at) })
        } catch {}
      },
      close(ws) { open.delete(ws) },
    },
  })
  /** Something is new or different: kept, and told to every open page. */
  function say(kind: string, doc: Doc) {
    const list = all[kind] ??= [], i = list.findIndex(d => d.id === doc.id)
    if (i < 0) list.push(doc); else list[i] = doc
    for (const ws of open) ws.send(JSON.stringify({ kind, doc }))
  }
  /** Something is gone: removed, and told to every open page. */
  function drop(kind: string, id: string) {
    const list = all[kind] ?? []
    const i = list.findIndex(d => d.id === id)
    if (i >= 0) list.splice(i, 1)
    for (const ws of open) ws.send(JSON.stringify({ kind, gone: id }))
  }
  const get = (kind: string, id: string) => all[kind]!.find(d => d.id === id)!
  return {
    url: `http://127.0.0.1:${port}`, orders, say, drop, get,
    change: (kind: string, id: string, more: object) => say(kind, { ...get(kind, id), ...more }),
    /** Kept, but no page hears of it: it happened while the page was away. */
    quietly: (kind: string, id: string, more: object) => { Object.assign(get(kind, id), more) },
    /** The connection breaks; the page makes it anew by itself. */
    cut: () => { for (const ws of open) ws.close() },
    close: () => server.stop(true),
  }
}
