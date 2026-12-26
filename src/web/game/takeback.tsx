/**
 * "Take it back" on the page of a live quest: the quiet button, the one question before it, and what came of it.
 * The question comes from `q.undo`, so a reload or a second device shows the same. The words are in src/undo-words.ts.
 */
import { useEffect, useId, useRef, useState } from "react"
import { can } from "../../rights.ts"
import type { Quest } from "../../types.ts"
import { undoView } from "../../undo-words.ts"
import { Dictation, notifySent } from "../dictation.tsx"
import { Icon } from "../icons.tsx"
import { hasText, useKeptText } from "../kept-text.ts"
import { Button, Glyph, Plate } from "./kit.tsx"
import { injectStyleOnce } from "../style-once.ts"
import css from "./takeback.css" with { type: "text" }

injectStyleOnce("takeback", css)

/** An order that nothing answers lets its button be tapped again after this long. */
const ANSWER_MS = 10_000

export type TakeBackProps = {
  q: Quest
  /** The workspace puts its work live somewhere. */
  live?: boolean
  canAct: boolean
  tell: (what: string, text?: string) => boolean
}

export function TakeBack({ q, live, canAct, tell }: TakeBackProps) {
  const u = q.undo
  const view = undoView(q, { live })
  const may = canAct && !q.report && can(q, "back")
  /** Changes with every answer. */
  const key = u ? `${u.state} ${u.at} ${u.made ?? ""}` : ""
  const [sent, setSent] = useState<string>()
  const [failed, setFailed] = useState(false)
  const field = `quest ${q.id} repair`
  const [draft, setDraft] = useKeptText(field)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const [writing, setWriting] = useState(() => hasText(field))
  const titleId = useId()
  const card = useRef<HTMLDivElement>(null)
  const openRef = useRef<HTMLDivElement>(null)
  const repairRef = useRef<HTMLDivElement>(null)
  const textRef = useRef<HTMLTextAreaElement>(null)
  /** The owner opened the question here, so the focus follows it. */
  const tapped = useRef(false)
  const closing = useRef(false)
  const asked = u?.state === "looking" || u?.state === "asks"
  const waiting = sent !== undefined && sent === key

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
      } else if (!u && closing.current) {
        closing.current = false
        tapped.current = false
        openRef.current?.querySelector("button")?.focus()
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [key])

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

  return (
    <>
      <div className="gk-sr" role="status">{view ? [view.title, ...view.warns, ...view.lines].join(" ") : ""}</div>
      {!view ? (
        <div className="tb-open" ref={openRef}>
          <Button
            kind="quiet"
            icon={<Icon name="undo" size={16} />}
            loading={waiting}
            onClick={() => {
              tapped.current = true
              order("")
            }}
          >
            Take it back
          </Button>
          {notSent}
        </div>
      ) : (
        <div className="tb-focus" ref={card} tabIndex={-1} role="group" aria-labelledby={titleId}>
          <Plate as="section" tone={u!.state === "looking" || u!.state === "asks" ? "you" : "calm"} cut="md" className="tb" data-undo={u!.state}>
            <h2 className="tb-title" id={titleId}>{view.title}</h2>
            <div className="tb-scroll">
              {view.warns.map((w, i) => (
                <p key={i} className="tb-warn">
                  <Glyph name="info" size={16} />
                  <span>{w}</span>
                </p>
              ))}
              {view.lines.map((l, i) => <p key={i} className="tb-line">{l}</p>)}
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
                      order(u!.found ? "yes" : "")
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
