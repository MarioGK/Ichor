/**
 * Gate title screen, first start, offline, new version, not found, empty scenes, Notices & Share.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import type { Project } from "../../types.ts"
import { openAdd } from "../add-state.ts"
import { feel } from "../effects/feel.ts"
import { deviceAsksLess, prefs, subscribePrefs, watchDevice } from "../effects/prefs.ts"
import { FileName } from "../filename.tsx"
import { clearNotice, clearWrong, holds, order, retryConnection, type State } from "../live.ts"
import { shareReader, type Pending } from "../share-pending.ts"
import { go, Icon, short, size, Tile } from "../ui.tsx"
import { signInHref } from "../where.ts"
import { SvgArt } from "./art.tsx"
import { Button, pushToast, Tag } from "./kit.tsx"
import { uiIcon, type SigilTone } from "./sigil/icons.ts"
import type { EmptySceneName } from "./sigil/world.ts"
import { ConnectionBar, connectionReason } from "./connection.tsx"
import "./gate.css"

const TITLE_SENTENCE = "Say what you want. Your God gets it built, tested and live."

/** Ichor is always dark. */
export const useArtTone = (): SigilTone => "dark"

let worldMod: typeof import("./sigil/world.ts") | undefined
let worldPending: Promise<typeof import("./sigil/world.ts")> | undefined
const loadWorld = () => worldPending ??= import("./sigil/world.ts").then(m => (worldMod = m), e => { worldPending = undefined; throw e })

function WelcomeScene() {
  return <SceneArt kind="first-start" tone={useArtTone()} />
}

function SceneArt({ kind, tone }: { kind: EmptySceneName; tone: SigilTone }) {
  const [, setTick] = useState(0)
  useEffect(() => {
    if (worldMod) return
    let alive = true
    loadWorld().then(() => { if (alive) setTick(n => n + 1) }, () => {})
    return () => { alive = false }
  }, [])
  return <div className="gt-scene" aria-hidden="true">{worldMod ? <SvgArt svg={worldMod.emptyScene(kind, { tone })} /> : null}</div>
}

const pixelSvg = (body: string) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 36" shape-rendering="crispEdges" aria-hidden="true">${body}</svg>`

// Crisp 32x36 pixel-art opening focal point: stepped forged-silver gateway
// with recessed chamber, luminous crimson ichor drop, and threshold reflection.
const OPENING_GATE_SVG = pixelSvg(
  `<path fill="#0c0c0e" d="M13 8h6v1h-6zM12 9h8v1h-8zM11 10h10v1h-10zM10 11h12v16h-12z"/>` +
  `<path fill="#48484f" d="M5 7h22v1h-22zM6 8h6v1h-6zM20 8h6v1h-6zM12 8h1v1h-1zM19 8h1v1h-1zM11 9h1v1h-1zM20 9h1v1h-1zM10 10h1v1h-1zM21 10h1v1h-1zM5 10h1v17h-1zM26 10h1v17h-1zM9 11h1v16h-1zM22 11h1v16h-1zM5 15h4v1h-4zM23 15h4v1h-4zM5 21h4v1h-4zM23 21h4v1h-4zM1 31h30v1h-30zM2 32h28v1h-28zM4 33h24v1h-24z"/>` +
  `<path fill="#adadb6" d="M12 3h8v1h-8zM9 4h14v1h-14zM6 5h20v1h-20zM4 6h24v1h-24zM3 7h2v1h-2zM27 7h2v1h-2zM6 9h4v18h-4zM22 9h4v18h-4zM10 9h1v1h-1zM21 9h1v1h-1zM4 22h1v6h-1zM27 22h1v6h-1zM3 26h1v3h-1zM28 26h1v3h-1zM3 27h26v1h-26zM2 28h28v1h-28zM1 29h30v2h-30z"/>` +
  `<path fill="#d6d5d7" d="M14 2h4v1h-4zM12 3h5v1h-5zM9 4h9v1h-9zM6 5h14v1h-14zM4 6h18v1h-18zM6 10h2v5h-2zM6 16h2v5h-2zM6 22h2v5h-2zM23 10h1v5h-1zM23 16h1v5h-1zM23 22h1v5h-1zM5 14h5v1h-5zM22 14h5v1h-5zM5 20h5v1h-5zM22 20h5v1h-5zM3 27h26v1h-26zM2 28h10v1h-10zM20 28h10v1h-10zM10 26h12v1h-12z"/>` +
  `<path fill="#faf8f6" d="M15 1h2v1h-2zM14 2h2v1h-2zM12 3h3v1h-3zM9 4h4v1h-4zM6 5h5v1h-5zM4 6h4v1h-4zM6 10h1v4h-1zM6 16h1v4h-1zM6 22h1v4h-1zM5 14h2v1h-2zM5 20h2v1h-2zM3 27h7v1h-7zM22 27h7v1h-7zM1 29h7v1h-7zM24 29h7v1h-7z"/>` +
  `<path fill="#000000" d="M7 11h1v2h-1zM24 11h1v2h-1zM7 17h1v2h-1zM24 17h1v2h-1zM12 27h8v2h-8z"/>`,
)

const OPENING_AURA_SVG = pixelSvg(
  `<path fill="#500a10" d="M12 10h8v1h-8zM11 11h10v2h-10zM10 13h12v10h-12zM11 23h10v3h-10zM13 29h6v1h-6zM14 30h4v1h-4z"/>` +
  `<path fill="#96121b" d="M13 11h6v1h-6zM12 12h8v2h-8zM11 14h10v7h-10zM12 21h8v3h-8zM14 24h4v1h-4zM12 28h8v1h-8zM11 16h1v1h-1zM20 16h1v1h-1z"/>` +
  `<path fill="#cf1420" d="M13 27h6v1h-6zM15 25h2v1h-2z"/>` +
  `<path fill="#f52a35" d="M15 27h2v1h-2zM15 5h2v1h-2z"/>`,
)

const OPENING_DROP_SVG = pixelSvg(
  `<path fill="#500a10" d="M14 22h4v1h-4z"/>` +
  `<path fill="#96121b" d="M18 17h1v3h-1zM13 20h6v1h-6zM13 21h6v1h-6zM14 22h2v1h-2z"/>` +
  `<path fill="#cf1420" d="M15 11h2v1h-2zM14 12h4v2h-4zM13 14h6v6h-6zM14 20h4v1h-4z"/>` +
  `<path fill="#f52a35" d="M15 11h2v2h-2zM14 13h4v1h-4zM13 15h1v5h-1zM18 15h1v2h-1zM12 16h1v3h-1zM19 16h1v3h-1zM14 21h4v1h-4zM15 23h2v1h-2z"/>` +
  `<path fill="#ff5050" d="M15 13h2v2h-2zM14 15h2v3h-2zM14 18h1v1h-1zM15 16h1v1h-1z"/>` +
  `<path fill="#faf8f6" d="M14 15h1v1h-1z"/>`,
)

const subscribeHidden = (cb: () => void) => {
  if (typeof document === "undefined") return () => {}
  document.addEventListener("visibilitychange", cb)
  return () => document.removeEventListener("visibilitychange", cb)
}
const isDocumentHidden = () => typeof document !== "undefined" && document.hidden

function OpeningGate() {
  const fx = useSyncExternalStore(subscribePrefs, prefs, prefs)
  const deviceLess = useSyncExternalStore(watchDevice, deviceAsksLess, () => false)
  const hidden = useSyncExternalStore(subscribeHidden, isDocumentHidden, () => false)
  const still = fx.strength === "none" || (!fx.anyway && deviceLess) || hidden

  return (
    <div className="gt-screen" data-gate="opening">
      <div
        className="gt-opening"
        data-strength={fx.strength}
        data-still={still ? "" : undefined}
      >
        <div className="gt-opening-art" aria-hidden="true">
          <SvgArt svg={OPENING_GATE_SVG} className="gt-opening-layer gt-opening-gate" />
          <SvgArt svg={OPENING_AURA_SVG} className="gt-opening-layer gt-opening-aura" />
          <SvgArt svg={OPENING_DROP_SVG} className="gt-opening-layer gt-opening-drop" />
        </div>
        <div className="gt-opening-mark">
          <h1 className="gt-title gt-opening-title">ICHOR</h1>
          <p className="gt-opening-status" role="status">Opening Ichor…</p>
        </div>
      </div>
    </div>
  )
}

// ==========================================================================
// 1. GATE — Game title screen: one sentence, one button
// ==========================================================================

export function Gate({
  live,
  onRetry,
}: {
  live: State
  onRetry?: () => void
}) {
  const tone = useArtTone()
  if (live.state === "opening") return <OpeningGate />

  const retry = () => {
    feel("press")
    if (onRetry) onRetry()
    else retryConnection()
  }

  return (
    <div className="gt-screen" data-gate={live.state}>
      <div className="gt-stage">
        {live.state === "closed" ? (
          <SceneArt kind="no-connection" tone={tone} />
        ) : (
          <WelcomeScene />
        )}

        <div className="gt-brand">
          <h1 className="gt-title">ICHOR</h1>
        </div>

        {live.state === "nogod" ? (
          <NoGod inline />
        ) : live.state === "locked" ? (
          <>
            <p className="gt-lead">{TITLE_SENTENCE}</p>
            <div className="gt-actions">
              <a className="gk-btn" data-kind="main" data-size="lg" href={signInHref()} onClick={() => feel("send")}>
                <span className="gk-btn-label">Sign in with TerraScale</span>
              </a>
            </div>
          </>
        ) : live.state === "closed" ? (
          <>
            <p className="gt-lead">{connectionReason(live.outage)} Trying again.</p>
            <div className="gt-actions">
              <Button kind="quiet" onClick={retry}>Try now</Button>
            </div>
          </>
        ) : null}
      </div>
    </div>
  )
}

// ==========================================================================
// 2. NO GOD — Signed in, but nobody has added this person yet
// ==========================================================================

export function NoGod({ inline }: { inline?: boolean }) {
  const tone = useArtTone()
  const content = (
    <div className="gt-stage">
      {!inline && <SceneArt kind="no-heroes" tone={tone} />}
      <h2 className="gt-subtitle">No God yet</h2>
      <p className="gt-dim">You are signed in, but nobody has added you to a God yet. Ask the owner to add your email address.</p>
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
  onAdd?: () => void
  onRestore?: (id: string) => void
}) {
  const tone = useArtTone()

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
            <Button kind="quiet" onClick={() => { feel("open"); if (onAdd) onAdd(); else openAdd() }}>Add a workspace</Button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="gt-inline-wrap">
      <div className="gt-stage">
        <WelcomeScene />
        <h2 className="gt-subtitle">Wake your first God</h2>
        <p className="gt-lead">{TITLE_SENTENCE}</p>
        <p className="gt-dim">A workspace is one repository and its God. Add a repository to start.</p>
        <div className="gt-actions">
          <Button kind="main" size="lg" onClick={() => { feel("open"); if (onAdd) onAdd(); else openAdd() }}>
            Add a workspace
          </Button>
        </div>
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
  kind?: "workspace" | "quest" | "page"
  name?: string
  onHome?: () => void
  onSearch?: () => void
}) {
  const tone = useArtTone()
  const what = kind === "workspace" ? "workspace" : kind === "quest" ? "quest" : "place"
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
    live.state === "nogod" ||
    live.state === "closed" ||
    (live.state === "open" && !!live.store && !live.store.ok) ||
    live.update ||
    !!live.note ||
    !!live.wrong

  if (!hasAny) return null

  return (
    <>
    {live.state === "closed" && <ConnectionBar outage={live.outage} />}
    <div className="gt-notices" aria-label="Status notices">
      {live.state === "locked" && (
        <div className="gt-notice" data-tone="you" role="alert">
          <div className="gt-notice-body">
            <strong>You are signed out.</strong>
            <span className="gt-notice-sub">Showing what was loaded last.</span>
          </div>
          <div className="gt-notice-act">
            <a className="gk-btn" data-kind="you" data-size="sm" href={signInHref()}>
              <span className="gk-btn-label">Sign in</span>
            </a>
          </div>
        </div>
      )}

      {live.state === "nogod" && (
        <div className="gt-notice" data-tone="calm" role="alert">
          <div className="gt-notice-body">
            <strong>You no longer belong to any God here.</strong>
            <span className="gt-notice-sub">Showing what was loaded last.</span>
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
            className="icon-button gt-notice-dismiss"
            aria-label="Dismiss notice"
            onClick={() => {
              feel("close")
              ;(onClearNotice ?? clearNotice)()
            }}
          >
            <span aria-hidden="true"><SvgArt svg={uiIcon("close", { tone, size: 15 })} /></span>
          </button>
        </div>
      )}

      {live.wrong && (
        <div className="gt-notice" data-tone="bad" role="alert">
          <div className="gt-notice-body">{live.wrong}</div>
          <button
            type="button"
            className="icon-button gt-notice-dismiss"
            aria-label="Dismiss error"
            onClick={() => {
              feel("close")
              ;(onClearWrong ?? clearWrong)()
            }}
          >
            <span aria-hidden="true"><SvgArt svg={uiIcon("close", { tone, size: 15 })} /></span>
          </button>
        </div>
      )}
    </div>
    </>
  )
}

// ==========================================================================
// 6. SHARE — Phone share-target picker
// ==========================================================================

type Choice = { id: string; name: string }

export function Share({ live }: { live: State }) {
  const [pending, setPending] = useState<Pending | undefined>()
  const [busy, setBusy] = useState(false)
  const reader = useRef<ReturnType<typeof shareReader> | null>(null)
  const dialog = useRef<HTMLDivElement>(null)
  const prior = useRef<HTMLElement | null>(null)
  const signedIn = live.seen && !!live.me && live.state !== "locked" && live.state !== "nogod"

  useEffect(() => {
    setPending(undefined)
    setBusy(false)
    if (!signedIn) return
    const session = shareReader(setPending)
    reader.current = session
    void session.check()
    const onShow = () => { if (!document.hidden) void session.check() }
    document.addEventListener("visibilitychange", onShow)
    addEventListener("focus", onShow)
    return () => {
      session.stop()
      reader.current = null
      document.removeEventListener("visibilitychange", onShow)
      removeEventListener("focus", onShow)
    }
  }, [signedIn])

  useEffect(() => {
    if (!pending) return
    const hold = () => true
    holds.add(hold)
    return () => { holds.delete(hold) }
  }, [!!pending])

  useEffect(() => {
    if (!pending) return
    if (dialog.current?.contains(document.activeElement)) return
    prior.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const box = dialog.current
    const first = box?.querySelector<HTMLElement>("button:not(:disabled)")
    ;(first ?? box)?.focus()
  }, [pending?.id])

  if (!signedIn || !pending) return null

  const hasContent = Boolean(pending.text || pending.files.length > 0)
  const choices: Choice[] = [
    ...live.project.filter(p => !p.archived).sort((a, b) => a.name.localeCompare(b.name)).map(p => ({ id: p.id, name: p.name })),
  ]
  let last = ""
  try { last = localStorage.getItem("last") ?? "" } catch {}
  const lastAt = choices.findIndex(c => `w/${c.id}` === last)
  if (lastAt > 0) choices.unshift(...choices.splice(lastAt, 1))

  async function finish(choice?: Choice) {
    const session = reader.current
    if (!pending || !session?.begin(pending)) return
    setBusy(true)
    feel(choice ? "send" : "close")
    if (choice) {
      try {
        const { fill } = await import("../composer.tsx")
        if (!session.active(pending)) return
        fill(choice.id, { project: choice.id }, { text: pending.text, files: pending.files.map(f => f.file) })
      } catch {
        if (!session.active(pending)) return
        pushToast("Not added yet: no connection. Try again.", { tone: "bad" })
        await session.finish(pending, false)
        if (reader.current === session) setBusy(false)
        return
      }
      go(`w/${choice.id}/chat`)
    }
    await session.finish(pending, true)
    if (reader.current !== session) return
    setBusy(false)
    if (!choice && !session.showing()) prior.current?.focus()
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); void finish(); return }
    if (e.key !== "Tab") return
    const items = [...(dialog.current?.querySelectorAll<HTMLElement>("button:not(:disabled), [href], [tabindex]:not([tabindex='-1'])") ?? [])]
    if (!items.length) return
    const first = items[0]!, end = items[items.length - 1]!
    if (e.shiftKey && (document.activeElement === first || document.activeElement === dialog.current)) { e.preventDefault(); end.focus() }
    else if (!e.shiftKey && document.activeElement === end) { e.preventDefault(); first.focus() }
  }

  return (
    <div className="gt-share-back" onMouseDown={e => { if (e.target === e.currentTarget) void finish() }}>
      <div ref={dialog} className="gt-share" role="dialog" aria-modal="true" aria-labelledby="share-title" tabIndex={-1} onKeyDown={onKeyDown}>
        <div className="gt-share-head">
          <h2 id="share-title">Share into Ichor</h2>
          {hasContent && <Tag tone="calm">Draft only</Tag>}
        </div>
        {pending.error && (
          <p className="gt-share-err" role="alert">{pending.error}</p>
        )}
        {(pending.text || pending.files.length > 0 || pending.skipped.length > 0) && (
          <div className="gt-share-preview">
            {pending.text && <p className="gt-share-text">{pending.text}</p>}
            {pending.files.length > 0 && (
              <ul className="gt-share-files" aria-label="Shared files">
                {pending.files.map((f, i) => (
                  <li key={i} className="gt-share-file" data-kind={f.kind} title={f.odd}>
                    {f.preview ? (
                      <img className="gt-share-thumb" src={f.preview} alt="" />
                    ) : (
                      <span className="gt-share-icon" aria-hidden="true">
                        <Icon name={f.kind === "sound" ? "mic" : "file"} size={18} />
                      </span>
                    )}
                    <span className="gt-share-file-info">
                      <FileName name={f.file.name} className="gt-share-name" />
                      <small className="gt-share-meta gk-num">{f.kindLabel} · {size(f.file.size)}</small>
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {pending.skipped.length > 0 && (
              <p className="gt-share-skip" role="status">
                Left out: {pending.skipped.map(s => `${s.name} (${s.why})`).join(", ")}.
              </p>
            )}
          </div>
        )}
        {hasContent && (choices.length > 0 ? (
          <ul className="gt-share-list">
            {choices.map((c, i) => (
              <li key={`w/${c.id}`}>
                <button type="button" className="gt-share-row" disabled={busy} onClick={() => void finish(c)}>
                  <Tile id={c.id} size={34} surface="plate" />
                  <span className="gt-share-row-info">
                    <b>{c.name}</b>
                    <small>God</small>
                  </span>
                  {i === 0 && `w/${c.id}` === last && <Tag tone="calm">Last used</Tag>}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="gt-dim">No God to share this with yet.</p>
        ))}
        <div className="gt-share-foot">
          <Button kind="quiet" disabled={busy} onClick={() => void finish()}>{hasContent ? "Cancel" : "Close"}</Button>
        </div>
      </div>
    </div>
  )
}
