/**
 * Shared headless Chromium + throwaway Ichor helper for browser tests and screenshot scripts.
 * Lives outside deploy/tests/ because every file inside deploy/tests/ is executed by `bun run check`.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { fakeTs, type FakeTs } from "./fake-ts.ts"
import { findChromium } from "./logo-shots.ts"
import { freePort as pickPort } from "./side.ts"

export { findChromium }

const REPO = resolve(import.meta.dir, "..")

export type SeedDoc = { kind: string; doc: { id: string } & Record<string, unknown> }
export type SeedSession = { token: string; user: string; email: string; via?: string; until?: number }
export type SeedMedia = { id: string; bytes: Uint8Array }

export type StartIchorOptions = {
  /** Optional isolated test entry that installs scripted providers and imports main. */
  entry?: string
  docs?: SeedDoc[]
  sessions?: SeedSession[]
  media?: SeedMedia[]
  ownerEmail?: string
  env?: Record<string, string>
}

export type IchorApp = {
  url: string
  port: number
  key: string
  homeDir: string
  tmp: string
  ts: FakeTs
  seed: (docs: SeedDoc[]) => void
  stop: () => Promise<void>
  restart: () => Promise<void>
  close: () => Promise<void>
}

export type ViewportOptions = {
  width: number
  height: number
  mobile?: boolean
  theme?: "dark" | "light"
  deviceScaleFactor?: number
}

export type BrowserPage = {
  cdp: <T = any>(method: string, params?: Record<string, unknown>) => Promise<T>
  goto: (url: string) => Promise<void>
  reload: () => Promise<void>
  setCookie: (cookie: { name: string; value: string; url: string }) => Promise<void>
  setViewport: (opts: ViewportOptions) => Promise<void>
  setOffline: (offline: boolean) => Promise<void>
  eval: <T = any>(expression: string) => Promise<T>
  waitFor: (expression: string, label: string, timeoutMs?: number) => Promise<void>
  mouseMove: (x: number, y: number) => Promise<void>
  mouseClick: (x: number, y: number) => Promise<void>
  touchStart: (x: number, y: number, id?: number) => Promise<void>
  touchMove: (x: number, y: number, id?: number) => Promise<void>
  touchEnd: () => Promise<void>
  touchTap: (x: number, y: number) => Promise<void>
  touchHold: (x: number, y: number, opts?: { ms?: number; move?: { dx: number; dy: number; atMs?: number }; release?: boolean }) => Promise<void>
  key: (key: string, opts?: { modifiers?: number; code?: string; keyCode?: number; text?: string }) => Promise<void>
  type: (text: string) => Promise<void>
  screenshot: (filePath: string) => Promise<Buffer>
  close: () => Promise<void>
}

export type HeadlessBrowser = {
  newPage: (opts?: Partial<ViewportOptions> & { isolated?: boolean }) => Promise<BrowserPage>
  close: () => Promise<void>
}

export async function freePort(): Promise<number> {
  return pickPort()
}

async function killProc(p: Bun.Subprocess | undefined) {
  if (!p) return
  try { p.kill("SIGTERM") } catch {}
  const end = Date.now() + 2_000
  while (p.exitCode === null && Date.now() < end) await Bun.sleep(25)
  if (p.exitCode === null) {
    try { p.kill("SIGKILL") } catch {}
    await Bun.sleep(50)
  }
}

function writeDocs(ts: FakeTs, docs: SeedDoc[]) {
  for (const d of docs) ts.seed(d.kind, d.doc)
}

function writeSessions(ts: FakeTs, sessions: SeedSession[]) {
  for (const s of sessions) ts.seedSession(s)
}

/** Starts a real Ichor instance backed by a throwaway ICHOR_HOME and fake TerraScale server. */
export async function startIchor(opts: StartIchorOptions = {}): Promise<IchorApp> {
  const tmp = mkdtempSync("/tmp/ichor-page-")
  const homeDir = join(tmp, "ichor")
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })

  const ts = fakeTs()
  if (opts.docs?.length) writeDocs(ts, opts.docs)
  if (opts.sessions?.length) writeSessions(ts, opts.sessions)
  if (opts.media?.length) {
    const mediaDir = join(homeDir, "media")
    mkdirSync(mediaDir, { recursive: true, mode: 0o700 })
    for (const m of opts.media) writeFileSync(join(mediaDir, m.id), m.bytes)
  }

  let port = await freePort()
  let url = `http://127.0.0.1:${port}`
  const ownerEmail = opts.ownerEmail ?? "owner@example.com"
  let proc: Bun.Subprocess | undefined

  const spawn = async () => {
    const child = Bun.spawn([process.execPath, opts.entry ?? "src/main.ts"], {
      cwd: REPO,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH!,
        HOME: tmp,
        ICHOR_HOME: homeDir,
        ICHOR_PORT: String(port),
        ICHOR_HOST: "127.0.0.1",
        ICHOR_ORIGIN: url,
        ICHOR_OWNER: ownerEmail,
        ICHOR_EMPTY: "1",
        ...ts.env,
        ...opts.env,
      },
    })
    proc = child
    // A competing Ichor can also answer /health. Wait for our child's bind first.
    let output = ""
    const decoder = new TextDecoder()
    void child.stdout.pipeTo(new WritableStream({
      write(chunk) {
        if (!output.includes(" listens on ")) output = (output + decoder.decode(chunk, { stream: true })).slice(-4096)
      },
    })).catch(() => {})
    // Ichor bundles its page at the start, which takes far longer on a busy server.
    for (const end = Date.now() + 60_000; Date.now() < end;) {
      if (proc.exitCode !== null) {
        const err = proc.stderr && typeof proc.stderr !== "number" ? await new Response(proc.stderr).text() : ""
        throw new Error(`Ichor exited before ready (${proc.exitCode}): ${err}`)
      }
      if (output.includes(" listens on ") && await fetch(`${url}/health`).then(r => r.ok, () => false)) return
      await Bun.sleep(25)
    }
    throw new Error("Timed out waiting for Ichor /health.")
  }

  try {
    // Another test process can still bind between the probe and Bun.serve.
    // Retry only the initial bind. A restart must keep the existing browser origin.
    for (let attempt = 1; ; attempt++) {
      try {
        await spawn()
        break
      } catch (e) {
        if (attempt >= 3 || opts.env?.ICHOR_PORT || !(e instanceof Error) || !e.message.includes("EADDRINUSE")) throw e
        port = await freePort()
        url = `http://127.0.0.1:${port}`
      }
    }
  } catch (e) {
    await killProc(proc)
    ts.close()
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    throw e
  }
  const key = readFileSync(join(homeDir, "key"), "utf8").trim()

  return {
    url,
    port,
    key,
    homeDir,
    tmp,
    ts,
    seed: docs => writeDocs(ts, docs),
    stop: async () => {
      await killProc(proc)
      proc = undefined
    },
    restart: async () => {
      await killProc(proc)
      proc = undefined
      await spawn()
    },
    close: async () => {
      await killProc(proc)
      proc = undefined
      ts.close()
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    },
  }
}

const KEY_MAP: Record<string, { code: string; keyCode: number; text?: string }> = {
  Tab: { code: "Tab", keyCode: 9 },
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Escape: { code: "Escape", keyCode: 27 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  Backspace: { code: "Backspace", keyCode: 8 },
  " ": { code: "Space", keyCode: 32, text: " " },
}

function keyMeta(key: string) {
  if (KEY_MAP[key]) return KEY_MAP[key]!
  if (/^[a-z]$/i.test(key)) {
    const up = key.toUpperCase()
    return { code: `Key${up}`, keyCode: up.charCodeAt(0), text: key }
  }
  if (/^[0-9]$/.test(key)) {
    return { code: `Digit${key}`, keyCode: key.charCodeAt(0), text: key }
  }
  return { code: key, keyCode: key.length === 1 ? key.charCodeAt(0) : 0, text: key.length === 1 ? key : undefined }
}

/** Starts one headless Chromium instance over CDP with isolated browser contexts per page. */
export async function startBrowser(opts?: { chromeBin?: string }): Promise<HeadlessBrowser> {
  const chromeBin = opts?.chromeBin ?? findChromium()
  if (!chromeBin) throw new Error("Chromium not installed.")

  const profileDir = mkdtempSync("/tmp/ichor-chrome-")
  const isHeadlessShell = basename(chromeBin).includes("headless")
  const chrome = Bun.spawn([
    chromeBin,
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    "--remote-debugging-port=0",
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    "--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2",
    `--user-data-dir=${profileDir}`,
  ], { stdout: "pipe", stderr: "pipe" })

  const wsUrl = await new Promise<string>((res, rej) => {
    let buf = ""
    const dec = new TextDecoder()
    const timer = setTimeout(() => rej(new Error("CDP startup timeout")), 15_000)
    ;(async () => {
      const reader = chrome.stderr.getReader()
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value)
        const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (m) {
          clearTimeout(timer)
          res(m[1]!)
          // Keep draining stderr in background so Chromium never blocks on a full pipe.
          void (async () => { try { while (!(await reader.read()).done) {} } catch {} })()
          return
        }
      }
      clearTimeout(timer)
      rej(new Error(`Chrome exited before CDP ready: ${buf}`))
    })()
  })

  const ws = new WebSocket(wsUrl)
  let nextId = 1
  const pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  ws.onmessage = ev => {
    const m = JSON.parse(String(ev.data))
    if (typeof m.id === "number" && pending.has(m.id)) {
      const p = pending.get(m.id)!
      pending.delete(m.id)
      if (m.error) p.fail(new Error(m.error.message))
      else p.ok(m.result)
    }
  }
  await new Promise<void>((ok, fail) => {
    ws.onopen = () => ok()
    ws.onerror = () => fail(new Error("CDP WebSocket failed"))
  })

  const send = <T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> =>
    new Promise((ok, fail) => {
      const id = nextId++
      pending.set(id, { ok, fail })
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })

  const openPages = new Set<() => Promise<void>>()

  const newPage = async (pageOpts: Partial<ViewportOptions> & { isolated?: boolean } = {}): Promise<BrowserPage> => {
    const isolated = pageOpts.isolated !== false
    let browserContextId: string | undefined
    if (isolated) {
      const created = await send<{ browserContextId: string }>("Target.createBrowserContext")
      browserContextId = created.browserContextId
    }
    const { targetId } = await send<{ targetId: string }>("Target.createTarget", {
      url: "about:blank",
      ...(browserContextId ? { browserContextId } : {}),
    })
    const { sessionId } = await send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
    const cdp = <T = any>(method: string, params: Record<string, unknown> = {}) => send<T>(method, params, sessionId)

    await cdp("Page.enable")
    await cdp("Runtime.enable")
    await cdp("Network.enable")

    let touchEnabled = false
    const setViewport = async (v: ViewportOptions) => {
      const mobile = !!v.mobile
      await cdp("Emulation.setDeviceMetricsOverride", {
        width: v.width,
        height: v.height,
        deviceScaleFactor: v.deviceScaleFactor ?? 1,
        mobile,
      })
      if (mobile !== touchEnabled) {
        await cdp("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
        touchEnabled = mobile
      }
      if (v.theme) {
        await cdp("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: v.theme },
            { name: "prefers-reduced-motion", value: "no-preference" },
          ],
        })
      }
    }

    if (pageOpts.width && pageOpts.height) {
      await setViewport({
        width: pageOpts.width,
        height: pageOpts.height,
        mobile: pageOpts.mobile,
        theme: pageOpts.theme ?? "dark",
        deviceScaleFactor: pageOpts.deviceScaleFactor,
      })
    }

    const evalPage = async <T = any>(expression: string): Promise<T> => {
      const r = await cdp<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? "Runtime.evaluate error")
      }
      return r.result?.value as T
    }

    const waitFor = async (expression: string, label: string, timeoutMs = 10_000) => {
      const end = Date.now() + timeoutMs
      while (Date.now() < end) {
        if (await evalPage<boolean>(`Boolean(${expression})`)) return
        await Bun.sleep(30)
      }
      throw new Error(`Timed out waiting for: ${label}`)
    }

    const touchStart = (x: number, y: number, id = 0) =>
      cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: Math.round(x), y: Math.round(y), id }] })
    const touchMove = (x: number, y: number, id = 0) =>
      cdp("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: Math.round(x), y: Math.round(y), id }] })
    const touchEnd = () =>
      cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })

    let closed = false
    const closePage = async () => {
      if (closed) return
      closed = true
      openPages.delete(closePage)
      try { await send("Target.closeTarget", { targetId }) } catch {}
      if (browserContextId) {
        try { await send("Target.disposeBrowserContext", { browserContextId }) } catch {}
      }
    }
    openPages.add(closePage)

    return {
      cdp,
      goto: async url => { await cdp("Page.navigate", { url }) },
      reload: async () => { await cdp("Page.reload") },
      setCookie: async c => {
        const res = await cdp<{ success: boolean }>("Network.setCookie", c)
        if (!res.success) throw new Error(`Failed to set cookie ${c.name}`)
      },
      setViewport,
      setOffline: async offline => {
        await cdp("Network.emulateNetworkConditions", {
          offline,
          latency: 0,
          downloadThroughput: offline ? 0 : -1,
          uploadThroughput: offline ? 0 : -1,
        })
      },
      eval: evalPage,
      waitFor,
      mouseMove: async (x, y) => { await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(x), y: Math.round(y) }) },
      mouseClick: async (x, y) => {
        const rx = Math.round(x), ry = Math.round(y)
        await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: rx, y: ry })
        await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: rx, y: ry, button: "left", clickCount: 1 })
        await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: rx, y: ry, button: "left", clickCount: 1 })
      },
      touchStart,
      touchMove,
      touchEnd,
      touchTap: async (x, y) => {
        await touchStart(x, y)
        await Bun.sleep(30)
        await touchEnd()
      },
      touchHold: async (x, y, holdOpts = {}) => {
        const ms = holdOpts.ms ?? 520
        const release = holdOpts.release !== false
        await touchStart(x, y)
        if (holdOpts.move) {
          const at = holdOpts.move.atMs ?? Math.floor(ms / 2)
          await Bun.sleep(at)
          await touchMove(x + holdOpts.move.dx, y + holdOpts.move.dy)
          await Bun.sleep(Math.max(0, ms - at))
        } else {
          await Bun.sleep(ms)
        }
        if (release) await touchEnd()
      },
      key: async (k, kOpts = {}) => {
        const meta = keyMeta(k)
        const modifiers = kOpts.modifiers ?? 0
        const code = kOpts.code ?? meta.code
        const keyCode = kOpts.keyCode ?? meta.keyCode
        const text = modifiers & 6 ? undefined : (kOpts.text ?? meta.text)
        await cdp("Input.dispatchKeyEvent", {
          type: text ? "keyDown" : "rawKeyDown",
          key: k,
          code,
          modifiers,
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode,
          ...(text ? { text, unmodifiedText: text } : {}),
        })
        await cdp("Input.dispatchKeyEvent", {
          type: "keyUp",
          key: k,
          code,
          modifiers: 0,
          windowsVirtualKeyCode: keyCode,
          nativeVirtualKeyCode: keyCode,
        })
      },
      type: async text => {
        await cdp("Input.insertText", { text })
      },
      screenshot: async filePath => {
        mkdirSync(dirname(filePath), { recursive: true })
        const { data } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
        const buf = Buffer.from(data, "base64")
        writeFileSync(filePath, buf)
        return buf
      },
      close: closePage,
    }
  }

  return {
    newPage,
    close: async () => {
      for (const fn of [...openPages]) await fn()
      try { ws.close() } catch {}
      await killProc(chrome)
      rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    },
  }
}
