/**
 * Safe visual attachments and offline HTML-to-PNG previews for God replies and question options.
 * - Image file paths on the God's server reuse src/proof.ts (`pictures`) path, size, and magic-byte guards.
 * - HTML mockups render inside an offline headless Chromium sandbox (JS disabled, network blocked)
 *   and are persisted as ordinary sniffed PNG Media documents served from /media/<id>.
 */
import { existsSync, readdirSync, statSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { basename, join } from "node:path"
import { keep, sniff } from "../media.ts"
import { pictures } from "../proof.ts"
import { validOptionImage } from "../question-options.ts"
import { get, save } from "../store.ts"
import type { Project, Run } from "../types.ts"
import type { Answer } from "./shared.ts"

export type GodVisuals = {
  mediaIds: string[]
  optionImages: Map<string, string>
}

export const EMPTY_VISUALS: GodVisuals = { mediaIds: [], optionImages: new Map() }

const MAX_REPLY_IMAGES = 6
const MAX_OPTION_IMAGES = 9
const MAX_HTML_CHARS = 32_768
const RENDER_TIMEOUT_MS = 20_000

type HtmlJob = {
  key: string
  html: string
  name: string
  width: number
  height: number
}

function clampDim(raw: unknown, fallback: number, min: number, max: number): number {
  const n = typeof raw === "number" ? raw : Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

/** Strips active markup and external resource references before offline headless rendering. */
export function sanitizeRenderHtml(raw: string): string {
  return raw
    .slice(0, MAX_HTML_CHARS)
    .replace(/<(?:script|iframe|object|embed|applet|meta|base|link|form)\b[\s\S]*?(?:<\/(?:script|iframe|object|embed|applet|form)>|>)/gi, "")
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(?:javascript|vbscript|file):/gi, "")
    .replace(/url\s*\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\)/gi, "none")
    .replace(/\b(?:src|href|xlink:href|action|poster|srcset)\s*=\s*(?:"(?:https?:|\/\/|file:)[^"]*"|'(?:https?:|\/\/|file:)[^']*')/gi, "")
}

function buildRenderDocument(snippet: string): string {
  const clean = sanitizeRenderHtml(snippet)
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: #0d0c10;
    color: #ece6dc;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    font-size: 14px;
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
  }
  #ichor-render-root {
    display: flow-root;
    padding: 16px;
    width: 100%;
  }
</style>
</head>
<body><div id="ichor-render-root">${clean}</div></body>
</html>`
}

let cachedChrome: string | null | undefined

function worksAsChrome(bin: string): boolean {
  if (!bin || !existsSync(bin)) return false
  try {
    if (!statSync(bin).isFile()) return false
    return Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" }).exitCode === 0
  } catch {
    return false
  }
}

export function findLocalChrome(): string | undefined {
  if (cachedChrome !== undefined) return cachedChrome ?? undefined
  const candidates: string[] = []
  const envChrome = process.env.ICHOR_CHROME?.trim()
  if (envChrome) {
    candidates.push(envChrome)
    const w = Bun.which(envChrome)
    if (w && w !== envChrome) candidates.push(w)
  }
  for (const name of ["chromium", "google-chrome", "google-chrome-stable", "chromium-browser"]) {
    const p = Bun.which(name)
    if (p) candidates.push(p)
  }
  const homes = new Set<string>()
  if (process.env.HOME) homes.add(process.env.HOME)
  try { homes.add(userInfo().homedir) } catch {}
  homes.add(homedir())
  const subpaths = [
    "chrome-linux64/chrome",
    "chrome-linux/chrome",
    "chrome-headless-shell-linux64/chrome-headless-shell",
    "chrome-linux/headless_shell",
    "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
    "chrome-headless-shell-mac-arm64/chrome-headless-shell",
    "chrome-headless-shell-mac-x64/chrome-headless-shell",
  ]
  for (const h of homes) {
    const t3Root = join(h, ".t3", "tools", "chrome-headless-shell")
    try {
      for (const plat of readdirSync(t3Root)) {
        for (const ver of readdirSync(join(t3Root, plat))) {
          const bin = join(t3Root, plat, ver, "chrome-headless-shell")
          if (existsSync(bin)) candidates.push(bin)
        }
      }
    } catch {}
    const pwRoot = join(h, ".cache", "ms-playwright")
    if (!existsSync(pwRoot)) continue
    let entries: string[] = []
    try { entries = readdirSync(pwRoot) } catch { continue }
    const dirs = entries.filter(e => e.startsWith("chromium")).sort((a, b) => {
      const aNum = Number(a.match(/(\d+)$/)?.[1] ?? 0)
      const bNum = Number(b.match(/(\d+)$/)?.[1] ?? 0)
      return bNum - aNum
    })
    for (const d of dirs) {
      for (const sub of subpaths) {
        const full = join(pwRoot, d, sub)
        if (existsSync(full)) candidates.push(full)
      }
    }
  }
  const seen = new Set<string>()
  for (const c of candidates) {
    if (seen.has(c)) continue
    seen.add(c)
    if (worksAsChrome(c)) {
      cachedChrome = c
      return c
    }
  }
  cachedChrome = null
  return undefined
}

/** Renders one or more HTML snippets to PNG bytes in a single offline headless Chromium session. */
export async function renderHtmlSnippets(jobs: readonly HtmlJob[], timeoutMs = RENDER_TIMEOUT_MS): Promise<Map<string, Uint8Array>> {
  const results = new Map<string, Uint8Array>()
  if (!jobs.length) return results
  const chromeBin = findLocalChrome()
  if (!chromeBin) return results

  const isHeadlessShell = basename(chromeBin).includes("headless")
  const proc = Bun.spawn([
    chromeBin,
    ...(isHeadlessShell ? [] : ["--headless=new"]),
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-javascript",
    "--hide-scrollbars",
    "--mute-audio",
    "--remote-debugging-port=0",
    "about:blank",
  ], { stdout: "pipe", stderr: "pipe", detached: true })

  let ws: WebSocket | undefined
  const deadline = Date.now() + timeoutMs
  try {
    const wsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Chromium startup timed out")), Math.max(1_000, deadline - Date.now()))
      const reader = proc.stderr.getReader()
      const dec = new TextDecoder()
      let buf = ""
      ;(async () => {
        try {
          while (true) {
            const { value, done } = await reader.read()
            if (done) { clearTimeout(timer); reject(new Error("Chromium exited before DevTools ready")); return }
            buf += dec.decode(value, { stream: true })
            const m = /DevTools listening on (ws:\/\/\S+)/.exec(buf)
            if (m) { clearTimeout(timer); resolve(m[1]!); return }
          }
        } catch (err) {
          clearTimeout(timer)
          reject(err)
        } finally {
          reader.releaseLock()
        }
      })()
    })

    const portMatch = /ws:\/\/[^:]+:(\d+)/.exec(wsUrl)
    if (!portMatch) return results
    const port = portMatch[1]!
    const pagesRes = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3_000) })
    const pages = await pagesRes.json() as { type?: string; webSocketDebuggerUrl?: string }[]
    const pageWs = pages.find(p => p.type === "page" && p.webSocketDebuggerUrl)?.webSocketDebuggerUrl
    if (!pageWs) return results

    ws = new WebSocket(pageWs)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP connect timeout")), Math.max(1_000, deadline - Date.now()))
      ws!.onopen = () => { clearTimeout(timer); resolve() }
      ws!.onerror = () => { clearTimeout(timer); reject(new Error("CDP connect error")) }
    })

    let seq = 0
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
    ws.onmessage = ev => {
      try {
        const msg = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message?: string } }
        if (typeof msg.id !== "number") return
        const p = pending.get(msg.id)
        if (!p) return
        pending.delete(msg.id)
        if (msg.error) p.reject(new Error(msg.error.message ?? "CDP error"))
        else p.resolve(msg.result)
      } catch {}
    }
    const cdp = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      const id = ++seq
      const remaining = Math.max(500, deadline - Date.now())
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`CDP ${method} timed out`))
        }, remaining)
        pending.set(id, {
          resolve: v => { clearTimeout(timer); resolve(v as T) },
          reject: e => { clearTimeout(timer); reject(e) },
        })
        ws!.send(JSON.stringify({ id, method, params }))
      })
    }

    await cdp("Page.enable")
    await cdp("DOM.enable")
    await cdp("Network.enable")
    await cdp("Network.setBlockedURLs", { urls: ["http://*", "https://*", "ws://*", "wss://*", "file://*"] })
    await cdp("Emulation.setScriptExecutionDisabled", { value: true })
    await cdp("Emulation.setDefaultBackgroundColorOverride", { color: { r: 13, g: 12, b: 16, a: 1 } })
    const tree = await cdp<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree")
    const frameId = tree.frameTree.frame.id

    for (const job of jobs) {
      if (Date.now() >= deadline) break
      try {
        await cdp("Emulation.setDeviceMetricsOverride", {
          width: job.width,
          height: Math.max(job.height, 960),
          deviceScaleFactor: 2,
          mobile: false,
        })
        await cdp("Page.setDocumentContent", { frameId, html: buildRenderDocument(job.html) })
        // Measure exact #ichor-render-root height via DOM.getBoxModel (zero JS) so previews crop tightly.
        let clipH = job.height
        try {
          const doc = await cdp<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 2 })
          const root = await cdp<{ nodeId: number }>("DOM.querySelector", { nodeId: doc.root.nodeId, selector: "#ichor-render-root" })
          if (root.nodeId) {
            const box = await cdp<{ model?: { height?: number } }>("DOM.getBoxModel", { nodeId: root.nodeId })
            if (box.model?.height && box.model.height > 0) {
              clipH = Math.max(64, Math.min(Math.max(job.height, 960), Math.ceil(box.model.height)))
            }
          }
        } catch {}
        const shot = await cdp<{ data?: string }>("Page.captureScreenshot", {
          format: "png",
          clip: { x: 0, y: 0, width: job.width, height: clipH, scale: 2 },
        })
        if (shot.data) {
          const bytes = new Uint8Array(Buffer.from(shot.data, "base64"))
          if (sniff(bytes.subarray(0, 4096)) === "image/png") results.set(job.key, bytes)
        }
      } catch (err) {
        console.warn("God visual render skipped:", err instanceof Error ? err.message : String(err))
      }
    }
  } catch (err) {
    console.warn("God visual renderer unavailable:", err instanceof Error ? err.message : String(err))
  } finally {
    try { ws?.close() } catch {}
    try { if (proc.pid) process.kill(-proc.pid, "SIGKILL") } catch {}
    try { proc.kill("SIGKILL") } catch {}
  }
  return results
}

function optionEntries(a: Answer): Record<string, unknown>[] {
  const source = Array.isArray(a.options)
    ? a.options
    : Array.isArray(a.answers) && a.answers.some(x => x && typeof x === "object" && !Array.isArray(x) && typeof (x as { label?: unknown }).label === "string")
      ? a.answers
      : []
  return source.filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x))
}

export function hasGodVisuals(a: Answer): boolean {
  if (Array.isArray(a.images) && a.images.length > 0) return true
  if (Array.isArray(a.shots) && a.shots.length > 0) return true
  return optionEntries(a).some(o =>
    (typeof o.image === "string" && o.image.trim().length > 0) ||
    (typeof o.render === "string" && o.render.trim().length > 0),
  )
}

function markPrivate(id: string) {
  const doc = get("media", id)
  if (doc && !doc.ownerOnly) save("media", { ...doc, ownerOnly: true })
}

/**
 * Resolves any server image paths and inline HTML render snippets in a God's Answer into stored Ichor Media IDs.
 * Never throws; invalid or failed visuals are skipped cleanly so the text reply and options always arrive.
 */
export async function resolveGodVisuals(
  p: Project,
  run: Run,
  a: Answer,
  opts?: { private?: boolean },
): Promise<GodVisuals> {
  if (!hasGodVisuals(a)) return EMPTY_VISUALS

  const mediaIds: string[] = []
  const optionImages = new Map<string, string>()
  const replyFileWanted: { file: string; what: string }[] = []
  const htmlJobs: HtmlJob[] = []
  const replyOrder: ({ kind: "file"; index: number } | { kind: "html"; key: string } | { kind: "media"; id: string })[] = []

  const rawReplyImages = [
    ...(Array.isArray(a.images) ? a.images : []),
    ...(Array.isArray(a.shots) ? a.shots : []),
  ]
  for (let i = 0; i < rawReplyImages.length && replyOrder.length < MAX_REPLY_IMAGES; i++) {
    const item = rawReplyImages[i]
    if (typeof item === "string") {
      const s = item.trim()
      if (s.startsWith("/")) {
        replyOrder.push({ kind: "file", index: replyFileWanted.length })
        replyFileWanted.push({ file: s, what: "" })
      } else if (validOptionImage(s)) {
        const doc = get("media", s)
        if (doc && doc.project === p.id && (opts?.private || !doc.ownerOnly)) {
          replyOrder.push({ kind: "media", id: doc.id })
        }
      }
      continue
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const what = typeof rec.what === "string" ? rec.what.trim().slice(0, 120) : ""
    if (typeof rec.file === "string" && rec.file.trim().startsWith("/")) {
      replyOrder.push({ kind: "file", index: replyFileWanted.length })
      replyFileWanted.push({ file: rec.file.trim(), what })
    } else if (typeof rec.html === "string" && rec.html.trim()) {
      const key = `reply:${i}`
      htmlJobs.push({
        key,
        html: rec.html,
        name: what ? `${what.replace(/[^\w.-]+/g, "-").slice(0, 48)}.png` : `preview-${i + 1}.png`,
        width: clampDim(rec.width, 640, 240, 1200),
        height: clampDim(rec.height, 360, 160, 1200),
      })
      replyOrder.push({ kind: "html", key })
    }
  }

  const optFileWanted: { label: string; file: string; what: string }[] = []
  const optHtmlMap = new Map<string, string>()
  const entries = optionEntries(a).slice(0, MAX_OPTION_IMAGES)
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!
    const label = typeof entry.label === "string" ? entry.label.trim() : ""
    if (!label) continue
    if (typeof entry.image === "string" && entry.image.trim()) {
      const img = entry.image.trim()
      if (img.startsWith("/")) {
        optFileWanted.push({ label, file: img, what: label })
      } else if (validOptionImage(img)) {
        const doc = get("media", img)
        if (doc && doc.project === p.id && (opts?.private || !doc.ownerOnly)) {
          optionImages.set(label, doc.id)
        }
      }
    } else if (typeof entry.render === "string" && entry.render.trim()) {
      const key = `opt:${i}`
      htmlJobs.push({
        key,
        html: entry.render,
        name: `${label.replace(/[^\w.-]+/g, "-").slice(0, 48) || `option-${i + 1}`}.png`,
        width: clampDim(entry.width, 400, 240, 960),
        height: clampDim(entry.height, 260, 140, 960),
      })
      optHtmlMap.set(key, label)
    }
  }

  const [fetchedReply, fetchedOpts, renderedMap] = await Promise.all([
    replyFileWanted.length
      ? pictures(run, p.id, replyFileWanted, MAX_REPLY_IMAGES).catch(() => [])
      : Promise.resolve([]),
    optFileWanted.length
      ? pictures(run, p.id, optFileWanted.map(x => ({ file: x.file, what: x.what })), MAX_OPTION_IMAGES).catch(() => [])
      : Promise.resolve([]),
    htmlJobs.length ? renderHtmlSnippets(htmlJobs).catch(() => new Map<string, Uint8Array>()) : Promise.resolve(new Map<string, Uint8Array>()),
  ])

  const renderedIds = new Map<string, string>()
  for (const job of htmlJobs) {
    const bytes = renderedMap.get(job.key)
    if (!bytes) continue
    try {
      const saved = await keep(bytes, { name: job.name, by: "ichor", project: p.id, type: "image/png" })
      if (opts?.private) markPrivate(saved.id)
      renderedIds.set(job.key, saved.id)
    } catch (err) {
      console.warn("Could not store rendered God preview:", err instanceof Error ? err.message : String(err))
    }
  }

  for (const shot of fetchedReply) {
    if (opts?.private) markPrivate(shot.id)
  }
  for (const shot of fetchedOpts) {
    if (opts?.private) markPrivate(shot.id)
  }

  // Pair fetched option shots in order (pictures() preserves order when all succeed; match by index when lengths align).
  if (fetchedOpts.length === optFileWanted.length) {
    for (let i = 0; i < optFileWanted.length; i++) {
      optionImages.set(optFileWanted[i]!.label, fetchedOpts[i]!.id)
    }
  } else if (fetchedOpts.length > 0) {
    for (const shot of fetchedOpts) {
      const match = optFileWanted.find(x => x.what === shot.what && !optionImages.has(x.label))
      if (match) optionImages.set(match.label, shot.id)
    }
  }

  for (const [key, label] of optHtmlMap) {
    const id = renderedIds.get(key)
    if (id && !optionImages.has(label)) optionImages.set(label, id)
  }

  let fetchedReplyIdx = 0
  for (const item of replyOrder) {
    if (item.kind === "media") {
      if (!mediaIds.includes(item.id)) mediaIds.push(item.id)
    } else if (item.kind === "file") {
      const shot = fetchedReply[fetchedReplyIdx++]
      if (shot && !mediaIds.includes(shot.id)) mediaIds.push(shot.id)
    } else if (item.kind === "html") {
      const id = renderedIds.get(item.key)
      if (id && !mediaIds.includes(id)) mediaIds.push(id)
    }
  }

  return { mediaIds, optionImages }
}

/** Merges resolved option media IDs onto a shallow copy of an Answer before calling godChoices(). */
export function attachOptionImages(a: Answer, optionImages: ReadonlyMap<string, string>): Answer {
  if (!optionImages.size) return a
  const mergeList = (list: unknown) => Array.isArray(list)
    ? list.map(item => {
        if (!item || typeof item !== "object" || Array.isArray(item)) return item
        const rec = item as Record<string, unknown>
        const label = typeof rec.label === "string" ? rec.label.trim() : ""
        const id = label ? optionImages.get(label) : undefined
        return id ? { ...rec, image: id } : rec
      })
    : list
  if (Array.isArray(a.options)) return { ...a, options: mergeList(a.options) }
  if (Array.isArray(a.answers)) return { ...a, answers: mergeList(a.answers) }
  return a
}
