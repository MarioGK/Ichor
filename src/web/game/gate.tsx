/**
 * Gate title screen, first start, offline, new version, not found, empty scenes, Notices & Share.
 * Uses the night Citadel and empty scenes from src/web/game/sigil/world.ts and icons from icons.ts.
 */
import { useEffect, useRef, useState } from "react"
import type { Project } from "../../types.ts"
import { fill, type Target } from "../composer.tsx"
import { feel } from "../effects/feel.ts"
import { clearNotice, clearWrong, holds, order, type State } from "../live.ts"
import { useTheme } from "../plate.ts"
import { go, mark, short, Tile } from "../ui.tsx"
import { Button, Tag } from "./kit.tsx"
import { uiIcon, type SigilTone } from "./sigil/icons.ts"
import { citadel, emptyScene, mapGround, type EmptySceneName } from "./sigil/world.ts"
import "./gate.css"

const TITLE_SENTENCE = "Say what you want. Your God gets it built, tested and live."

export function useArtTone(): SigilTone {
  const mediaTheme = useTheme()
  const [explicit, setExplicit] = useState<string | undefined>(() =>
    typeof document !== "undefined" ? document.documentElement.dataset.theme : undefined,
  )
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return
    const sync = () => setExplicit(document.documentElement.dataset.theme)
    sync()
    const obs = new MutationObserver(sync)
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] })
    return () => obs.disconnect()
  }, [])
  const theme = explicit === "light" || explicit === "dark" ? explicit : mediaTheme
  return theme === "light" ? "light" : "dark"
}

function SceneArt({ kind, tone }: { kind: EmptySceneName; tone: SigilTone }) {
  return <div className="gt-scene" aria-hidden="true" dangerouslySetInnerHTML={{ __html: emptyScene(kind, { tone }) }} />
}

// ==========================================================================
// 1. GATE — Game title screen: night citadel, mark, one sentence, one button
// ==========================================================================

export function Gate({
  live,
  onRetry,
}: {
  live: State
  onRetry?: () => void
}) {
  const tone = useArtTone()
  const retry = () => {
    feel("press")
    if (onRetry) onRetry()
    else if (typeof location !== "undefined") location.reload()
  }

  return (
    <div className="gt-screen" data-gate={live.state}>
      <div
        className="gt-atlas-bg"
        aria-hidden="true"
        dangerouslySetInnerHTML={{ __html: mapGround("rings", { tone }) }}
      />
      <div className="gt-stage">
        {live.state === "closed" ? (
          <SceneArt kind="no-connection" tone={tone} />
        ) : (
          <div
            className="gt-citadel"
            aria-hidden="true"
            dangerouslySetInnerHTML={{ __html: citadel(6, "night", { tone }) }}
          />
        )}

        <div className="gt-brand">
          <img src={mark} alt="" width={34} height={34} />
          <h1 className="gt-title">ICHOR</h1>
        </div>

        {live.state === "noroom" ? (
          <NoRooms inline />
        ) : live.state === "locked" ? (
          <>
            <p className="gt-lead">{TITLE_SENTENCE}</p>
            <div className="gt-actions">
              <a className="gk-btn" data-kind="main" data-size="lg" href="/auth/login" onClick={() => feel("send")}>
                <span className="gk-btn-label">Sign in with TerraScale</span>
              </a>
            </div>
          </>
        ) : live.state === "closed" ? (
          <>
            <p className="gt-lead">No connection right now. Trying again.</p>
            <div className="gt-works">
              <span className="gt-works-head">What still works offline</span>
              <ul>
                <li><span className="gt-works-dot" aria-hidden="true" />Read loaded quests, plans and messages</li>
                <li><span className="gt-works-dot" aria-hidden="true" />Search quests, heroes and settings locally</li>
                <li><span className="gt-works-dot" aria-hidden="true" />Write drafts — they send when you are back</li>
              </ul>
            </div>
            <div className="gt-actions">
              <Button kind="quiet" onClick={retry}>Try now</Button>
            </div>
          </>
        ) : (
          <>
            <p className="gt-lead">{TITLE_SENTENCE}</p>
            <div className="gt-loader" role="progressbar" aria-label="Opening Ichor">
              <span className="gt-loader-bar" />
            </div>
            <p className="gt-dim" role="status">Waking your Gods…</p>
          </>
        )}
      </div>
    </div>
  )
}

// ==========================================================================
// 2. NO ROOMS — Signed-in guest without an invitation
// ==========================================================================

export function NoRooms({ inline }: { inline?: boolean }) {
  const tone = useArtTone()
  const content = (
    <div className="gt-stage">
      {!inline && <SceneArt kind="no-heroes" tone={tone} />}
      <h2 className="gt-subtitle">No room yet</h2>
      <p className="gt-dim">You are signed in, but you are in no room yet. Ask the owner for an invitation link.</p>
      <form method="post" action="/auth/logout" className="gt-actions">
        <Button type="submit" kind="quiet">Sign out</Button>
      </form>
    </div>
  )
  if (inline) return content
  return <div className="gt-inline-wrap">{content}</div>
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
  const tone = useArtTone()
  const [url, setUrl] = useState("")

  if (archived.length > 0) {
    return (
      <div className="gt-inline-wrap">
        <div className="gt-stage">
          <SceneArt kind="archive" tone={tone} />
          <h2 className="gt-subtitle">Every workspace is archived</h2>
          <p className="gt-dim">Nothing runs while archived. Bring one back, or add a new repository.</p>
          <ul className="gt-archive-list">
            {archived.map(x => (
              <li key={x.id} className="gt-archive-item">
                <Tile kind="workspace" id={x.id} size={34} surface="ground" />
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
      </div>
    )
  }

  return (
    <div className="gt-inline-wrap">
      <div className="gt-stage">
        <SceneArt kind="first-start" tone={tone} />
        <h2 className="gt-subtitle">Wake your first God</h2>
        <p className="gt-lead">{TITLE_SENTENCE}</p>
        <p className="gt-dim">Paste a Git repository address to start.</p>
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
    </div>
  )
}

// ==========================================================================
// 4. NOT FOUND & NEW VERSION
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
  const tone = useArtTone()
  const what = kind === "workspace" ? "workspace" : kind === "room" ? "room" : kind === "quest" ? "quest" : "place"
  return (
    <div className="gt-inline-wrap">
      <div className="gt-stage" role="status">
        <SceneArt kind="no-result" tone={tone} />
        <h2 className="gt-subtitle">That {what} is not here</h2>
        <p className="gt-dim">
          {name ? `“${name}” may have been archived, removed, or moved.` : `This link does not match any active ${what}.`}
        </p>
        <div className="gt-actions">
          <Button kind="main" onClick={() => (onHome ? onHome() : go(""))}>Back to All Gods</Button>
          {onSearch && <Button kind="quiet" onClick={onSearch}>Search</Button>}
        </div>
      </div>
    </div>
  )
}

export function NewVersion({ onReload }: { onReload?: () => void }) {
  return (
    <div className="gt-notice" data-tone="run" role="status" aria-live="polite">
      <div className="gt-notice-body">
        <strong>A new version of Ichor is ready</strong>
        <span className="gt-notice-sub">Finish typing or reload now.</span>
      </div>
      <Button kind="main" size="sm" onClick={() => (onReload ? onReload() : location.reload())}>Reload</Button>
    </div>
  )
}

// ==========================================================================
// 5. NOTICES — Persistent banners (offline, new version, store, errors)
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
  const tone = useArtTone()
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
            <span className="gt-notice-sub">Showing what was loaded last.</span>
          </div>
          <div className="gt-notice-act">
            <a className="gk-btn" data-kind="you" data-size="sm" href="/auth/login">
              <span className="gk-btn-label">Sign in</span>
            </a>
          </div>
        </div>
      )}

      {live.state === "noroom" && (
        <div className="gt-notice" data-tone="calm" role="alert">
          <div className="gt-notice-body">
            <strong>You are no longer in any room.</strong>
            <span className="gt-notice-sub">Showing what was loaded last.</span>
          </div>
        </div>
      )}

      {live.state === "closed" && (
        <div className="gt-notice" data-tone="calm" role="status">
          <div className="gt-notice-body">
            <strong>No connection — trying again.</strong>
            <span className="gt-notice-sub">Reading, local search and draft messages still work.</span>
          </div>
        </div>
      )}

      {live.state === "open" && live.store && !live.store.ok && (
        <div className="gt-notice" data-tone="calm" role="status" title={live.store.why}>
          <div className="gt-notice-body">
            <strong>The store does not answer.</strong>
            <span className="gt-notice-sub">Changes are kept and sent when it returns.</span>
          </div>
        </div>
      )}

      {live.update && (
        <div className="gt-notice" data-tone="run" role="status">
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
            <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: uiIcon("close", { tone, size: 15 }) }} />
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
            <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: uiIcon("close", { tone, size: 15 }) }} />
          </button>
        </div>
      )}
    </div>
  )
}

// ==========================================================================
// 6. SHARE — Phone share-target picker (100% parity with src/web/share.tsx)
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
      <div ref={dialog} className="gt-share" role="dialog" aria-modal="true" aria-labelledby="share-title" tabIndex={-1} onKeyDown={onKeyDown}>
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
                  <Tile kind={c.kind === "r" ? "room" : "workspace"} id={c.id} size={34} surface="plate" />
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
    </div>
  )
}
