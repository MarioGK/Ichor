/**
 * Gate, first start, offline, new version, not found, empty states, Notices, and Share dialog.
 * Drop-in replacements for Gate, NoRooms, Welcome, Notices (app.tsx) and Share (share.tsx).
 */
import { useEffect, useRef, useState } from "react"
import type { Project } from "../../types.ts"
import { fill, type Target } from "../composer.tsx"
import { feel } from "../effects/feel.ts"
import { clearNotice, clearWrong, holds, order, type State } from "../live.ts"
import { go, mark, short, Tile } from "../ui.tsx"
import { Button, Glyph, Plate, Tag } from "./kit.tsx"
import "./gate.css"

const ICHOR_ONE_LINE =
  "Ichor turns your repositories into AI Gods that plan, build, judge and ship quests while you steer."

// ==========================================================================
// 1. GATE — Title screen feel for opening, signing in, no room, or offline
// ==========================================================================

export function Gate({
  live,
  onRetry,
}: {
  live: State
  onRetry?: () => void
}) {
  const retry = () => {
    feel("press")
    if (onRetry) onRetry()
    else if (typeof location !== "undefined") location.reload()
  }

  return (
    <div className="gt-screen" data-gate={live.state}>
      <Plate tone={live.state === "locked" ? "run" : live.state === "closed" ? "wait" : "calm"} cut="lg" pad="lg" className="gt-card">
        <div className="gt-hero">
          <div className="gt-emblem" data-live={live.state === "opening" || undefined}>
            <span className="gt-emblem-ring" aria-hidden="true" />
            <img src={mark} alt="" width={74} height={74} />
          </div>
          <h1 className="gt-title">ICHOR</h1>

          {live.state === "noroom" ? (
            <NoRooms inline />
          ) : live.state === "locked" ? (
            <>
              <p className="gt-lead">{ICHOR_ONE_LINE}</p>
              <p className="gt-dim">Sign in with TerraScale to open your command deck. Only you and invited guests get in.</p>
              <div className="gt-actions">
                <a className="gk-btn" data-kind="main" data-size="lg" href="/auth/login" onClick={() => feel("send")}>
                  <span className="gk-btn-label">Sign in with TerraScale</span>
                </a>
              </div>
              <div className="gt-pillars" aria-label="What Ichor does">
                <div className="gt-pillar">
                  <b>One-tap steer</b>
                  <small>Gold alerts surface only what waits on you.</small>
                </div>
                <div className="gt-pillar">
                  <b>Live Judge rounds</b>
                  <small>Watch builders and Judges work with real proof.</small>
                </div>
                <div className="gt-pillar">
                  <b>Built for phone</b>
                  <small>Command any repo from one thumb in seconds.</small>
                </div>
              </div>
            </>
          ) : live.state === "closed" ? (
            <>
              <Tag tone="wait" size="md">No connection</Tag>
              <p className="gt-lead">Ichor cannot reach the server right now and is trying again automatically.</p>
              <div className="gt-works">
                <span className="gt-works-head">What still works offline</span>
                <ul>
                  <li><span className="gt-works-dot" aria-hidden="true" />Read already-loaded quests, plans and messages</li>
                  <li><span className="gt-works-dot" aria-hidden="true" />Search locally by quest number, hero or setting</li>
                  <li><span className="gt-works-dot" aria-hidden="true" />Write drafts — they stay safe and send when back</li>
                </ul>
              </div>
              <div className="gt-actions">
                <Button kind="quiet" onClick={retry}>Try now</Button>
              </div>
            </>
          ) : (
            <>
              <p className="gt-lead">{ICHOR_ONE_LINE}</p>
              <div className="gt-loader" role="progressbar" aria-label="Opening Ichor">
                <span className="gt-loader-bar" />
              </div>
              <p className="gt-dim" role="status">Waking your Gods…</p>
            </>
          )}
        </div>
      </Plate>
    </div>
  )
}

// ==========================================================================
// 2. NO ROOMS — Signed-in guest without an invitation
// ==========================================================================

export function NoRooms({ inline }: { inline?: boolean }) {
  const content = (
    <div className="gt-hero">
      <Tag tone="wait" size="md">Guest access</Tag>
      <h2 className="gt-subtitle">No room yet</h2>
      <p className="gt-dim">You are signed in, but you are not in any room yet. Ask the owner for an invitation link to join a shared space.</p>
      <form method="post" action="/auth/logout" className="gt-actions">
        <Button type="submit" kind="quiet">Sign out</Button>
      </form>
    </div>
  )
  if (inline) return content
  return (
    <div className="gt-inline-wrap">
      <Plate tone="wait" cut="lg" pad="lg" className="gt-card">{content}</Plate>
    </div>
  )
}

// ==========================================================================
// 3. WELCOME — First start (add first workspace) or all workspaces archived
// ==========================================================================

export function Welcome({
  archived,
  onAdd,
  onRestore,
}: {
  archived: Project[]
  onAdd?: (url: string) => void
  onRestore?: (id: string) => void
}) {
  const [url, setUrl] = useState("")

  if (archived.length > 0) {
    return (
      <div className="gt-inline-wrap">
        <Plate tone="wait" cut="lg" pad="lg" className="gt-card">
          <div className="gt-hero">
            <div className="gt-emblem">
              <span className="gt-emblem-ring" aria-hidden="true" />
              <img src={mark} alt="" width={74} height={74} />
            </div>
            <Tag tone="wait" size="md">All archived</Tag>
            <h2 className="gt-subtitle">Every workspace is archived</h2>
            <p className="gt-dim">Nothing runs for an archived workspace. Bring one back to resume its God, or add a new repository.</p>
            <ul className="gt-archive-list">
              {archived.map(x => (
                <li key={x.id} className="gt-archive-item">
                  <Tile kind="workspace" id={x.id} size={36} surface="plate" />
                  <div className="gt-archive-info">
                    <a href={`#w/${x.id}`}>{x.name}</a>
                    {x.archived ? <small>Archived {short(x.archived)}</small> : null}
                  </div>
                  <Button
                    kind={archived.length === 1 ? "main" : "quiet"}
                    size="sm"
                    onClick={() => {
                      if (onRestore) onRestore(x.id)
                      else order("project", { id: x.id, archived: false })
                    }}
                  >
                    Bring back
                  </Button>
                </li>
              ))}
            </ul>
            <div className="gt-actions">
              <Button kind="quiet" onClick={() => go("settings")}>Open Settings</Button>
              <Button kind="quiet" onClick={() => go("settings/add")}>Add a workspace</Button>
            </div>
          </div>
        </Plate>
      </div>
    )
  }

  return (
    <div className="gt-inline-wrap">
      <Plate tone="run" cut="lg" pad="lg" className="gt-card">
        <div className="gt-hero">
          <div className="gt-emblem" data-live="true">
            <span className="gt-emblem-ring" aria-hidden="true" />
            <img src={mark} alt="" width={74} height={74} />
          </div>
          <Tag tone="run" size="md">First start</Tag>
          <h2 className="gt-subtitle">Wake your first God</h2>
          <p className="gt-lead">{ICHOR_ONE_LINE}</p>
          <p className="gt-dim">First step: paste a Git repository URL below. Ichor clones it and starts its God.</p>
          <form
            className="gt-form"
            onSubmit={e => {
              e.preventDefault()
              const trimmed = url.trim()
              if (!trimmed) return
              feel("send")
              if (onAdd) onAdd(trimmed)
              else order("project", { url: trimmed })
            }}
          >
            <label>
              Repository address
              <input
                name="url"
                className="gt-input"
                required
                autoFocus
                value={url}
                onChange={e => setUrl(e.target.value)}
                placeholder="https://github.com/you/app"
                aria-label="Address of the repository"
                autoCapitalize="none"
                spellCheck={false}
              />
            </label>
            <Button type="submit" kind="main" size="lg" full disabled={!url.trim()}>
              Add the workspace
            </Button>
          </form>
        </div>
      </Plate>
    </div>
  )
}

// ==========================================================================
// 4. NOT FOUND & NEW VERSION — Clean recovery pages
// ==========================================================================

export function NotFound({
  kind = "page",
  name,
  onHome,
  onSearch,
}: {
  kind?: "workspace" | "room" | "quest" | "page"
  name?: string
  onHome?: () => void
  onSearch?: () => void
}) {
  const what = kind === "workspace" ? "workspace" : kind === "room" ? "room" : kind === "quest" ? "quest" : "place"
  return (
    <div className="gt-inline-wrap">
      <Plate tone="wait" cut="lg" pad="lg" className="gt-card" role="status">
        <div className="gt-hero">
          <Tag tone="wait" size="md">Not found</Tag>
          <h2 className="gt-subtitle">That {what} is not here</h2>
          <p className="gt-dim">
            {name ? `“${name}” may have been archived, removed, or moved.` : `This link does not match any active ${what}.`}
          </p>
          <div className="gt-actions">
            <Button kind="main" onClick={() => (onHome ? onHome() : go(""))}>Back to All Gods</Button>
            {onSearch && <Button kind="quiet" onClick={onSearch}>Search</Button>}
          </div>
        </div>
      </Plate>
    </div>
  )
}

export function NewVersion({ onReload }: { onReload?: () => void }) {
  return (
    <Plate tone="done" cut="md" pad="sm" role="status" aria-live="polite">
      <div className="gt-notice" data-tone="done" style={{ border: 0, boxShadow: "none", padding: 0, background: "transparent" }}>
        <div className="gt-notice-body">
          <strong>A new version of Ichor is ready</strong>
          <span className="gt-notice-sub">Finish your draft or reload now to switch cleanly.</span>
        </div>
        <Button kind="main" size="sm" onClick={() => (onReload ? onReload() : location.reload())}>Reload</Button>
      </div>
    </Plate>
  )
}

// ==========================================================================
// 5. NOTICES — Persistent state banners (offline, new version, store, errors)
// ==========================================================================

export function Notices({
  live,
  onReload,
  onClearNotice,
  onClearWrong,
}: {
  live: State
  onReload?: () => void
  onClearNotice?: () => void
  onClearWrong?: () => void
}) {
  const hasAny =
    live.state === "locked" ||
    live.state === "noroom" ||
    live.state === "closed" ||
    (live.state === "open" && !!live.store && !live.store.ok) ||
    live.update ||
    !!live.note ||
    !!live.wrong

  if (!hasAny) return null

  return (
    <div className="gt-notices" aria-label="Status notices">
      {live.state === "locked" && (
        <div className="gt-notice" data-tone="you" role="alert">
          <div className="gt-notice-body">
            <strong>You are signed out.</strong>
            <span className="gt-notice-sub">Showing what was loaded last. Sign in to send orders.</span>
          </div>
          <div className="gt-notice-act">
            <a className="gk-btn" data-kind="you" data-size="sm" href="/auth/login">
              <span className="gk-btn-label">Sign in</span>
            </a>
          </div>
        </div>
      )}

      {live.state === "noroom" && (
        <div className="gt-notice" data-tone="wait" role="alert">
          <div className="gt-notice-body">
            <strong>You are no longer in any room.</strong>
            <span className="gt-notice-sub">Showing what was loaded last.</span>
          </div>
        </div>
      )}

      {live.state === "closed" && (
        <div className="gt-notice" data-tone="wait" role="status">
          <div className="gt-notice-body">
            <strong>No connection — trying again.</strong>
            <span className="gt-notice-sub">Reading, local search and draft messages still work.</span>
          </div>
        </div>
      )}

      {live.state === "open" && live.store && !live.store.ok && (
        <div className="gt-notice" data-tone="wait" role="status" title={live.store.why}>
          <div className="gt-notice-body">
            <strong>The store is not answering.</strong>
            <span className="gt-notice-sub">Changes are kept locally and sent when it returns.</span>
          </div>
        </div>
      )}

      {live.update && (
        <div className="gt-notice" data-tone="done" role="status">
          <div className="gt-notice-body">
            <strong>A new version is ready.</strong>
            <span className="gt-notice-sub">Waiting until you finish typing, or reload now.</span>
          </div>
          <div className="gt-notice-act">
            <Button kind="main" size="sm" onClick={() => (onReload ? onReload() : location.reload())}>Reload</Button>
          </div>
        </div>
      )}

      {live.note && (
        <div className="gt-notice" data-tone="calm" role="status">
          <div className="gt-notice-body">{live.note}</div>
          <button
            type="button"
            className="gt-notice-dismiss"
            aria-label="Dismiss notice"
            onClick={() => {
              feel("close")
              ;(onClearNotice ?? clearNotice)()
            }}
          >
            <Glyph name="close" size={15} />
          </button>
        </div>
      )}

      {live.wrong && (
        <div className="gt-notice" data-tone="bad" role="alert">
          <div className="gt-notice-body">{live.wrong}</div>
          <button
            type="button"
            className="gt-notice-dismiss"
            aria-label="Dismiss error"
            onClick={() => {
              feel("close")
              ;(onClearWrong ?? clearWrong)()
            }}
          >
            <Glyph name="close" size={15} />
          </button>
        </div>
      )}
    </div>
  )
}

// ==========================================================================
// 6. SHARE — Phone share-target picker (exact parity with src/web/share.tsx)
// ==========================================================================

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

  useEffect(() => {
    if (!pending) return
    const hold = () => true
    holds.add(hold)
    return () => { holds.delete(hold) }
  }, [!!pending])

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
  let last = ""
  try { last = localStorage.getItem("last") ?? "" } catch {}
  const lastAt = choices.findIndex(c => `${c.kind}/${c.id}` === last)
  if (lastAt > 0) choices.unshift(...choices.splice(lastAt, 1))

  async function cancel() {
    if (busy) return
    setBusy(true)
    feel("close")
    await caches.delete(SHARE_CACHE).catch(() => {})
    shown.current = undefined
    setPending(undefined)
    setBusy(false)
    prior.current?.focus()
  }

  async function pick(c: Choice) {
    if (!pending || busy) return
    setBusy(true)
    feel("send")
    const chat = c.kind === "r" ? `r:${c.id}` : c.id
    const target: Target = c.kind === "r" ? { room: c.id, project: c.gods.find(id => !live.project.find(p => p.id === id)?.archived) ?? c.gods[0] } : { project: c.id }
    fill(chat, target, { text: pending.text, files: pending.files.map(f => f.file) })
    go(`${c.kind}/${c.id}`)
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

  return (
    <div className="gt-share-back" onMouseDown={e => { if (e.target === e.currentTarget) void cancel() }}>
      <Plate tone="run" cut="lg" className="gt-share">
        <div ref={dialog} role="dialog" aria-modal="true" aria-labelledby="share-title" tabIndex={-1} onKeyDown={onKeyDown} style={{ display: "flex", flexDirection: "column", gap: 12, minHeight: 0, maxHeight: "100%" }}>
          <div className="gt-share-head">
            <h2 id="share-title">Share into Ichor</h2>
            <Tag tone="calm">Draft only</Tag>
          </div>
          {(pending.text || pending.files.length > 0 || pending.skipped.length > 0) && (
            <div className="gt-share-preview">
              {pending.text && <p>{pending.text}</p>}
              {pending.files.length > 0 && (
                <ul className="gt-share-pics">
                  {pending.files.map((f, i) => (
                    <li key={i}>{f.preview ? <img src={f.preview} alt={f.file.name} /> : <small>{f.file.name}</small>}</li>
                  ))}
                </ul>
              )}
              {pending.skipped.length > 0 && (
                <p className="gt-dim" style={{ color: "var(--gold)" }}>
                  Left out: {pending.skipped.map(s => `${s.name} (${s.why})`).join(", ")}.
                </p>
              )}
            </div>
          )}
          {choices.length > 0 ? (
            <ul className="gt-share-list">
              {choices.map((c, i) => (
                <li key={`${c.kind}/${c.id}`}>
                  <button type="button" className="gt-share-row" disabled={busy} onClick={() => void pick(c)}>
                    <Tile kind={c.kind === "r" ? "room" : "workspace"} id={c.id} size={36} surface="plate" />
                    <span className="gt-share-row-info">
                      <b>{c.name}</b>
                      <small>{c.kind === "r" ? "Room" : "God"}</small>
                    </span>
                    {i === 0 && `${c.kind}/${c.id}` === last && <Tag tone="calm">Last used</Tag>}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="gt-dim">No workspace or room to share into yet.</p>
          )}
          <div className="gt-share-foot">
            <Button kind="quiet" disabled={busy} onClick={() => void cancel()}>Cancel</Button>
          </div>
        </div>
      </Plate>
    </div>
  )
}
