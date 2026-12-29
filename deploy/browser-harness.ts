/** One Chrome per executable and test process. Each page owns a separate CDP connection and browser context. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"

export function headlessChromeEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(Object.entries(baseEnv).filter((pair): pair is [string, string] =>
    pair[0] !== "DISPLAY" && pair[1] !== undefined))
}

export async function killProc(proc: Bun.Subprocess | undefined, timeoutMs = 2_000) {
  if (!proc || proc.exitCode !== null || proc.signalCode) return
  try { proc.kill("SIGTERM") } catch {}
  const timer = setTimeout(() => { try { proc.kill("SIGKILL") } catch {} }, timeoutMs)
  try { await proc.exited } finally { clearTimeout(timer) }
}

export async function waitUntil<T>(check: () => Promise<T>, opts: { timeout?: number; interval?: number; label?: string } = {}) {
  const start = Date.now(), end = start + (opts.timeout ?? 10_000)
  do {
    const value = await check()
    if (value) return value
    const now = Date.now()
    if (now >= end) break
    await Bun.sleep(Math.min(end - now, opts.interval ?? (now - start < 250 ? 15 : 45)))
  } while (true)
  throw new Error("Timed out waiting for: " + (opts.label ?? "condition"))
}

/** Use Bun's WebSocket. A per-page connection can close when idle without closing other pages or keeping Bun alive. */
export class LocalCdpSocket {
  onMessage?: (text: string) => void
  onClose?: (reason: string) => void
  private constructor(private ws: WebSocket) {
    ws.onmessage = event => this.onMessage?.(String(event.data))
    ws.onclose = () => this.onClose?.("CDP socket closed")
    ws.onerror = () => this.onClose?.("CDP socket failed")
  }

  static connect(url: string): Promise<LocalCdpSocket> {
    return new Promise((ok, fail) => {
      const ws = new WebSocket(url)
      const error = () => { clearTimeout(timer); ws.close(); fail(new Error("Cannot connect to Chrome DevTools")) }
      const timer = setTimeout(error, 10_000)
      ws.onerror = ws.onclose = error
      ws.onopen = () => { clearTimeout(timer); ok(new LocalCdpSocket(ws)) }
    })
  }

  sendText(text: string) {
    if (this.ws.readyState !== WebSocket.OPEN) throw new Error("CDP socket is closed")
    this.ws.send(text)
  }

  close() { this.ws.close() }
}

type Chrome = {
  proc: Bun.Subprocess
  profileDir: string
  wsUrl: string
  pages: number
  retired?: boolean
  disposeOnExit(): void
  close(): Promise<void>
}
const live = new Set<Chrome>()
const pool = new Map<string, Promise<Chrome>>()
let listening = false
const ended = (proc: Bun.Subprocess) => proc.exitCode !== null || !!proc.signalCode
const remove = (dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })

/** Only shorten Chrome's Unix socket path. The files remain in the same private directory. */
export function chromeSocketEnv(
  shell: boolean,
  temp = tmpdir(),
  aliasRoot = process.env.ICHOR_SOCKET_ALIAS_ROOT ?? "/var/tmp",
) {
  const env = { ...headlessChromeEnv(), TMPDIR: resolve(temp) }
  let alias: string | undefined
  const limit = process.platform === "darwin" ? 104 : 108
  if (!shell && aliasRoot && aliasRoot !== "none" &&
      Buffer.byteLength(join(env.TMPDIR, ".org.chromium.Chromium.scoped_dir.XXXXXX", "SingletonSocket")) >= limit) {
    alias = mkdtempSync(join(aliasRoot, "ichor-cdp-"))
    env.TMPDIR = join(alias, "t")
    try { symlinkSync(resolve(temp), env.TMPDIR) }
    catch (error) { remove(alias); throw error }
  }
  return {
    env,
    close() {
      if (!alias) return
      remove(alias)
      alias = undefined
    },
  }
}

/** Keep Chrome in the runner's process group so interrupted checks cannot leave a detached browser. */
export async function spawnSandboxedChrome(chromeBin: string, preset: "page-kit" | "page" = "page-kit"): Promise<Chrome> {
  const profileDir = mkdtempSync(join(tmpdir(), "ichor-chrome-"))
  const shell = basename(chromeBin).includes("headless") || chromeBin.includes("headless-shell")
  const log = join(profileDir, "chrome.stderr")
  let socket: ReturnType<typeof chromeSocketEnv> | undefined, started: Bun.Subprocess | undefined
  const cleanup = () => {
    socket?.close()
    remove(profileDir)
  }
  try {
    const temp = join(profileDir, "temp")
    mkdirSync(temp, { mode: 0o700 })
    const aliasRoot = process.env.ICHOR_SOCKET_ALIAS_ROOT ?? "/var/tmp"
    const socketDir = aliasRoot === "none" && !shell &&
      Buffer.byteLength(join(temp, "com.google.Chrome.XXXXXX", "SingletonSocket")) >= (process.platform === "darwin" ? 104 : 108)
      ? tmpdir()
      : temp
    socket = chromeSocketEnv(shell, socketDir, aliasRoot)
    const proc = started = Bun.spawn([
      chromeBin, ...(shell ? [] : ["--headless=new"]), "--remote-debugging-port=0",
      "--disable-gpu", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
      "--disable-background-networking", "--disable-sync",
      ...(preset === "page" ? ["--hide-scrollbars"] : ["--mute-audio", "--autoplay-policy=no-user-gesture-required"]),
      "--blink-settings=primaryPointerType=4,primaryHoverType=2,availablePointerTypes=4,availableHoverTypes=2",
      "--user-data-dir=" + profileDir, "about:blank",
    ], { env: socket.env, stdout: "ignore", stderr: Bun.file(log) })
    const diagnostic = () => { try { return readFileSync(log, "utf8").slice(-2048) } catch { return "" } }
    const wsUrl = await waitUntil(async () => {
      if (ended(proc)) throw new Error("Chrome exited before DevTools started. " + diagnostic())
      let port = "", path = ""
      try { [port = "", path = ""] = readFileSync(join(profileDir, "DevToolsActivePort"), "utf8").trim().split("\n") } catch {}
      if (/^\d+$/.test(port) && /^\/devtools\/browser\/[a-z0-9-]+$/i.test(path)) return "ws://127.0.0.1:" + port + path
      return diagnostic().match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-z0-9-]+)/i)?.[1]
    }, { timeout: 15_000, label: "Chrome DevTools" })
    if (!wsUrl) throw new Error("Missing Chrome DevTools endpoint")
    let closing: Promise<void> | undefined
    const cleaned = proc.exited.then(async () => {
      // Network helpers may flush their private cache just after an abrupt browser crash.
      if (proc.signalCode) await Bun.sleep(180)
      cleanup()
    })
    void cleaned.catch(() => {})
    const browser: Chrome = {
      proc, profileDir, wsUrl, pages: 0,
      disposeOnExit() {
        if (!ended(proc)) try { proc.kill("SIGKILL") } catch {}
        try { cleanup() } catch {}
      },
      close() { return closing ??= killProc(proc, 750).then(() => cleaned) },
    }
    live.add(browser)
    void cleaned.then(() => live.delete(browser), () => live.delete(browser))
    if (!listening) {
      listening = true
      process.on("beforeExit", () => { for (const b of live) void b.close() })
      process.on("exit", () => { for (const b of live) b.disposeOnExit() })
    }
    return browser
  } catch (error) {
    try { await killProc(started, 500) } finally { cleanup() }
    throw error
  }
}

async function pooled(bin: string): Promise<Chrome> {
  const previous = pool.get(bin)
  if (previous) {
    const ready = await previous
    if (!ready.retired && !ended(ready.proc)) return ready
    if (pool.get(bin) !== previous) return pooled(bin)
  }
  const opening = spawnSandboxedChrome(bin)
  pool.set(bin, opening)
  const forget = () => { if (pool.get(bin) === opening) pool.delete(bin) }
  try {
    const browser = await opening
    void browser.proc.exited.then(forget)
    return browser
  } catch (error) { forget(); throw error }
}

export async function closePooledBrowsers() {
  const opening = [...pool.values()]
  pool.clear()
  const ready = await Promise.allSettled(opening)
  await Promise.all(ready.map(result => result.status === "fulfilled" ? result.value.close() : undefined))
}
export function pooledBrowserStats() {
  const pids = [...live].filter(b => !ended(b.proc)).map(b => b.proc.pid)
  return { count: pids.length, pids }
}

type Listener = (params: any) => void
type Pending = { ok: Listener; fail: (e: Error) => void }
export type PooledPageSession = Awaited<ReturnType<typeof acquirePooledPage>>

/** Disk quota tests need a new regular profile. Ordinary pages use a new private context in the local pool. */
export async function acquirePooledPage(chromeBin: string, freshProfile = false) {
  const warm = !freshProfile && pool.has(chromeBin)
  const browser = freshProfile ? await spawnSandboxedChrome(chromeBin) : await pooled(chromeBin)
  try { return await openPage(browser, freshProfile) }
  catch (error) {
    // A dead idle browser can disappear before proc.exited resolves. Never retry page actions or assertions.
    if (!warm || !browser.retired) throw error
    return openPage(await pooled(chromeBin), false)
  }
}

async function openPage(browser: Chrome, freshProfile: boolean) {
  browser.pages++
  browser.proc.ref()
  let socket: LocalCdpSocket | undefined, next = 0, sessionId = "", targetId = "", browserContextId = ""
  const pending = new Map<number, Pending>(), watchers = new Set<(error: Error) => void>()
  const listeners = new Map<string, Set<Listener>>(), attached = new Set<string>()
  let closed = false
  const disconnected = (reason: string) => {
    if (!closed) browser.retired = true
    const error = new Error(reason)
    for (const request of pending.values()) request.fail(error)
    pending.clear()
    for (const stop of [...watchers]) stop(error)
  }
  const raw = (method: string, params: Record<string, unknown> = {}, session?: string): Promise<any> =>
    new Promise((ok, fail) => {
      const id = ++next
      pending.set(id, { ok, fail })
      try { socket!.sendText(JSON.stringify({ id, method, params, sessionId: session })) }
      catch (error) { pending.delete(id); fail(error) }
    })
  const close = async () => {
    if (closed) return
    closed = true
    disconnected("Page closed")
    listeners.clear()
    try {
      if (!browser.retired && browserContextId && !ended(browser.proc)) {
        // disposeOnDetach also covers a crash or an interrupted close.
        const timer = setTimeout(() => socket?.close(), 1000)
        try { await raw("Target.disposeBrowserContext", { browserContextId }).catch(() => {}) }
        finally { clearTimeout(timer) }
      }
    } finally {
      socket?.close()
      browser.pages--
      if (freshProfile || (browser.retired && !browser.pages)) await browser.close()
      else if (!browser.pages && !ended(browser.proc)) browser.proc.unref()
    }
  }
  try {
    socket = await LocalCdpSocket.connect(browser.wsUrl)
    socket.onClose = disconnected
    socket.onMessage = text => {
      const msg = JSON.parse(text)
      const call = pending.get(msg.id)
      if (call) {
        pending.delete(msg.id)
        if (msg.error) call.fail(new Error(msg.error.message))
        else call.ok(msg.result)
      } else if (msg.method && (msg.sessionId === sessionId || (!msg.sessionId && attached.has(msg.params?.sessionId)))) {
        for (const listener of listeners.get(msg.method) ?? []) listener(msg.params)
      }
    }
    if (!freshProfile) browserContextId = (await raw("Target.createBrowserContext", { disposeOnDetach: true })).browserContextId
    const scope = browserContextId ? { browserContextId } : {}
    targetId = (await raw("Target.createTarget", { url: "about:blank", ...scope, ...(browser.pages > 1 ? { newWindow: true } : {}) })).targetId
    sessionId = (await raw("Target.attachToTarget", { targetId, flatten: true })).sessionId
    const targets = async () => {
      const { targetInfos } = await raw("Target.getTargets")
      return targetInfos.filter((t: { browserContextId?: string }) => freshProfile || t.browserContextId === browserContextId)
    }
    const send = async (method: string, params: Record<string, unknown> = {}) => {
      if (closed) throw new Error("Page closed")
      if (params.browserContextId !== undefined && params.browserContextId !== browserContextId)
        throw new Error("Browser context belongs to another page")
      if (method.startsWith("Browser.")) {
        if (!["Browser.grantPermissions", "Browser.resetPermissions", "Browser.setPermission", "Browser.getVersion"].includes(method))
          throw new Error("Cannot change the shared browser")
        return raw(method, method === "Browser.getVersion" ? {} : { ...params, ...scope })
      }
      if (!method.startsWith("Target.")) return raw(method, params, sessionId)
      if (method === "Target.getTargets") return { targetInfos: await targets() }
      if (method === "Target.createTarget") return raw(method, { ...params, ...scope })
      if (method === "Target.detachFromTarget" || method === "Target.sendMessageToTarget") {
        if (!attached.has(String(params.sessionId))) throw new Error("Unknown child session")
        if (method === "Target.detachFromTarget") attached.delete(String(params.sessionId))
        return raw(method, params)
      }
      if (!["Target.attachToTarget", "Target.closeTarget", "Target.activateTarget", "Target.getTargetInfo"].includes(method) ||
          !(await targets()).some((target: { targetId: string }) => target.targetId === params.targetId))
        throw new Error("Target is outside this page")
      const answer = await raw(method, params)
      if (method === "Target.attachToTarget") attached.add(answer.sessionId)
      return answer
    }
    function waitEvent(event: string, timeoutMs = 15_000) {
      const wait = Promise.withResolvers<any>()
      const group = listeners.get(event) ?? new Set<Listener>()
      const receive = (params: any) => { cancel(); wait.resolve(params) }
      const stop = (err: Error) => { cancel(); wait.reject(err) }
      const timer = setTimeout(() => stop(new Error("Timed out waiting for CDP event " + event)), timeoutMs)
      const cancel = () => {
        clearTimeout(timer)
        group.delete(receive)
        watchers.delete(stop)
      }
      listeners.set(event, group)
      group.add(receive)
      watchers.add(stop)
      // A crash can reject both a navigation and its event before the caller reaches the second await.
      void wait.promise.catch(() => {})
      return { promise: wait.promise, cancel }
    }
    await Promise.all(["Page.enable", "Runtime.enable", "DOM.enable", "Network.enable"].map(method => send(method)))
    await send("Page.bringToFront")
    return { targetId, browserContextId, sessionId, listeners, send, waitEvent, close }
  } catch (error) {
    if (!socket) browser.retired = true
    await close()
    throw error
  }
}
