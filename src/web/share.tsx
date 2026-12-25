/** Picks a workspace or room for content shared into Ichor from the phone, and drops it into the composer unsent. */
import { useEffect, useRef, useState } from "react"
import { fill, type Target } from "./composer.tsx"
import { holds, type State } from "./live.ts"
import { go, Tile } from "./ui.tsx"

const SHARE_CACHE = "ichor-share"
const DAY = 24 * 60 * 60 * 1000

type Skipped = { name: string; why: string }
type Stored = {
  at?: unknown
  title?: unknown
  text?: unknown
  url?: unknown
  files?: { key?: unknown; name?: unknown; type?: unknown; size?: unknown }[]
  skipped?: { name?: unknown; why?: unknown }[]
}
type Pending = {
  at: number
  text: string
  files: { file: File; preview?: string }[]
  skipped: Skipped[]
}
type Choice = { kind: "w" | "r"; id: string; name: string; gods: string[] }

/** Joins title, text and link once each, dropping any piece already contained in another. */
function combine(title: string, text: string, url: string) {
  const parts = [title.trim(), text.trim(), url.trim()].filter(Boolean)
  const kept: string[] = []
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!
    const inside = parts.some((other, j) => j !== i && (other === p ? j < i : other.includes(p)))
    if (!inside) kept.push(p)
  }
  return kept.join("\n")
}

async function readPending(): Promise<Pending | undefined> {
  if (typeof caches === "undefined") return
  // Check without opening so Cache Storage stays empty when nothing was shared.
  if (!(await caches.has(SHARE_CACHE).catch(() => false))) return
  const cache = await caches.open(SHARE_CACHE)
  const metaRes = await cache.match("/__share/meta")
  if (!metaRes) { await caches.delete(SHARE_CACHE); return }
  let meta: Stored
  try { meta = await metaRes.json() as Stored } catch { await caches.delete(SHARE_CACHE); return }
  if (typeof meta.at !== "number" || Date.now() - meta.at > DAY) { await caches.delete(SHARE_CACHE); return }
  const text = combine(typeof meta.title === "string" ? meta.title : "", typeof meta.text === "string" ? meta.text : "", typeof meta.url === "string" ? meta.url : "")
  const files: Pending["files"] = []
  for (const item of Array.isArray(meta.files) ? meta.files : []) {
    if (typeof item?.key !== "string") continue
    const res = await cache.match(item.key)
    if (!res) continue
    const blob = await res.blob()
    const type = typeof item.type === "string" && item.type ? item.type : blob.type || "application/octet-stream"
    const name = typeof item.name === "string" && item.name ? item.name : "picture"
    const file = new File([blob], name, { type })
    files.push({ file, preview: /^image\/(?!svg)/.test(type) ? URL.createObjectURL(file) : undefined })
  }
  const skipped: Skipped[] = (Array.isArray(meta.skipped) ? meta.skipped : [])
    .filter(s => typeof s?.name === "string" && typeof s?.why === "string")
    .map(s => ({ name: s.name as string, why: s.why as string }))
  if (!text && !files.length && !skipped.length) { await caches.delete(SHARE_CACHE); return }
  return { at: meta.at, text, files, skipped }
}

const revoke = (p?: Pending) => { for (const f of p?.files ?? []) if (f.preview) URL.revokeObjectURL(f.preview) }

export function Share({ live }: { live: State }) {
  const [pending, setPending] = useState<Pending | undefined>()
  const [busy, setBusy] = useState(false)
  const shown = useRef<number | undefined>(undefined)
  const dialog = useRef<HTMLDivElement>(null)
  const prior = useRef<HTMLElement | null>(null)
  const signedIn = live.seen && !!live.me && live.state !== "locked" && live.state !== "noroom"

  useEffect(() => {
    if (!signedIn) return
    let alive = true, checking = false
    const check = async () => {
      if (checking) return
      checking = true
      try {
        const next = await readPending()
        if (!alive) { revoke(next); return }
        if (!next) return
        if (shown.current === next.at) { revoke(next); return }
        shown.current = next.at
        setPending(old => { revoke(old); return next })
      } finally { checking = false }
    }
    void check()
    const onShow = () => { if (!document.hidden) void check() }
    document.addEventListener("visibilitychange", onShow)
    addEventListener("focus", onShow)
    return () => { alive = false; document.removeEventListener("visibilitychange", onShow); removeEventListener("focus", onShow) }
  }, [signedIn])

  useEffect(() => () => revoke(pending), [pending])

  // Do not reload for a new version while the share dialog is open.
  useEffect(() => {
    if (!pending) return
    const hold = () => true
    holds.add(hold)
    return () => { holds.delete(hold) }
  }, [!!pending])

  // Move focus into the dialog when it opens and restore it on cancel.
  useEffect(() => {
    if (!pending) return
    prior.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const box = dialog.current
    const first = box?.querySelector<HTMLElement>("button:not(:disabled)")
    ;(first ?? box)?.focus()
  }, [pending?.at])

  if (!signedIn || !pending) return null

  const guest = live.me?.role === "guest"
  const choices: Choice[] = [
    ...(guest ? [] : live.project.filter(p => !p.archived).sort((a, b) => a.name.localeCompare(b.name)).map(p => ({ kind: "w" as const, id: p.id, name: p.name, gods: [] as string[] }))),
    ...live.room.filter(r => !r.archived).sort((a, b) => a.name.localeCompare(b.name)).map(r => ({ kind: "r" as const, id: r.id, name: r.name, gods: r.gods })),
  ]
  const last = localStorage.getItem("last") ?? ""
  const lastAt = choices.findIndex(c => `${c.kind}/${c.id}` === last)
  if (lastAt > 0) choices.unshift(...choices.splice(lastAt, 1))

  async function cancel() {
    if (busy) return
    setBusy(true)
    await caches.delete(SHARE_CACHE).catch(() => {})
    shown.current = undefined
    setPending(undefined)
    setBusy(false)
    prior.current?.focus()
  }

  async function pick(c: Choice) {
    if (!pending || busy) return
    setBusy(true)
    const chat = c.kind === "r" ? `r:${c.id}` : c.id
    const target: Target = c.kind === "r" ? { room: c.id, project: c.gods.find(id => !live.project.find(p => p.id === id)?.archived) ?? c.gods[0] } : { project: c.id }
    fill(chat, target, { text: pending.text, files: pending.files.map(f => f.file) })
    go(`${c.kind}/${c.id}`)
    // Remove the waiting share only after the composer holds the text and has started uploading.
    await caches.delete(SHARE_CACHE).catch(() => {})
    shown.current = undefined
    setPending(undefined)
    setBusy(false)
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); void cancel(); return }
    if (e.key !== "Tab") return
    const items = [...(dialog.current?.querySelectorAll<HTMLElement>("button:not(:disabled), [href], [tabindex]:not([tabindex='-1'])") ?? [])]
    if (!items.length) return
    const first = items[0]!, end = items[items.length - 1]!
    if (e.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { e.preventDefault(); end.focus() }
    else if (!e.shiftKey && document.activeElement === end) { e.preventDefault(); first.focus() }
  }

  return <div className="share-back" onMouseDown={e => { if (e.target === e.currentTarget) void cancel() }}>
    <div ref={dialog} className="share" role="dialog" aria-modal="true" aria-labelledby="share-title" tabIndex={-1} onKeyDown={onKeyDown}>
      <h2 id="share-title">Share into Ichor</h2>
      {(pending.text || pending.files.length > 0 || pending.skipped.length > 0) && <div className="share-preview boxed">
        {pending.text && <p>{pending.text}</p>}
        {pending.files.length > 0 && <ul className="share-pics">
          {pending.files.map((f, i) => <li key={i}>{f.preview ? <img src={f.preview} alt={f.file.name} /> : <small>{f.file.name}</small>}</li>)}
        </ul>}
        {pending.skipped.length > 0 && <p className="why">Left out: {pending.skipped.map(s => `${s.name} (${s.why})`).join(", ")}.</p>}
      </div>}
      {choices.length > 0 ? <ul className="share-list">
        {choices.map((c, i) => <li key={`${c.kind}/${c.id}`}>
          <button type="button" className="row-chat" disabled={busy} onClick={() => void pick(c)}>
            <Tile kind={c.kind === "r" ? "room" : "workspace"} id={c.id} />
            <span className="row-body">
              <span className="row-top"><b>{c.name}</b><time>{i === 0 && `${c.kind}/${c.id}` === last ? "Last used" : ""}</time></span>
              <span className="row-bottom"><small>{c.kind === "r" ? "Room" : "Workspace"}</small></span>
            </span>
          </button>
        </li>)}
      </ul> : <p className="dim">No workspace or room to share into yet.</p>}
      <div className="orders"><button type="button" className="quiet" disabled={busy} onClick={() => void cancel()}>Cancel</button></div>
    </div>
  </div>
}
