/**
 * Proves that deploy/tests/game-notes.ts holds when the server delivers the page's JavaScript slowly.
 * Starts a local TCP forwarder that delays GET *.js requests until 12 s after the first one,
 * routes Chromium through it via ICHOR_CHROME, and runs `bun deploy/tests/game-notes.ts`.
 *
 * Usage: bun deploy/notes-slow.ts
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createConnection, createServer, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { findChromium } from "./logo-shots.ts"

const REPO = resolve(import.meta.dir, "..")
const HOLD_MS = 12_000

const realChrome = findChromium()
if (!realChrome) {
  console.error("notes-slow: Chromium not found; cannot run slow-server browser proof.")
  process.exit(1)
}

function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`
}

function isJsGet(buf: Buffer): boolean {
  const head = buf.subarray(0, 512).toString("latin1")
  const m = head.match(/^GET\s+([^\s]+)\s+HTTP\/1\.[01]\r\n/)
  if (!m) return false
  const path = m[1]!.split("?")[0]!
  return path.endsWith(".js")
}

function sleep(ms: number, signals: AbortSignal[]): Promise<void> {
  if (ms <= 0 || signals.some(s => s.aborted)) return Promise.resolve()
  return new Promise(res => {
    const done = () => {
      clearTimeout(t)
      for (const s of signals) s.removeEventListener("abort", done)
      res()
    }
    const t = setTimeout(done, ms)
    t.unref()
    for (const s of signals) s.addEventListener("abort", done, { once: true })
  })
}

let firstJsAt: number | undefined
let heldCount = 0
let forwarderPort = 0
const stop = new AbortController()
const sockets = new Set<Socket>()

const forwarder = createServer(client => {
  sockets.add(client)
  const connAbort = new AbortController()
  let targetPort = 0
  let headerBuf: Buffer | undefined = Buffer.alloc(0)
  let upstream: Socket | undefined
  let upgraded = false
  let holding = false
  let chain = Promise.resolve()

  const attachUpstream = (port: number): Socket => {
    const up = createConnection({ host: "127.0.0.1", port })
    upstream = up
    sockets.add(up)
    up.on("data", chunk => {
      if (upstream !== up || client.destroyed) return
      if (!client.write(chunk)) {
        up.pause()
        client.once("drain", () => { if (!up.destroyed) up.resume() })
      }
    })
    up.on("end", () => {
      if (upstream !== up) return
      if (holding) {
        upstream = undefined
        up.destroy()
        return
      }
      if (!client.destroyed) client.end()
    })
    up.on("close", () => {
      sockets.delete(up)
      if (upstream !== up) return
      upstream = undefined
      if (!holding && !client.destroyed) client.destroy()
    })
    up.on("error", () => {
      if (upstream !== up) return
      upstream = undefined
      if (!holding && !client.destroyed) client.destroy()
    })
    return up
  }

  const writeUpstream = (sock: Socket, data: Buffer): Promise<void> => new Promise(res => {
    if (sock.destroyed) { res(); return }
    if (sock.write(data)) { res(); return }
    const done = () => {
      sock.off("drain", done)
      sock.off("close", done)
      sock.off("error", done)
      res()
    }
    sock.once("drain", done)
    sock.once("close", done)
    sock.once("error", done)
  })

  const holdIfJs = async (buf: Buffer) => {
    if (upgraded || !isJsGet(buf)) return
    const now = Date.now()
    if (firstJsAt === undefined) firstJsAt = now
    const waitMs = firstJsAt + HOLD_MS - now
    if (waitMs <= 0) return
    heldCount++
    holding = true
    try {
      await sleep(waitMs, [stop.signal, connAbort.signal])
    } finally {
      holding = false
    }
  }

  const forwardChunk = async (chunk: Buffer) => {
    if (client.destroyed || stop.signal.aborted) return
    if (!targetPort) {
      headerBuf = Buffer.concat([headerBuf!, chunk])
      const sep = headerBuf.indexOf("\r\n\r\n")
      if (sep === -1) return
      const head = headerBuf.subarray(0, sep).toString("latin1")
      const hostMatch = head.match(/^host:\s*[^\r\n]+:(\d+)\s*$/im)
      const port = hostMatch ? Number(hostMatch[1]) : 0
      if (!port || port === forwarderPort) {
        client.destroy()
        return
      }
      targetPort = port
      if (/^upgrade:\s*websocket\b/im.test(head)) upgraded = true
      const firstData = headerBuf
      headerBuf = undefined

      await holdIfJs(firstData)
      if (client.destroyed || stop.signal.aborted) return
      const up = attachUpstream(targetPort)
      await writeUpstream(up, firstData)
      return
    }

    if (!upgraded) {
      const head = chunk.subarray(0, 512).toString("latin1")
      if (/^upgrade:\s*websocket\b/im.test(head)) upgraded = true
      else await holdIfJs(chunk)
      if (client.destroyed || stop.signal.aborted) return
    }

    const up = upstream && !upstream.destroyed ? upstream : attachUpstream(targetPort)
    await writeUpstream(up, chunk)
  }

  client.on("data", chunk => {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk
    client.pause()
    chain = chain
      .then(() => forwardChunk(buf))
      .catch(() => { if (!client.destroyed) client.destroy() })
      .finally(() => { if (!client.destroyed) client.resume() })
  })
  client.on("end", () => {
    chain = chain.then(() => { if (upstream && !upstream.destroyed) upstream.end() })
  })
  client.on("close", () => {
    sockets.delete(client)
    connAbort.abort()
    if (upstream && !upstream.destroyed) upstream.destroy()
  })
  client.on("error", () => {
    connAbort.abort()
    if (upstream && !upstream.destroyed) upstream.destroy()
  })
})

const tmp = mkdtempSync(join(tmpdir(), "ichor-notes-slow-"))

let exitCode = 1
try {
  await new Promise<void>((ok, fail) => {
    forwarder.once("error", fail)
    forwarder.listen(0, "127.0.0.1", () => ok())
  })
  const addr = forwarder.address()
  if (!addr || typeof addr !== "object") throw new Error("Failed to bind TCP forwarder")
  forwarderPort = addr.port

  const wrapperPath = join(tmp, basename(realChrome))
  const wrapper = [
    "#!/bin/sh",
    'if [ "$1" = "--version" ]; then',
    `  exec ${shQuote(realChrome)} "$@"`,
    "fi",
    `exec ${shQuote(realChrome)} ${shQuote(`--host-resolver-rules=MAP 127.0.0.1 127.0.0.1:${forwarderPort}`)} "$@"`,
    "",
  ].join("\n")
  writeFileSync(wrapperPath, wrapper, { mode: 0o755 })
  chmodSync(wrapperPath, 0o755)

  const child = Bun.spawn([process.execPath, join(REPO, "deploy/tests/game-notes.ts")], {
    cwd: REPO,
    stdout: "inherit",
    stderr: "inherit",
    env: {
      ...process.env,
      ICHOR_CHROME: wrapperPath,
    },
  })
  exitCode = await child.exited
} finally {
  stop.abort()
  for (const s of sockets) {
    try { s.destroy() } catch {}
  }
  if (forwarder.listening) await new Promise<void>(res => forwarder.close(() => res()))
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

if (heldCount === 0) {
  console.error("notes-slow: no .js request was held back, so nothing was slowed down.")
  process.exit(exitCode || 1)
}
console.log(`notes-slow: held back ${heldCount} .js request${heldCount === 1 ? "" : "s"} until ${HOLD_MS / 1000}s after the first.`)
process.exit(exitCode)
