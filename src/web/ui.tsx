/** Small pieces that many parts of the page share. */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { badge, needsYou } from "../status.ts"
import type { Leader, Quest, Room } from "../types.ts"
import mark from "./brand/icon.svg"
import { frames, frameStyle, type FrameKind } from "./frames.ts"
import { useProjectLogoId } from "./live.ts"
import { Markdown } from "./markdown.tsx"
import { cachedPlate, cacheKey, measureLogoPlate, resolveGround, useTheme, type PlateKind, type Surface } from "./plate.ts"
import { isBehind } from "./promises.tsx"
import { sigil, sigils, vacant } from "./sigils.ts"

export { mark }
export type { Surface }

// Clean lines in the sharp shapes of the brand.
const paths = {
  back: "M15 4l-8 8 8 8", plus: "M12 4v16M4 12h16", close: "M6 6l12 12M18 6L6 18", down: "M6 9l6 6 6-6",
  send: "M3 11.5L21 3l-6.5 18-3.2-7.6z M11.3 13.4L21 3", clip: "M20 11l-8.3 8.3a5 5 0 01-7-7L13 4a3.4 3.4 0 014.8 4.8L9.5 17a1.7 1.7 0 01-2.4-2.4L14.5 7",
  mic: "M12 3l3 3v6l-3 3-3-3V6z M5 11v1l7 7 7-7v-1 M12 19v3", stop: "M7 7h10v10H7z",
  tune: "M4 7h9M19 7h1M4 17h1M11 17h9M16 4v6M8 14v6", server: "M4 4h16v6H4zM4 14h16v6H4zM7 7h3M7 17h3",
  gear: "M12 2l3 3h4v4l3 3-3 3v4h-4l-3 3-3-3H5v-4l-3-3 3-3V5h4z M12 9l3 3-3 3-3-3z",
  out: "M10 5H4v15h15v-6 M14 4h6v6 M20 4l-9 9", file: "M6 3h9l4 4v14H6z M14 3v5h5",
  folder: "M3 6h7l2 2h9v11H3z",
  quests: "M5 21V3 M5 4h14l-4 4.5 4 4.5H5", chat: "M3 4h18v13h-9l-6 4v-4H3z", list: "M4 6h16M4 12h16M4 18h16",
  map: "M12 3l9 9-9 9-9-9z M12 8.5L15.5 12 12 15.5 8.5 12z M12 3v3 M12 18v3 M3 12h3 M18 12h3",
  more: "M11 5h2v2h-2z M11 11h2v2h-2z M11 17h2v2h-2z",
  fresh: "M4 12a8 8 0 1 1 2.4 5.7M4 7v5h5",
}
export const Icon = ({ name, size = 18 }: { name: keyof typeof paths; size?: number }) =>
  <svg className="icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"><path d={paths[name]} /></svg>

export const needs = (q: Quest) => needsYou(q)
export const busy = (q: Quest) => q.state === "planning" || q.state === "working" || q.state === "judging" || q.state === "pushing" || q.state === "going"
export const over = (q: Quest) => q.state === "delivered" || q.state === "stopped"
export const isShortCheck = (q: Quest) => q.state === "judging" && !!q.short

const stateShapes: Record<Quest["state"], string> = {
  posted: "M3 2.5h10l-2.5 4.5L13 11.5H3V2.5z M3 11.5V14",
  planning: "M8 1.5L14.5 8 8 14.5 1.5 8z M8 4.8v6.4 M4.8 8h6.4",
  asking: "M8 1.5L14.5 8 8 14.5 1.5 8z M8 4.6v4.1 M8 10.6v1.1",
  working: "M3 3.5L7.5 8 3 12.5 M8.5 3.5L13 8l-4.5 4.5",
  judging: "M8 2v12 M2.5 5h11 M5 14h6 M2.5 5L1.3 8.8h2.4z M13.5 5l-1.2 3.8h2.4z",
  "push?": "M3 2.5h10 M8 13.5V5.5 M4.5 9L8 5.5 11.5 9",
  pushing: "M3.5 12L8 7.5 12.5 12 M3.5 7.5L8 3 12.5 7.5",
  going: "M8 5L11 8 8 11 5 8z M3.5 4L1.5 8l2 4 M12.5 4l2 4-2 4",
  delivered: "M8 1.5L14.5 8 8 14.5 1.5 8z M5 8.2l2.1 2.1L11.2 6",
  stuck: "M8 1.5L14 4.8v6.4L8 14.5 2 11.2V4.8z M5.5 5.5l5 5 M10.5 5.5l-5 5",
  paused: "M5 3v10 M11 3v10",
  stopped: "M3.5 3.5h9v9h-9z",
}

export const StateIcon = ({ state, size = 16 }: { state: Quest["state"]; size?: number }) =>
  <svg className="state-icon" width={size} height={size} viewBox="0 0 16 16" aria-hidden="true"><path d={stateShapes[state]} /></svg>

/** A state has a shape as well as a color. The short badge never repeats say()'s sentence. */
export function State({ q, guest, large, waiting }: { q: Quest; guest?: boolean; large?: boolean; waiting?: boolean }) {
  const wantsAsk = !guest && !!q.wants && !over(q)
  const behindWait = !guest && isBehind(q)
  const look = wantsAsk ? "ask" : (behindWait || waiting) ? "wait" : undefined
  const word = badge(q, { guest })
  return <span className="state" data-state={q.state} data-look={look} data-large={large || undefined} data-live={(busy(q) && look !== "wait" && look !== "ask") || undefined}>
    <StateIcon state={q.state} size={large ? 18 : 14} />
    <span className="state-word">{word}</span>
    {!guest && q.state === "judging" && !isShortCheck(q) && q.round > 1 && <span className="state-round">Round {q.round}</span>}
  </span>
}

export const span = (ms: number) => ms < 60e3 ? `${Math.max(0, Math.round(ms / 1e3))} s` : ms < 3600e3 ? `${Math.round(ms / 60e3)} min` : ms < 86400e3 ? `${(ms / 3600e3).toFixed(1)} h` : `${Math.round(ms / 86400e3)} days`
export const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
export function day(at: number) {
  const d = new Date(at), today = new Date(), yesterday = new Date(Date.now() - 86400e3)
  return d.toDateString() === today.toDateString() ? "Today" : d.toDateString() === yesterday.toDateString() ? "Yesterday"
    : d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short", year: d.getFullYear() === today.getFullYear() ? undefined : "numeric" })
}
export const short = (at: number) => new Date(at).toDateString() === new Date().toDateString() ? clock(at) : new Date(at).toLocaleDateString([], { day: "numeric", month: "short" })
export const money = (n?: number) => n === undefined ? "unknown" : `$${n.toFixed(2)}`
export const size = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`
export const safeLink = (url?: string) => url && /^https?:\/\//i.test(url) ? url : undefined

// One clock for every running time on the page.
let tick = Date.now(), timer: ReturnType<typeof setInterval> | undefined
const ticking = new Set<() => void>()
const watch = (f: () => void) => {
  ticking.add(f)
  timer ??= setInterval(() => { tick = Date.now(); for (const g of ticking) g() }, 1000)
  return () => { ticking.delete(f); if (!ticking.size) { clearInterval(timer); timer = undefined } }
}
export const useNow = () => useSyncExternalStore(watch, () => tick, () => tick)

const hash = (s: string) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return Math.abs(h) }
const pick = (id: string) => sigils[hash(id) % sigils.length]!
export const workspaceSigil = pick
export const logoUrl = (projectId: string, logoId: string) => `/logo/${encodeURIComponent(projectId)}/${encodeURIComponent(logoId)}`

/** One framed blood sigil. The frame shape tells the kind of avatar apart at a glance. */
export function Sigil({ kind, src, size, dashed }: { kind: FrameKind; src: string; size: number; dashed?: boolean }) {
  const f = frames[kind]
  return <svg className="sigil" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
    <path d={f.d} fill={frameStyle.fill} stroke={frameStyle.stroke} strokeWidth={frameStyle.strokeWidth} strokeLinejoin={frameStyle.strokeLinejoin} strokeDasharray={dashed ? frameStyle.dash : undefined} />
    <image href={src} x={f.x} y={f.y} width={f.s} height={f.s} />
  </svg>
}

/** One picture of a workspace: an <img> in a fixed square with an automatic contrast plate, or its sigil when absent or broken. */
export function WorkspaceLogo({
  projectId,
  logoId,
  size = 40,
  surface = "ground",
  className,
}: {
  projectId: string
  logoId?: string
  size?: number
  surface?: Surface
  className?: string
}) {
  const theme = useTheme()
  const ground = resolveGround(theme, surface)
  const src = logoId ? logoUrl(projectId, logoId) : undefined
  const key = logoId ? cacheKey(logoId, ground) : ""
  const [failedSrc, setFailedSrc] = useState<string | undefined>()
  const [measured, setMeasured] = useState<{ key: string; kind: PlateKind } | undefined>()
  const imgRef = useRef<HTMLImageElement>(null)
  const failed = !!src && failedSrc === src

  useEffect(() => {
    if (!logoId || !src || failed) return
    const img = imgRef.current
    if (!img || !img.complete) return
    if (img.naturalWidth === 0) {
      setFailedSrc(src)
      return
    }
    const kind = measureLogoPlate(logoId, img, ground)
    setMeasured(prev => (prev?.key === key && prev.kind === kind ? prev : { key, kind }))
  }, [logoId, src, failed, key, ground[0], ground[1], ground[2]])

  if (!logoId || !src || failed) {
    return <Sigil kind="workspace" src={pick(projectId)} size={size} />
  }

  const plate: PlateKind = cachedPlate(logoId, ground) ?? (measured?.key === key ? measured.kind : "none")
  return <span
    className={className ? `logo-tile ${className}` : "logo-tile"}
    data-plate={plate !== "none" ? plate : undefined}
    style={{ width: size, height: size, ["--logo-s" as string]: `${size}px` }}
  >
    <img
      ref={imgRef}
      src={src}
      alt=""
      width={size}
      height={size}
      decoding="async"
      onLoad={e => {
        const kind = measureLogoPlate(logoId, e.currentTarget, ground)
        setMeasured(prev => (prev?.key === key && prev.kind === kind ? prev : { key, kind }))
      }}
      onError={() => setFailedSrc(src)}
    />
  </span>
}

function WorkspaceTile({ id, size, surface }: { id: string; size: number; surface?: Surface }) {
  const logoId = useProjectLogoId(id)
  return <WorkspaceLogo projectId={id} logoId={logoId} size={size} surface={surface} />
}

export const Tile = ({ kind, id, size = 40, surface }: { kind: "workspace" | "room"; id: string; size?: number; surface?: Surface }) =>
  kind === "workspace"
    ? <WorkspaceTile id={id} size={size} surface={surface} />
    : <Sigil kind="room" src={pick(id)} size={size} />
export const Person = ({ id, size = 32 }: { id?: string; size?: number }) =>
  <Sigil kind="person" src={pick(id ?? "")} size={size} />
export const Face = ({ leader, size = 36 }: { leader?: Leader; size?: number }) =>
  <Sigil kind="leader" src={leader ? sigil(leader.avatar) : vacant} size={size} dashed={!leader} />

/** For what cannot be taken back: the first click asks, the second does it. */
export function Sure({ children, ask, onYes, className }: { children: ReactNode; ask: string; onYes: () => void; className?: string }) {
  const [armed, arm] = useState(false)
  useEffect(() => { if (!armed) return; const t = setTimeout(() => arm(false), 4000); return () => clearTimeout(t) }, [armed])
  return <button type="button" className={className} data-armed={armed || undefined} onClick={() => { if (armed) onYes(); arm(!armed) }}>{armed ? ask : children}</button>
}

export function Known({ title, empty, items, forget, open }: { title?: string; empty: string; items: { id: string; name?: string; text: string; note?: string }[]; forget: (id: string) => void; open?: boolean }) {
  const list = !items.length ? <p><small>{empty}</small></p>
    : <ul className="known">{items.map(x => <li key={x.id}>
      <div>{x.name && <b>{x.name}</b>}<Markdown text={x.text} />{x.note && <small>{x.note}</small>}</div>
      <Sure className="quiet" ask="Forget it?" onYes={() => forget(x.id)}>Forget</Sure>
    </li>)}</ul>
  return title ? <details className="known" open={open || undefined}><summary>{title} <span>{items.length}</span></summary>{list}</details> : list
}

/**
 * A field that saves when somebody leaves it or presses Enter, and takes what others change meanwhile.
 * It says "Saved" only when Ichor gives the new value back. `save` answers null when it takes no empty value.
 */
export function Field({ value, save, lines, ...x }: { value: string; save: (v: string) => unknown; lines?: number; placeholder?: string; "aria-label"?: string; inputMode?: "numeric" | "decimal"; maxLength?: number; list?: string }) {
  const [text, write] = useState(value)
  const [saved, setSaved] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const sent = useRef<string | undefined>(undefined)
  useEffect(() => {
    write(value)
    if (sent.current === undefined) return
    if (sent.current === value.trim()) {
      setSaved(true)
      clearTimeout(timer.current)
      timer.current = setTimeout(() => setSaved(false), 2000)
    }
    sent.current = undefined
  }, [value])
  useEffect(() => () => clearTimeout(timer.current), [])
  const done = () => {
    const trimmed = text.trim()
    if (trimmed !== value.trim()) {
      const next = save(trimmed)
      if (next === null) return write(value)
      if (typeof next === "string") write(next)
      if (next) sent.current = typeof next === "string" ? next.trim() : trimmed
      else if (next === "" && !trimmed) sent.current = ""
    }
  }
  const props = { ...x, value: text, spellCheck: !!lines, onBlur: done, onChange: (e: { target: { value: string } }) => { setSaved(false); sent.current = undefined; write(e.target.value) } }
  return <span className="field-wrap" data-lines={lines ? "" : undefined}>
    {lines ? <textarea {...props} rows={lines} />
      : <input {...props} onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); if (e.key === "Escape") { write(value); e.stopPropagation() } }} />}
    {saved && <span className="field-saved" role="status">Saved</span>}
  </span>
}

// --- Where the page is ---

export type Route = { at: "home" | "menu" | "w" | "r" | "servers" | "settings" | "folder"; id: string; view: string; quest: string; target?: string; raw?: string }

/** Encodes a folder file path so its slashes survive the hash route reader. */
export function folderHref(path?: string): string {
  return path ? `#folder/${encodeURIComponent(path)}` : "#folder"
}

function decodeSeg(s: string): string {
  try { return decodeURIComponent(s) } catch { return s }
}

/** Parses a location hash into a Route, supporting both encoded and plain slashes under #folder/. */
export function parseRoute(hash: string): Route {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash
  if (raw === "folder" || raw.startsWith("folder/")) {
    const rest = raw.length > 6 ? raw.slice(7) : ""
    let path = rest
    try { path = decodeURIComponent(rest) } catch {}
    path = path.replace(/^\/+/, "").trim()
    return { at: "folder", id: path, view: "", quest: "", raw }
  }
  const qIdx = raw.indexOf("?")
  const pathPart = qIdx >= 0 ? raw.slice(0, qIdx) : raw
  const queryPart = qIdx >= 0 ? raw.slice(qIdx) : ""
  const [at = "", rawId = "", view = "", rawQuest = "", ...rest] = pathPart.split("/")
  const id = at === "w" || at === "r" ? decodeSeg(rawId) : rawId
  const quest = at === "w" || at === "r" ? decodeSeg(rawQuest) : rawQuest
  const target = rest.length ? `${rest.join("/")}${queryPart}` : undefined
  return at === "w" || at === "r" ? { at, id, view: view || (at === "w" ? "atlas" : "chat"), quest, ...(target && { target }), raw }
    : at === "settings" ? { at: "settings", id, view: "", quest: "", raw }
    : { at: at === "menu" || at === "servers" ? at : "home", id: "", view: "", quest: "", raw }
}
let route: Route, from = ""
function read(): Route {
  if (route && from === location.hash) return route
  from = location.hash
  return route = parseRoute(from)
}
const moved = (f: () => void) => (addEventListener("hashchange", f), () => removeEventListener("hashchange", f))
export const useRoute = () => useSyncExternalStore(moved, read)
export const go = (to: string) => { location.hash = to }

/** The address of a quest page. */
export const questPath = (q: Pick<Quest, "id" | "project">, room?: Pick<Room, "id">) => room ? `r/${room.id}/quest/${q.id}` : `w/${q.project}/quest/${q.id}`
