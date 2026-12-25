/** Small pieces that many parts of the page share. */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { badge, needsYou } from "../status.ts"
import type { Leader, Quest, Room } from "../types.ts"
import mark from "./brand/icon.svg"
import { frames, frameStyle, type FrameKind } from "./frames.ts"
import { Icon, StateIcon } from "./icons.tsx"
import { useProjectLogoId } from "./live.ts"
import { Markdown } from "./markdown.tsx"
import { cachedPlate, cacheKey, measureLogoPlate, resolveGround, useTheme, type PlateKind, type Surface } from "./plate.ts"
import { isBehind } from "./promises.tsx"
import { folderHref, parseRoute, type Route } from "./routes.ts"
import { sigil, sigils, vacant } from "./sigils.ts"

export { folderHref, Icon, mark, parseRoute, StateIcon }
export type { Route, Surface }

export const needs = (q: Quest) => needsYou(q)
export const busy = (q: Quest) => q.state === "planning" || q.state === "working" || q.state === "judging" || q.state === "pushing" || q.state === "going"
export const over = (q: Quest) => q.state === "delivered" || q.state === "stopped"
export const isShortCheck = (q: Quest) => q.state === "judging" && !!q.short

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
export const safeLink = (url?: string) => url && /^(https?|t3|t3code):/i.test(url) ? url : undefined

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

export function Known({ title, empty, items, forget, open }: { title?: string; empty: string; items: { id: string; name?: string; text: string; note?: string }[]; /** Without it nothing can be taken away here. */ forget?: (id: string) => unknown; open?: boolean }) {
  const list = !items.length ? <p><small>{empty}</small></p>
    : <ul className="known">{items.map(x => <li key={x.id}>
      <div>{x.name && <b>{x.name}</b>}<Markdown text={x.text} />{x.note && <small>{x.note}</small>}</div>
      {forget && <Sure className="quiet" ask="Forget it?" onYes={() => forget(x.id)}>Forget</Sure>}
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
