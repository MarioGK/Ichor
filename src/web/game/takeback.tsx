/**
 * "Take it back" on the page of a live quest: the quiet button, the one question before it, and what came of it.
 * The question comes from `q.undo`, so a reload or a second device shows the same. The words are in src/undo-words.ts.
 */
import { useEffect, useId, useRef, useState } from "react"
import { can } from "../../rights.ts"
import type { Quest, Undo } from "../../types.ts"
import { undoView } from "../../undo-words.ts"
import { Dictation, notifySent } from "../dictation.tsx"
import { Icon } from "../icons.tsx"
import { hasText, useKeptTextState } from "../kept-text.ts"
import { Button, Glyph, Plate, Tag } from "./kit.tsx"
import { injectStyleOnce } from "../style-once.ts"
import css from "./takeback.css" with { type: "text" }

injectStyleOnce("takeback", css)

/** An order that nothing answers lets its button be tapped again after this long. */
const ANSWER_MS = 10_000
const PREVIEW_FAILED = "Ichor could not look right now. Nothing was changed."
const MISSING_TOKEN = "Ichor could not prepare a confirmation token. Look again before acting."

type LocalPreview = {
  seq: number
  undo: Undo
  token?: string
}

export type TakeBackProps = {
  q: Quest
  /** The workspace puts its work live somewhere. */
  live?: boolean
  canAct: boolean
  tell: (what: string, text?: string) => boolean
}

export function TakeBack({ q, live, canAct, tell }: TakeBackProps) {
  const u = q.undo
  const may = canAct && !q.report && can(q, "back")
  const [local, setLocal] = useState<LocalPreview>()
  const effectiveUndo = u ?? local?.undo
  const isLocal = !u && !!local
  const rawView = undoView(effectiveUndo ? { n: q.n, undo: effectiveUndo } : { n: q.n, undo: undefined }, { live })
  const missingToken = isLocal && effectiveUndo?.state === "asks" && !!effectiveUndo.found && !local?.token && !!(rawView?.yes || rawView?.make)
  const view = rawView && missingToken
    ? {
        ...rawView,
        warns: rawView.warns.includes(MISSING_TOKEN) ? rawView.warns : [MISSING_TOKEN, ...rawView.warns],
        yes: "Look again",
        make: undefined,
      }
    : rawView
  /** Changes with every answer or local preview update. */
  const source = u ? "q" : local ? `p:${local.seq}` : ""
  const key = effectiveUndo ? `${source} ${effectiveUndo.state} ${effectiveUndo.at} ${effectiveUndo.made ?? ""}` : ""
  const [sent, setSent] = useState<string>()
  const [failed, setFailed] = useState(false)
  const field = `quest ${q.id} repair`
  const [draft, setDraft, draftKey] = useKeptTextState(field)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const [writing, setWriting] = useState(() => hasText(field))
  const [prevDraftKey, setPrevDraftKey] = useState(draftKey)
  if (prevDraftKey !== draftKey) {
    setPrevDraftKey(draftKey)
    const nextWriting = hasText(field)
    if (writing !== nextWriting) setWriting(nextWriting)
  }
  const titleId = useId()
  const card = useRef<HTMLDivElement>(null)
  const openRef = useRef<HTMLDivElement>(null)
  const repairRef = useRef<HTMLDivElement>(null)
  const textRef = useRef<HTMLTextAreaElement>(null)
  const abortRef = useRef<AbortController | null>(null)
  const reqIdRef = useRef(0)
  const activeQuestRef = useRef(q.id)
  activeQuestRef.current = q.id
  /** The owner opened the question here, so the focus follows it. */
  const tapped = useRef(false)
  const closing = useRef(false)
  const asked = effectiveUndo?.state === "looking" || effectiveUndo?.state === "asks"
  const waiting = sent !== undefined && sent === key

  const abortPreview = () => {
    reqIdRef.current++
    abortRef.current?.abort()
    abortRef.current = null
  }

  useEffect(() => {
    abortPreview()
    setLocal(undefined)
    setSent(undefined)
    setFailed(false)
    closing.current = false
    tapped.current = false
    return () => abortPreview()
  }, [q.id])

  const hasPersistedUndo = Boolean(u)
  useEffect(() => {
    if (!hasPersistedUndo) return
    abortPreview()
    setLocal(undefined)
  }, [hasPersistedUndo])

  useEffect(() => {
    setSent(undefined)
    setFailed(false)
  }, [key])

  useEffect(() => {
    if (sent === undefined) return
    const t = setTimeout(() => setSent(undefined), ANSWER_MS)
    return () => clearTimeout(t)
  }, [sent])

  // After the page's own focus on its title, which comes later in the same turn.
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      if (asked) {
        if (tapped.current) card.current?.focus({ preventScroll: true })
        card.current?.scrollIntoView({ block: "nearest" })
      } else if (!effectiveUndo && closing.current) {
        closing.current = false
        tapped.current = false
        openRef.current?.querySelector("button")?.focus()
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [key])

  const loadPreview = () => {
    const startId = q.id
    const reqId = reqIdRef.current + 1
    abortPreview()
    reqIdRef.current = reqId
    const ac = new AbortController()
    abortRef.current = ac
    setSent(undefined)
    setFailed(false)
    setLocal({ seq: reqId, undo: { state: "looking", at: Date.now() } })
    fetch(`/changes/${encodeURIComponent(startId)}/takeback-preview`, {
      signal: ac.signal,
      credentials: "same-origin",
      cache: "no-store",
    })
      .then(async res => {
        if (ac.signal.aborted || reqIdRef.current !== reqId || activeQuestRef.current !== startId) return
        let body: { undo?: Undo; token?: unknown; why?: unknown; error?: unknown } | undefined
        try { body = await res.json() as typeof body } catch {}
        if (ac.signal.aborted || reqIdRef.current !== reqId || activeQuestRef.current !== startId) return
        if (!res.ok || !body?.undo || typeof body.undo !== "object" || typeof body.undo.state !== "string") {
          const why = typeof body?.why === "string" && body.why.trim()
            ? body.why.trim()
            : typeof body?.error === "string" && body.error.trim()
              ? body.error.trim()
              : PREVIEW_FAILED
          setLocal({ seq: reqId, undo: { state: "asks", at: Date.now(), why } })
          return
        }
        const token = typeof body.token === "string" && body.token.length > 0 ? body.token : undefined
        setLocal({ seq: reqId, undo: body.undo, token })
      })
      .catch(err => {
        if (ac.signal.aborted || (err as { name?: string })?.name === "AbortError") return
        if (reqIdRef.current !== reqId || activeQuestRef.current !== startId) return
        setLocal({ seq: reqId, undo: { state: "asks", at: Date.now(), why: PREVIEW_FAILED } })
      })
      .finally(() => {
        if (abortRef.current === ac) abortRef.current = null
      })
  }

  const dismissLocal = () => {
    closing.current = true
    abortPreview()
    setSent(undefined)
    setFailed(false)
    setLocal(undefined)
  }

  const order = (text: string) => {
    const ok = tell("back", text)
    setFailed(!ok)
    if (ok) setSent(key)
    return ok
  }

  const closeText = () => {
    setWriting(false)
    requestAnimationFrame(() => repairRef.current?.querySelector("button")?.focus())
  }

  const send = () => {
    const words = draftRef.current.trim()
    if (!words || waiting || !order(`repair\n${words}`)) return
    notifySent(field, words)
    draftRef.current = ""
    setDraft("")
    setWriting(false)
  }

  // A guest, a member and an archived workspace read only what happened.
  if (!may) {
    if (u?.state !== "taken" && u?.state !== "bringing") return null
    return (
      <Plate tone="calm" cut="sm" className="tb">
        <p className="tb-title">Taken back</p>
      </Plate>
    )
  }
  if (!view && q.state !== "delivered") return null

  const notSent = failed && <p className="tb-warn" role="alert">That was not sent. Try again.</p>
  const found = effectiveUndo?.found
  const statusText = view
    ? [
        view.title,
        ...view.warns,
        ...view.lines,
        ...(view.sections ?? []).flatMap(s => [s.heading, ...s.items, ...(s.note ? [s.note] : [])]),
      ].join(" ")
    : ""
  const blocked = effectiveUndo?.state === "asks" && !!found && found.can !== "yes"
  const together = effectiveUndo?.state === "asks" && !!found?.with?.length
  const incomplete = effectiveUndo?.state === "asks" && !!(found as { preview?: { incomplete?: boolean } } | undefined)?.preview?.incomplete

  return (
    <>
      <div className="gk-sr" role="status">{statusText}</div>
      {!view ? (
        <div className="tb-open" ref={openRef}>
          <Button
            kind="quiet"
            icon={<Icon name="undo" size={16} />}
            loading={waiting}
            onClick={() => {
              tapped.current = true
              loadPreview()
            }}
          >
            Take it back
          </Button>
          {notSent}
        </div>
      ) : (
        <div
          className="tb-focus"
          ref={card}
          tabIndex={-1}
          role="group"
          aria-labelledby={titleId}
          onKeyDown={e => {
            if (e.key !== "Escape" || writing || !isLocal || !view.no) return
            e.preventDefault()
            e.stopPropagation()
            dismissLocal()
          }}
        >
          <Plate as="section" tone={effectiveUndo!.state === "looking" || effectiveUndo!.state === "asks" ? "you" : "calm"} cut="md" className="tb" data-undo={effectiveUndo!.state} data-preview={isLocal ? "local" : undefined}>
            <div className="tb-head">
              <h2 className="tb-title" id={titleId}>{view.title}</h2>
              {(blocked || together || incomplete) && (
                <div className="tb-tags">
                  {blocked && <Tag tone="bad" shape="dot">Blocked</Tag>}
                  {together && <Tag tone="you" shape="dot">Went live together</Tag>}
                  {incomplete && <Tag tone="you" shape="dot">Incomplete check</Tag>}
                </div>
              )}
            </div>
            <div className="tb-scroll">
              {view.warns.map((w, i) => (
                <p key={i} className="tb-warn">
                  <Glyph name="info" size={16} />
                  <span>{w}</span>
                </p>
              ))}
              {view.lines.map((l, i) => <p key={i} className="tb-line">{l}</p>)}
              {view.sections && (
                <div className="tb-sections">
                  {view.sections.map(sec => (
                    <section key={sec.id} className="tb-sec" data-tone={sec.tone} data-section={sec.id}>
                      <h3 className="tb-sec-head">{sec.heading}</h3>
                      {sec.items.length > 0 && (
                        <ul className="tb-sec-list">
                          {sec.items.map((item, i) => <li key={i}>{item}</li>)}
                        </ul>
                      )}
                      {sec.note && <p className="tb-sec-note">{sec.note}</p>}
                    </section>
                  ))}
                </div>
              )}
              {view.busy && (
                <p className="tb-busy" aria-hidden="true">
                  <span className="gk-btn-spin" />
                </p>
              )}
            </div>
            {notSent}
            {(view.yes || view.no || view.make) && (
              <div className={view.make ? "tb-answers tb-make" : "tb-answers"}>
                {view.yes && (
                  <Button
                    kind="you"
                    data-answer="yes"
                    loading={waiting}
                    onClick={() => {
                      tapped.current = true
                      if (isLocal) {
                        if (!effectiveUndo!.found || missingToken) {
                          loadPreview()
                          return
                        }
                        if (local?.token) order(`yes\n${local.token}`)
                        return
                      }
                      order(effectiveUndo!.found ? "yes" : "")
                    }}
                  >
                    {view.yes}
                  </Button>
                )}
                {view.make && (
                  <Button
                    kind="you"
                    data-answer="quest"
                    loading={waiting}
                    onClick={() => {
                      tapped.current = true
                      if (isLocal) {
                        if (local?.token) order(`quest\n${local.token}`)
                        return
                      }
                      order("quest")
                    }}
                  >
                    {view.make}
                  </Button>
                )}
                {view.no && (
                  <Button
                    kind="quiet"
                    data-answer="no"
                    disabled={waiting}
                    onClick={() => {
                      if (isLocal) {
                        dismissLocal()
                        return
                      }
                      closing.current = true
                      order("no")
                    }}
                  >
                    {view.no}
                  </Button>
                )}
              </div>
            )}
            {view.repair && !writing && (
              <div className="tb-answers" ref={repairRef}>
                <Button
                  kind="main"
                  data-answer="repair"
                  icon={<Glyph name="repair" size={16} />}
                  loading={waiting}
                  onClick={() => {
                    setWriting(true)
                    requestAnimationFrame(() => textRef.current?.focus())
                  }}
                >
                  {view.repair}
                </Button>
              </div>
            )}
            {view.repair && writing && (
              <form
                className="tb-form"
                onSubmit={e => {
                  e.preventDefault()
                  send()
                }}
                onKeyDown={e => {
                  if (e.key !== "Escape") return
                  e.preventDefault()
                  e.stopPropagation()
                  closeText()
                }}
              >
                <label className="tb-label" htmlFor={`${titleId}-text`}>What has to be different?</label>
                <textarea
                  id={`${titleId}-text`}
                  ref={textRef}
                  className="tb-text"
                  name="repair"
                  rows={3}
                  maxLength={8000}
                  value={draft}
                  onChange={e => setDraft(e.target.value)}
                />
                <Dictation field={field} target={{ project: q.project }} value={draft} onChange={setDraft} textarea={textRef} />
                <div className="tb-answers">
                  <Button type="submit" kind="main" loading={waiting} disabled={!draft.trim()}>Send</Button>
                  <Button kind="quiet" onClick={closeText}>Cancel</Button>
                </div>
              </form>
            )}
          </Plate>
        </div>
      )}
    </>
  )
}
