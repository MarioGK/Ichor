import { join } from "node:path"
import { project } from "../made-up.ts"

// Serve the shipped entry, styles and lazy pages. Only this in-memory bundle exposes
// the same completion callback stage.ts calls. No test hook is needed in either tree.
export async function soundFixture() {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "../../src/web/index.html")],
    splitting: true, minify: true, publicPath: "/", define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{ name: "offer-completion", setup(builder) {
      builder.onLoad({ filter: /\/web\/effects\/say\.ts$/ }, async ({ path }) => ({
        loader: "ts" as const, contents: await Bun.file(path).text() + "\n;window.fixtureDue = offerSound\n",
      }))
    } }],
  })
  if (!build.success) throw new AggregateError(build.logs)
  const assets = new Map(build.outputs.map(o => [o.path.replace(/^\.?\/?/, "/"), o as Blob]))
  const at = Date.now() - 1000
  const question = { id: "edition", n: 1, who: "leader", thread: "print", server: "fixture", at,
    kind: "asked", about: "other", state: "open", parts: [
      { text: "Which editions?", choices: ["Print", "Digital"], multi: true },
      { text: "Which cover?", choices: [] },
    ] }
  const quest = { id: "book", project: project.id, n: 1, title: "Choose editions", goal: "Make a guide",
    state: "planning", round: 1, at, questions: [question], events: [{ what: "asks", at }] }
  const me = { id: "reader", name: "Reader", email: "reader@example.invalid", role: "owner", at,
    inboxSnoozes: [{ key: "book:question:edition", project: project.id, at, trigger: { kind: "time", until: at + 3600000 } }] }
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req, s) {
      const path = new URL(req.url).pathname
      if (path === "/live") return s.upgrade(req, { data: undefined }) ? undefined : new Response(null, { status: 400 })
      if (path === "/health") return new Response("ok")
      const asset = assets.get(path === "/inbox" ? "/index.html" : path)
      return asset ? new Response(asset) : new Response(null, { status: 404 })
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ hello: "one", me, docs: { user: [me], project: [project], quest: [quest] },
          mark: "m1", store: { kind: "file", ok: true }, home: { state: "off", pending: 0 }, speech: false }))
      },
      message(ws, data) {
        if (String(data) === "?") return void ws.send('{"mark":"m1"}')
        const op = JSON.parse(String(data))
        if (op.order === "inbox.snooze" && op.key === "book:question:edition" && op.trigger === null) {
          ws.send(JSON.stringify({ kind: "user", doc: { ...me, inboxSnoozes: [] } }))
          ws.send(JSON.stringify({ ack: op.ack }))
        }
      },
    },
  })
  return { url: "http://127.0.0.1:" + server.port, close: () => server.stop(true) }
}

// Capture before the app, but make delivery due at the end of propagation, after
// its gesture listeners. The browser alone generates compatibility mouse events.
export const traceGesture = `(() => {
  window.__phoneURL = location.href
  const label = el => el?.closest?.("button")?.textContent.trim() || el?.tagName
  const trace = window.eventsSeen = []
  const sample = (type, e) => {
    const p = e.changedTouches?.[0] ?? e
    const hit = document.elementFromPoint(p.clientX || 0, p.clientY || 0)
    trace.push({ type, ms:performance.now(), trusted:e.isTrusted, target:label(e.target),
      x:p.clientX, y:p.clientY, pointer:e.pointerType, key:e.key, focus:label(document.activeElement),
      hit:label(hit), offerHit:!!hit?.closest(".effect-offer button"), prefs:localStorage.getItem("effects") })
  }
  for (const type of ["pointerdown","pointerup","pointercancel","touchstart","touchend","touchcancel",
    "mousedown","mouseup","keydown","keyup","click"]) addEventListener(type, e => sample(type,e), true)
  window.arm = type => {
    trace.length = 0
    addEventListener(type, e => {
      sample("due",e)
      window.fixtureDue()
      queueMicrotask(() => sample("after",e))
    }, {once:true})
  }
})()`
