/**
 * Gate title screen, first start, offline, new version, not found, empty scenes, Notices & Share.
 * Uses the night Citadel and empty scenes from src/web/game/sigil/world.ts and icons from icons.ts.
 */
import { useEffect, useRef, useState } from "react"
import type { Project } from "../../types.ts"
import { openAdd } from "../add.tsx"
import { feel } from "../effects/feel.ts"
import { FileName } from "../filename.tsx"
import { clearNotice, clearWrong, holds, order, type State } from "../live.ts"
import { shareReader, type Pending } from "../share-pending.ts"
import { go, Icon, mark, short, size, Tile } from "../ui.tsx"
import { signInHref } from "../where.ts"
import { SvgArt } from "./art.tsx"
import { Button, pushToast, Tag } from "./kit.tsx"
import { uiIcon, type SigilTone } from "./sigil/icons.ts"
import { citadel, emptyScene, mapGround, type EmptySceneName } from "./sigil/world.ts"
import "./gate.css"

const TITLE_SENTENCE = "Say what you want. Your God gets it built, tested and live."

/** Ichor is always dark. */
export const useArtTone = (): SigilTone => "dark"

function SceneArt({ kind, tone }: { kind: EmptySceneName; tone: SigilTone }) {
  return <div className="gt-scene" aria-hidden="true"><SvgArt svg={emptyScene(kind, { tone })} /></div>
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
        aria-hidden="true"><SvgArt svg={mapGround("rings", { tone })} /></div>
      <div className="gt-stage">
        {live.state === "closed" ? (
          <SceneArt kind="no-connection" tone={tone} />
        ) : (
          <div
            className="gt-citadel"
            aria-hidden="true"><SvgArt svg={citadel(6, "night", { tone })} /></div>
        )}

        <div className="gt-brand">
          <img src={mark} alt="" width={34} height={34} />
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
            <p className="gt-lead">No connection right now. Trying again.</p>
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
        <SceneArt kind="first-start" tone={tone} />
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
