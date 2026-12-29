/**
 * Shared sandboxed headless Chrome pool and fingerprinted web bundle cache for deploy/* browser fixtures.
 * Lives outside deploy/tests/ because every file inside deploy/tests/ is executed by `bun run check`.
 */
import { createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { createConnection, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative, resolve } from "node:path"
import { lock } from "./file-lock.ts"

const REPO = resolve(import.meta.dir, "..")
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

/** Returns a copy of `baseEnv` with `DISPLAY` removed so headless Chrome stays strictly headless. */
export function headlessChromeEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(baseEnv)) {
    if (k === "DISPLAY" || v === undefined) continue
    out[k] = v
  }
  return out
}

/** Terminates a child process (and its process group if detached) using event-driven `proc.exited`. */
export async function killProc(proc: Bun.Subprocess | undefined, timeoutMs = 2_000, killGroup = false): Promise<void> {
  if (!proc) return
  if (proc.exitCode !== null) return
  const sendSig = (sig: NodeJS.Signals) => {
    if (killGroup && proc.pid) {
      try { process.kill(-proc.pid, sig); return } catch {}
    }
    try { proc.kill(sig) } catch {}
  }
  sendSig("SIGTERM")
  await Promise.race([proc.exited, Bun.sleep(timeoutMs)])
  if (proc.exitCode === null) {
    sendSig("SIGKILL")
    await Promise.race([proc.exited, Bun.sleep(500)])
  }
}

/** Polls `check()` adaptively (12ms initially, 25ms after 250ms) unless an explicit `interval` is supplied. */
export async function waitUntil<T>(
  check: () => Promise<T>,
  opts: { timeout?: number; interval?: number; label?: string } = {},
): Promise<T> {
  const started = Date.now()
  const end = started + (opts.timeout ?? 10_000)
  for (;;) {
    const val = await check()
    if (val) return val
    const remaining = end - Date.now()
    if (remaining <= 0) break
    const step = opts.interval ?? (Date.now() - started < 250 ? 12 : 25)
    await Bun.sleep(Math.min(step, remaining))
  }
  throw new Error(`Timed out waiting for: ${opts.label ?? "condition"}`)
}

/**
 * Minimal RFC-6455 WebSocket client over `node:net` for local loopback CDP connections.
 * Exposes `ref()` / `unref()` so an idle pooled browser never delays Bun process exit.
 */
export class LocalCdpSocket {
  private socket: Socket
  private buf: Buffer = Buffer.alloc(0)
  private fragOpcode = 0
  private fragChunks: Buffer[] = []
  private closed = false

  onMessage?: (text: string) => void
  onClose?: (reason: string) => void

  private constructor(socket: Socket) {
    this.socket = socket
  }

  static connect(wsUrl: string, timeoutMs = 10_000): Promise<LocalCdpSocket> {
    const u = new URL(wsUrl)
    const host = u.hostname
    const port = Number(u.port) || 80
    const path = `${u.pathname}${u.search}`
    const key = randomBytes(16).toString("base64")
    const expectedAccept = createHash("sha1").update(key + WS_GUID).digest("base64")

    return new Promise((resolveConn, rejectConn) => {
      let settled = false
      const sock = createConnection({ host, port })
      sock.setNoDelay(true)
      const client = new LocalCdpSocket(sock)

      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        sock.destroy()
        rejectConn(new Error(`CDP WebSocket handshake timed out (${wsUrl})`))
      }, timeoutMs)

      let handshakeBuf = Buffer.alloc(0)
      const onHandshakeData = (chunk: Buffer) => {
        handshakeBuf = handshakeBuf.length ? Buffer.concat([handshakeBuf, chunk]) : chunk
        const headerEnd = handshakeBuf.indexOf("\r\n\r\n")
        if (headerEnd < 0) return

        const head = handshakeBuf.subarray(0, headerEnd).toString("latin1")
        const rest = handshakeBuf.subarray(headerEnd + 4)
        sock.off("data", onHandshakeData)

        const lines = head.split("\r\n")
        if (!/^HTTP\/1\.1 101\b/i.test(lines[0] ?? "")) {
          clearTimeout(timer)
          settled = true
          sock.destroy()
          rejectConn(new Error(`CDP WebSocket upgrade failed: ${lines[0] ?? "empty response"}`))
          return
        }
        const acceptLine = lines.find(l => l.toLowerCase().startsWith("sec-websocket-accept:"))
        const gotAccept = acceptLine?.slice(acceptLine.indexOf(":") + 1).trim()
        if (gotAccept !== expectedAccept) {
          clearTimeout(timer)
          settled = true
          sock.destroy()
          rejectConn(new Error("CDP WebSocket upgrade returned invalid Sec-WebSocket-Accept"))
          return
        }

        clearTimeout(timer)
        settled = true
        sock.on("data", data => client.onData(data))
        sock.on("close", () => client.handleClose("CDP socket closed"))
        sock.on("error", err => client.handleClose(`CDP socket error: ${err.message}`))
        resolveConn(client)
        if (rest.length) client.onData(rest)
      }

      sock.on("connect", () => {
        sock.write(
          `GET ${path} HTTP/1.1\r\n` +
          `Host: ${host}:${port}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: ${key}\r\n` +
          `Sec-WebSocket-Version: 13\r\n\r\n`,
        )
      })
      sock.on("data", onHandshakeData)
      sock.once("error", err => {
        if (settled) return
        clearTimeout(timer)
        settled = true
        rejectConn(new Error(`CDP WebSocket connection failed: ${err.message}`))
      })
      sock.once("close", () => {
        if (settled) return
        clearTimeout(timer)
        settled = true
        rejectConn(new Error("CDP WebSocket closed before handshake completed"))
      })
    })
  }

  ref(): void {
    if (!this.closed) this.socket.ref()
  }

  unref(): void {
    if (!this.closed) this.socket.unref()
  }

  sendText(text: string): void {
    if (this.closed) throw new Error("CDP socket closed")
    this.writeFrame(0x1, Buffer.from(text, "utf8"))
  }

  private writeFrame(opcode: number, payload: Buffer): void {
    const len = payload.length
    const mask = randomBytes(4)
    let headerLen = 2
    if (len >= 126 && len <= 65535) headerLen += 2
    else if (len > 65535) headerLen += 8
    const frame = Buffer.allocUnsafe(headerLen + 4 + len)
    frame[0] = 0x80 | (opcode & 0x0f)
    if (len < 126) {
      frame[1] = 0x80 | len
    } else if (len <= 65535) {
      frame[1] = 0x80 | 126
      frame.writeUInt16BE(len, 2)
    } else {
      frame[1] = 0x80 | 127
      frame.writeBigUInt64BE(BigInt(len), 2)
    }
    mask.copy(frame, headerLen)
    const bodyOffset = headerLen + 4
    for (let i = 0; i < len; i++) {
      frame[bodyOffset + i] = payload[i]! ^ mask[i & 3]!
    }
    this.socket.write(frame)
  }

  private onData(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
    let offset = 0
    while (this.buf.length - offset >= 2) {
      const b0 = this.buf[offset]!
      const b1 = this.buf[offset + 1]!
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let pos = offset + 2

      if (payloadLen === 126) {
        if (this.buf.length - pos < 2) break
        payloadLen = this.buf.readUInt16BE(pos)
        pos += 2
      } else if (payloadLen === 127) {
        if (this.buf.length - pos < 8) break
        const bigLen = this.buf.readBigUInt64BE(pos)
        payloadLen = Number(bigLen)
        pos += 8
      }

      const maskLen = masked ? 4 : 0
      if (this.buf.length - pos < maskLen + payloadLen) break

      let payload = this.buf.subarray(pos + maskLen, pos + maskLen + payloadLen)
      if (masked) {
        const mask = this.buf.subarray(pos, pos + 4)
        const unmasked = Buffer.allocUnsafe(payloadLen)
        for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i]! ^ mask[i & 3]!
        payload = unmasked
      }
      offset = pos + maskLen + payloadLen

      if (opcode === 0x8) {
        this.close()
        return
      }
      if (opcode === 0x9) {
        if (!this.closed) this.writeFrame(0xA, payload)
        continue
      }
      if (opcode === 0xA) continue

      if (opcode === 0x0) {
        this.fragChunks.push(Buffer.from(payload))
        if (fin && this.fragOpcode === 0x1) {
          const text = Buffer.concat(this.fragChunks).toString("utf8")
          this.fragChunks = []
          this.fragOpcode = 0
          this.onMessage?.(text)
        }
      } else if (opcode === 0x1) {
        if (fin) {
          this.onMessage?.(payload.toString("utf8"))
        } else {
          this.fragOpcode = 0x1
          this.fragChunks = [Buffer.from(payload)]
        }
      }
    }
    if (offset > 0) {
      this.buf = offset >= this.buf.length ? Buffer.alloc(0) : this.buf.subarray(offset)
    }
  }

  private handleClose(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.onClose?.(reason)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    try { this.writeFrame(0x8, Buffer.alloc(0)) } catch {}
    try { this.socket.destroy() } catch {}
    this.onClose?.("CDP socket closed")
  }
}

export type ChromeLaunchPreset = "page-kit" | "page"

/**
 * Spawns real sandboxed headless Chrome (no `--no-sandbox`, `DISPLAY` unset) with `--remote-debugging-port=0`
 * and resolves as soon as stderr announces the DevTools WebSocket URL.
 */
export async function spawnSandboxedChrome(
  chromeBin: string,
  preset: ChromeLaunchPreset = "page-kit",
): Promise<{ proc: Bun.Subprocess; profileDir: string; wsUrl: string; getStderr: () => string }> {
  const profileDir = mkdtempSync(join(tmpdir(), "ichor-chrome-"))
  const base = basename(chromeBin)
  const isHeadlessShell = base.includes("headless") || chromeBin.includes("headless-shell")
  const extraFlags = preset === "page-kit"
    ? [
        "--disable-background-networking",
        "--disable-sync",
        "--mute-audio",
        "--autoplay-policy=no-user-gesture-required",
        "--blink-settings=primaryPointerType=4,primaryHoverType=2,availablePointerTypes=4,availableHoverTypes=2",
      ]
    : [
        "--hide-scrollbars",
        "--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2",
      ]

  const stderrPath = join(profileDir, "chrome.stderr")
  writeFileSync(stderrPath, "")

  const proc = Bun.spawn([
    chromeBin,
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    "--remote-debugging-port=0",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    ...extraFlags,
    `--user-data-dir=${profileDir}`,
  ], {
    detached: true,
    stdout: "ignore",
    stderr: Bun.file(stderrPath),
    env: headlessChromeEnv(),
  })

  const getStderr = () => {
    try { return readFileSync(stderrPath, "utf8").slice(-4096).trim() } catch { return "" }
  }

  try {
    let wsUrl = ""
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      let text = ""
      try { text = readFileSync(stderrPath, "utf8") } catch {}
      const match = text.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (match?.[1]) {
        wsUrl = match[1]
        break
      }
      if (proc.exitCode !== null) {
        throw new Error(`Chrome exited before DevTools ready (${chromeBin}, exit=${proc.exitCode}): ${text.slice(-4096).trim()}`)
      }
      await Bun.sleep(10)
    }
    if (!wsUrl) {
      throw new Error(`Timed out waiting for Chrome DevTools (${chromeBin}): ${getStderr()}`)
    }
    return { proc, profileDir, wsUrl, getStderr }
  } catch (err) {
    await killProc(proc, 1_000, true)
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    throw err
  }
}

export interface PooledPageSession {
  readonly browserContextId: string
  readonly targetId: string
  readonly sessionId: string
  readonly listeners: Map<string, Set<(params: any) => void>>
  send(method: string, params?: Record<string, unknown>): Promise<any>
  waitEvent(event: string, timeoutMs?: number): { promise: Promise<any>; cancel: () => void }
  close(): Promise<void>
}

class PooledChromeBrowser {
  private proc: Bun.Subprocess
  private profileDir: string
  private socket: LocalCdpSocket
  private nextId = 1
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  private sessionEventHandlers = new Map<string, (method: string, params: any) => void>()
  private browserEventHandlers = new Set<(method: string, params: any) => void>()
  private activePages = 0
  private closed = false
  private onDead: () => void

  constructor(
    proc: Bun.Subprocess,
    profileDir: string,
    socket: LocalCdpSocket,
    onDead: () => void,
  ) {
    this.proc = proc
    this.profileDir = profileDir
    this.socket = socket
    this.onDead = onDead

    socket.onMessage = text => {
      let msg: any
      try { msg = JSON.parse(text) } catch { return }
      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if (msg.error) p.fail(new Error(`CDP ${msg.error.code ?? ""}: ${msg.error.message}`.trim()))
        else p.ok(msg.result)
      } else if (msg.method) {
        if (msg.sessionId) {
          this.sessionEventHandlers.get(msg.sessionId)?.(msg.method, msg.params)
        } else {
          for (const fn of [...this.browserEventHandlers]) fn(msg.method, msg.params)
        }
      }
    }

    socket.onClose = reason => {
      this.handleUnexpectedClose(reason)
    }

    void proc.exited.then(code => {
      if (!this.closed) this.handleUnexpectedClose(`Pooled Chrome exited unexpectedly (code=${code})`)
    })
  }

  get isDead(): boolean {
    return this.closed || this.proc.exitCode !== null
  }

  private handleUnexpectedClose(reason: string): void {
    if (this.closed) return
    this.closed = true
    this.onDead()
    const err = new Error(reason)
    for (const p of this.pending.values()) p.fail(err)
    this.pending.clear()
    for (const fn of [...this.browserEventHandlers]) fn("__closed__", { reason })
    try { process.kill(-this.proc.pid, "SIGKILL") } catch { try { this.proc.kill("SIGKILL") } catch {} }
    try { rmSync(this.profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }) } catch {}
  }

  private rawSend(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    if (this.closed) return Promise.reject(new Error("Pooled Chrome browser is closed"))
    const id = this.nextId++
    return new Promise((ok, fail) => {
      this.pending.set(id, { ok, fail })
      try {
        this.socket.sendText(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
      } catch (err) {
        this.pending.delete(id)
        fail(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private acquireRef(): void {
    if (this.activePages === 0) {
      this.socket.ref()
      this.proc.ref()
    }
    this.activePages++
  }

  private releaseRef(): void {
    this.activePages = Math.max(0, this.activePages - 1)
    if (this.activePages === 0 && !this.closed) {
      this.socket.unref()
      this.proc.unref()
    }
  }

  async openPage(): Promise<PooledPageSession> {
    if (this.isDead) throw new Error("Pooled Chrome browser is not running")
    this.acquireRef()
    let browserContextId = ""
    let targetId = ""
    let sessionId = ""
    const ownedTargets = new Set<string>()
    try {
      const created = await this.rawSend("Target.createBrowserContext", {}) as { browserContextId: string }
      browserContextId = created.browserContextId
      // Each concurrent page gets its own top-level window so parallel `withPage()` calls never hide each other.
      const useOwnWindow = this.activePages > 1
      const target = await this.rawSend("Target.createTarget", {
        url: "about:blank",
        browserContextId,
        ...(useOwnWindow ? { newWindow: true } : {}),
      }) as { targetId: string }
      targetId = target.targetId
      const attached = await this.rawSend("Target.attachToTarget", {
        targetId,
        flatten: true,
      }) as { sessionId: string }
      sessionId = attached.sessionId

      const listeners = new Map<string, Set<(params: any) => void>>()
      const closeWatchers = new Set<(err: Error) => void>()

      const emit = (method: string, params: any) => {
        const set = listeners.get(method)
        if (set) for (const fn of [...set]) fn(params)
      }

      const onBrowserEvent = (method: string, params: any) => {
        if (method === "__closed__") {
          const err = new Error(params?.reason ?? "Pooled Chrome closed")
          for (const w of [...closeWatchers]) w(err)
          return
        }
        if (method.startsWith("Target.")) emit(method, params)
      }

      this.sessionEventHandlers.set(sessionId, emit)
      this.browserEventHandlers.add(onBrowserEvent)

      await Promise.all([
        this.rawSend("Page.enable", {}, sessionId),
        this.rawSend("Runtime.enable", {}, sessionId),
        this.rawSend("DOM.enable", {}, sessionId),
        this.rawSend("Network.enable", {}, sessionId),
      ])

      let pageClosed = false
      const session: PooledPageSession = {
        browserContextId,
        targetId,
        sessionId,
        listeners,
        send: async (method: string, params: Record<string, unknown> = {}) => {
          if (pageClosed) throw new Error(`Page session is closed (attempted ${method})`)
          if (method.startsWith("Browser.")) {
            const p = (method === "Browser.grantPermissions" || method === "Browser.resetPermissions") && params.browserContextId === undefined
              ? { ...params, browserContextId }
              : params
            return await this.rawSend(method, p)
          }
          if (method.startsWith("Target.")) {
            if (method === "Target.createTarget") {
              const p = params.browserContextId === undefined ? { ...params, browserContextId } : params
              const res = await this.rawSend(method, p) as { targetId?: string }
              if (res?.targetId) ownedTargets.add(res.targetId)
              return res
            }
            if (method === "Target.getTargets") {
              const res = await this.rawSend(method, params) as { targetInfos?: Array<{ browserContextId?: string }> }
              if (Array.isArray(res?.targetInfos)) {
                return {
                  ...res,
                  targetInfos: res.targetInfos.filter(t => !t.browserContextId || t.browserContextId === browserContextId),
                }
              }
              return res
            }
            return await this.rawSend(method, params)
          }
          return await this.rawSend(method, params, sessionId)
        },
        waitEvent: (event: string, timeoutMs = 15_000) => {
          let cancel = () => {}
          const promise = new Promise((ok, fail) => {
            if (pageClosed || this.isDead) {
              fail(new Error(`Page closed before CDP event ${event}`))
              return
            }
            const timer = setTimeout(() => { cleanup(); fail(new Error(`Timed out waiting for CDP event ${event}`)) }, timeoutMs)
            const fn = (params: any) => { cleanup(); ok(params) }
            const onErr = (err: Error) => { cleanup(); fail(err) }
            let set = listeners.get(event)
            if (!set) {
              set = new Set()
              listeners.set(event, set)
            }
            set.add(fn)
            closeWatchers.add(onErr)
            const cleanup = () => {
              clearTimeout(timer)
              set?.delete(fn)
              closeWatchers.delete(onErr)
            }
            cancel = cleanup
          })
          return { promise, cancel }
        },
        close: async () => {
          if (pageClosed) return
          pageClosed = true
          const closeErr = new Error("Page closed")
          for (const w of [...closeWatchers]) w(closeErr)
          closeWatchers.clear()
          this.sessionEventHandlers.delete(sessionId)
          this.browserEventHandlers.delete(onBrowserEvent)
          listeners.clear()
          try {
            if (!this.isDead) {
              for (const extra of ownedTargets) {
                await this.rawSend("Target.closeTarget", { targetId: extra }).catch(() => {})
              }
              await this.rawSend("Target.closeTarget", { targetId }).catch(() => {})
              await this.rawSend("Target.disposeBrowserContext", { browserContextId }).catch(() => {})
            }
          } finally {
            this.releaseRef()
          }
        },
      }
      return session
    } catch (err) {
      if (sessionId) this.sessionEventHandlers.delete(sessionId)
      if (!this.isDead) {
        if (targetId) await this.rawSend("Target.closeTarget", { targetId }).catch(() => {})
        if (browserContextId) await this.rawSend("Target.disposeBrowserContext", { browserContextId }).catch(() => {})
      }
      this.releaseRef()
      throw err
    }
  }

  async shutdown(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.onDead()
    try {
      await Promise.race([
        new Promise<void>(resolveClose => {
          try {
            this.socket.sendText(JSON.stringify({ id: this.nextId++, method: "Browser.close", params: {} }))
          } catch {}
          void this.proc.exited.then(() => resolveClose())
        }),
        Bun.sleep(250),
      ])
    } catch {}
    for (const p of this.pending.values()) p.fail(new Error("Pooled Chrome browser shut down"))
    this.pending.clear()
    this.socket.close()
    await killProc(this.proc, 250, true)
    rmSync(this.profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }

  shutdownSync(): void {
    if (this.closed) return
    this.closed = true
    this.onDead()
    try { this.socket.close() } catch {}
    try { process.kill(-this.proc.pid, "SIGKILL") } catch { try { this.proc.kill("SIGKILL") } catch {} }
    try { rmSync(this.profileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 }) } catch {}
  }
}

const pool = new Map<string, Promise<PooledChromeBrowser>>()
const liveBrowsers = new Set<PooledChromeBrowser>()
let exitHooksRegistered = false

function ensureExitHooks(): void {
  if (exitHooksRegistered) return
  exitHooksRegistered = true
  const syncCleanup = () => {
    for (const b of [...liveBrowsers]) b.shutdownSync()
    liveBrowsers.clear()
    pool.clear()
  }
  process.on("beforeExit", () => {
    if (liveBrowsers.size === 0) return
    void closePooledBrowsers()
  })
  process.on("exit", syncCleanup)
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => {
      syncCleanup()
      process.exit(sig === "SIGINT" ? 130 : 143)
    })
  }
}

async function getPooledBrowser(chromeBin: string, preset: ChromeLaunchPreset = "page-kit"): Promise<PooledChromeBrowser> {
  ensureExitHooks()
  const key = `${preset}:${chromeBin}`
  const existing = pool.get(key)
  if (existing) {
    try {
      const browser = await existing
      if (!browser.isDead) return browser
    } catch {}
    pool.delete(key)
  }

  const created = (async () => {
    const launched = await spawnSandboxedChrome(chromeBin, preset)
    try {
      const socket = await LocalCdpSocket.connect(launched.wsUrl)
      let browser!: PooledChromeBrowser
      browser = new PooledChromeBrowser(launched.proc, launched.profileDir, socket, () => {
        liveBrowsers.delete(browser)
        if (pool.get(key) === created) pool.delete(key)
      })
      liveBrowsers.add(browser)
      return browser
    } catch (err) {
      await killProc(launched.proc, 1_000)
      rmSync(launched.profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
      throw err
    }
  })()

  pool.set(key, created)
  try {
    return await created
  } catch (err) {
    if (pool.get(key) === created) pool.delete(key)
    throw err
  }
}

/** Acquires a fresh isolated `BrowserContext` page from the process-local sandboxed Chrome pool. */
export async function acquirePooledPage(
  chromeBin: string,
  preset: ChromeLaunchPreset = "page-kit",
): Promise<PooledPageSession> {
  const browser = await getPooledBrowser(chromeBin, preset)
  try {
    return await browser.openPage()
  } catch (err) {
    // If a warm browser died between uses, retry once against a fresh browser instance.
    if (browser.isDead) {
      const fresh = await getPooledBrowser(chromeBin, preset)
      return await fresh.openPage()
    }
    throw err
  }
}

/** Explicitly shuts down all pooled Chrome instances in this process (useful for tests). */
export async function closePooledBrowsers(): Promise<void> {
  const browsers = [...liveBrowsers]
  liveBrowsers.clear()
  pool.clear()
  await Promise.all(browsers.map(b => b.shutdown()))
}

/** Returns diagnostic info about live pooled Chrome processes (for regression tests). */
export function pooledBrowserStats(): { count: number; pids: number[] } {
  const pids: number[] = []
  for (const b of liveBrowsers) {
    if (!b.isDead) pids.push((b as any).proc.pid)
  }
  return { count: pids.length, pids }
}

/** Computes a fast SHA-256 fingerprint matching `src/bundle.ts` source inputs (`src/`, lockfile, package/tsconfig). */
export function webSourceFingerprint(repoRoot = REPO): string {
  const h = new Bun.CryptoHasher("sha256")
  const rows: string[] = []
  const addFile = (full: string) => {
    try {
      const st = statSync(full)
      if (st.isFile()) rows.push(`${relative(repoRoot, full)}\0${st.size}\0${Math.trunc(st.mtimeMs)}\n`)
    } catch {}
  }
  addFile(join(repoRoot, "bun.lock"))
  addFile(join(repoRoot, "package.json"))
  addFile(join(repoRoot, "tsconfig.json"))
  const walk = (dir: string) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.isFile()) {
        try {
          const st = statSync(full)
          rows.push(`${relative(repoRoot, full)}\0${st.size}\0${Math.trunc(st.mtimeMs)}\n`)
        } catch {}
      }
    }
  }
  walk(join(repoRoot, "src"))
  rows.sort()
  for (const r of rows) h.update(r)
  return h.digest("hex")
}

function cacheRootFor(repoRoot = REPO): string {
  return resolve(process.env.ICHOR_CACHE || join(repoRoot, ".cache"))
}

function pruneOldCacheDirs(parentDir: string, keepName: string, keepCount = 2): void {
  try {
    const entries = readdirSync(parentDir, { withFileTypes: true })
      .filter(e => e.isDirectory() && e.name !== keepName && !e.name.startsWith("."))
      .map(e => {
        const full = join(parentDir, e.name)
        let mtime = 0
        try { mtime = statSync(full).mtimeMs } catch {}
        return { full, mtime }
      })
      .sort((a, b) => b.mtime - a.mtime)
    for (const stale of entries.slice(Math.max(0, keepCount - 1))) {
      rmSync(stale.full, { recursive: true, force: true })
    }
  } catch {}
}

let memoDist: { key: string; dir: string } | undefined

/**
 * Ensures a fingerprinted production web bundle exists on disk for `startIchor()` / `startLive()`,
 * using an advisory flock so parallel test processes build once and reuse the verified bundle.
 */
export async function ensureWebDist(opts: { cwd?: string; env?: Record<string, string> } = {}): Promise<string | undefined> {
  if (opts.env?.ICHOR_DIST || opts.env?.ICHOR_DEV || process.env.ICHOR_DEV) return undefined
  if (opts.cwd && resolve(opts.cwd) !== REPO) return undefined
  if (process.env.ICHOR_DIST && existsSync(join(process.env.ICHOR_DIST, "manifest.json"))) {
    return process.env.ICHOR_DIST
  }

  const fp = webSourceFingerprint(REPO)
  const baseDir = join(cacheRootFor(REPO), "ichor-test-dist")
  const targetDir = join(baseDir, fp)
  const manifestPath = join(targetDir, "manifest.json")

  if (memoDist?.key === `${baseDir}:${fp}` && existsSync(manifestPath)) return memoDist.dir
  if (existsSync(manifestPath)) {
    memoDist = { key: `${baseDir}:${fp}`, dir: targetDir }
    return targetDir
  }

  mkdirSync(baseDir, { recursive: true })
  const guard = await lock(join(baseDir, ".lock"), `ichor-test-dist ${process.pid}`, 120_000)
  try {
    if (!existsSync(manifestPath)) {
      const { writeWebBundle } = await import("../src/bundle.ts")
      await writeWebBundle(targetDir)
      pruneOldCacheDirs(baseDir, fp, 2)
    }
  } finally {
    guard.free()
  }
  memoDist = { key: `${baseDir}:${fp}`, dir: targetDir }
  return targetDir
}

type FakeLiveManifest = {
  files: Array<{ urlPath: string; file: string; type: string }>
}

let memoFakeLive: { key: string; map: Map<string, Blob> } | undefined

function loadFakeLiveFromDir(dir: string): Map<string, Blob> | undefined {
  const manifestPath = join(dir, "manifest.json")
  if (!existsSync(manifestPath)) return undefined
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as FakeLiveManifest
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) return undefined
    const out = new Map<string, Blob>()
    for (const item of manifest.files) {
      const diskPath = join(dir, item.file)
      const st = statSync(diskPath)
      if (!st.isFile() || st.size === 0) return undefined
      out.set(item.urlPath, Bun.file(diskPath, item.type ? { type: item.type } : undefined))
    }
    return out
  } catch {
    return undefined
  }
}

/**
 * Loads or builds the fingerprinted `src/web/index.html` production bundle used by `deploy/fake-live.ts`,
 * caching across processes in `.cache/ichor-fake-live/<fingerprint>` via flock + atomic rename.
 */
export async function loadFakeLiveBundle(repoRoot = REPO): Promise<Map<string, Blob>> {
  const fp = webSourceFingerprint(repoRoot)
  const baseDir = join(cacheRootFor(repoRoot), "ichor-fake-live")
  const targetDir = join(baseDir, fp)
  const cacheKey = `${baseDir}:${fp}`

  if (memoFakeLive?.key === cacheKey) return memoFakeLive.map

  const fast = loadFakeLiveFromDir(targetDir)
  if (fast) {
    memoFakeLive = { key: cacheKey, map: fast }
    return fast
  }

  mkdirSync(baseDir, { recursive: true })
  const guard = await lock(join(baseDir, ".lock"), `ichor-fake-live ${process.pid}`, 120_000)
  try {
    const raced = loadFakeLiveFromDir(targetDir)
    if (raced) {
      memoFakeLive = { key: cacheKey, map: raced }
      return raced
    }

    const built = await Bun.build({
      entrypoints: [join(repoRoot, "src/web/index.html")],
      splitting: true,
      minify: true,
      publicPath: "/",
      define: { "process.env.NODE_ENV": '"production"' },
    })
    if (!built.success) {
      const why = built.logs.map(l => l.message).join("\n")
      throw new Error(`fakeLive Bun.build failed:\n${why}`)
    }

    const tmpDir = `${targetDir}.tmp-${process.pid}-${Date.now()}`
    try {
      mkdirSync(tmpDir, { recursive: true })
      const manifest: FakeLiveManifest = { files: [] }
      const writes: Promise<void>[] = []
      for (const o of built.outputs) {
        const urlPath = o.path.replace(/^\.?\/?/, "/")
        const rel = urlPath.replace(/^\/+/, "")
        const dest = join(tmpDir, rel)
        mkdirSync(dirname(dest), { recursive: true })
        writes.push(Bun.write(dest, o).then(() => {}))
        manifest.files.push({ urlPath, file: rel, type: o.type })
      }
      await Promise.all(writes)
      writeFileSync(join(tmpDir, "manifest.json"), JSON.stringify(manifest))
      try {
        renameSync(tmpDir, targetDir)
      } catch {
        if (!existsSync(join(targetDir, "manifest.json"))) {
          rmSync(targetDir, { recursive: true, force: true })
          renameSync(tmpDir, targetDir)
        }
      }
      pruneOldCacheDirs(baseDir, fp, 2)
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }

    const loaded = loadFakeLiveFromDir(targetDir)
    if (loaded) {
      memoFakeLive = { key: cacheKey, map: loaded }
      return loaded
    }
    const fallback = new Map(built.outputs.map(o => [o.path.replace(/^\.?\/?/, "/"), o as Blob]))
    memoFakeLive = { key: cacheKey, map: fallback }
    return fallback
  } finally {
    guard.free()
  }
}
