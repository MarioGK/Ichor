/**
 * Shared notes list & composer for quest details and History ("Notes without a quest"),
 * plus pure helpers for partitioning stored notes and resolving old Tavern links.
 */
import { memo, useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { sends } from "../device.ts"
import { levelOf } from "../../level.ts"
import { badge, needsYou } from "../../status.ts"
import type { Leader, Quest, Tavern, User } from "../../types.ts"
import { Dictation, notifySent } from "../dictation.tsx"
import { feel } from "../effects/feel.ts"
import { makeActionId } from "../action-id.ts"
import {
  clearKeptText,
  clearStoredIfMatches,
  readKeptText,
  useKeptTextState,
  writeKeptText,
  type KeptTextOptions,
} from "../kept-text.ts"
import { change } from "../live.ts"
import { Markdown } from "../markdown.tsx"
import { useTheme } from "../plate.ts"
import { historyNotes, questNotes, resolveNoteRoute, sortNotesNewestFirst } from "../routes.ts"
import { clock, day, mark, over } from "../ui.tsx"
import { BeingArt, pickBeingForLeader } from "./heroes.tsx"
import { Button, SigilFrame, Tag, Tip } from "./kit.tsx"
import notesCss from "./notes.css" with { type: "text" }
import { injectStyleOnce } from "../style-once.ts"

injectStyleOnce("notes", notesCss)

export { historyNotes, questNotes, resolveNoteRoute, sortNotesNewestFirst }
export const NOTES_PAGE = 20

/** Plain user-facing wording: the owner renamed the Judge to the Angel. */
function sayAngel(s: string): string {
  return s
    .replace(/\bTrial by the Judge\b/gi, "With the Angel")
    .replace(/\bthe Judge\b/g, "the Angel")
    .replace(/\bJudge\b/g, "Angel")
}

// --- Unsent draft persistence per signed-in reader & workspace (survives fold close, navigation, reload) ---

export type NoteDraftOptions = string | KeptTextOptions

const noteFieldOf = (projectId: string) => `tavern ${projectId}`

function noteDraftOpts(projectId: string, opts?: NoteDraftOptions): KeptTextOptions {
  if (typeof opts === "string") return { reader: opts, projectId }
  return opts ? { ...opts, projectId: opts.projectId ?? projectId } : { projectId }
}

export function readNoteDraft(projectId: string, opts?: NoteDraftOptions): string {
  return readKeptText(noteFieldOf(projectId), noteDraftOpts(projectId, opts))
}

export function writeNoteDraft(projectId: string, text: string, opts?: NoteDraftOptions): void {
  writeKeptText(noteFieldOf(projectId), text, noteDraftOpts(projectId, opts))
}

export function clearNoteDraft(projectId: string, opts?: NoteDraftOptions): void {
  clearKeptText(noteFieldOf(projectId), noteDraftOpts(projectId, opts))
}

// --- Shared Notes List ---

export type NotesListProps = {
  entries: readonly Tavern[]
  leaders: readonly Leader[]
  quests?: readonly Quest[]
  me?: User
  chosen?: string
  flashed?: string
  showQuestLink?: boolean
  questHref?: (q: Quest) => string
  emptyText?: string
  ariaLabel?: string
}

export const NotesList = memo(function NotesList({
  entries,
  leaders,
  quests = [],
  me,
  chosen,
  flashed,
  showQuestLink = false,
  questHref,
  emptyText = "No notes yet.",
  ariaLabel = "Notes",
}: NotesListProps) {
  const theme = useTheme()
  const [shown, setShown] = useState(NOTES_PAGE)

  const sorted = useMemo(() => sortNotesNewestFirst(entries), [entries])

  const questById = useMemo(() => new Map(quests.map(q => [q.id, q])), [quests])
  const leaderByIdOrName = useMemo(() => {
    const m = new Map<string, Leader>()
    for (const l of leaders) {
      m.set(l.id, l)
      m.set(l.name, l)
    }
    return m
  }, [leaders])

  const effectiveShown = useMemo(() => {
    if (!chosen) return shown
    const idx = sorted.findIndex(t => t.id === chosen)
    return idx >= shown ? idx + 1 : shown
  }, [sorted, chosen, shown])

  const visible = useMemo(() => sorted.slice(0, effectiveShown), [sorted, effectiveShown])
  const remaining = Math.max(0, sorted.length - visible.length)

  if (!sorted.length) {
    return <p className="gn-empty">{emptyText}</p>
  }

  const authorOf = (t: Tavern) => {
    if (t.kind === "ichor") return "Ichor"
    if (t.kind === "you") return "You"
    if (t.kind === "god") return "God"
    return leaderByIdOrName.get(t.from)?.name ?? t.from
  }

  const hrefOf = (q: Quest) => (questHref ? questHref(q) : `#w/${q.project}/quest/${q.id}`)

  return (
    <div className="gn-wrap">
      <ol className="gn-list" aria-label={ariaLabel}>
        {visible.map((t, i) => {
          const q = showQuestLink && t.quest ? questById.get(t.quest) : undefined
          const leader = t.kind === "leader" ? leaderByIdOrName.get(t.from) : undefined
          const showDay = !visible[i - 1] || new Date(visible[i - 1]!.at).toDateString() !== new Date(t.at).toDateString()
          const leaderLevel = leader ? levelOf(leader.xp).level : 1
          const leaderBeing = leader ? pickBeingForLeader(leader) : undefined
          const leaderActive = leader ? quests.some(x => x.id === leader.quest && !over(x)) : false

          return (
            <li
              key={t.id}
              className="gn-entry"
              data-kind={t.kind}
              data-note={t.id}
              data-target={`note:${t.id}`}
              data-flash={flashed === t.id ? "true" : undefined}
            >
              {showDay && (
                <p className="gn-day">
                  <span>{day(t.at)}</span>
                </p>
              )}

              <div className="gn-row" data-kind={t.kind}>
                {t.kind === "leader" && leaderBeing ? (
                  <BeingArt
                    being={leaderBeing}
                    wearer={leader?.id}
                    level={leaderLevel}
                    state={leaderActive ? "working" : "resting"}
                    theme={theme}
                    size={38}
                  />
                ) : t.kind === "you" ? (
                  <SigilFrame kind="person" tone="calm" size={34} sigil={me ? (me.id.charCodeAt(0) % 46) + 1 : 1} />
                ) : (
                  <span className="gn-ichor-mark" aria-hidden="true">
                    <img src={mark} alt="" width={26} height={26} />
                  </span>
                )}

                <div className="gn-main">
                  <div className="gn-head">
                    <strong className="gn-author">{authorOf(t)}</strong>
                    {leader?.field && <span className="gn-role">{leader.field}</span>}
                    <time className="gn-time gk-num">{clock(t.at)}</time>
                  </div>

                  {q && (
                    <div className="gn-topic">
                      <Tip text={q.goal} title={`Quest #${q.n}: ${q.title}`}>
                        <a className="gn-topic-link" href={hrefOf(q)}>
                          <span className="gn-topic-num gk-num">#{q.n}</span>
                          <span className="gn-topic-title">{q.title}</span>
                        </a>
                      </Tip>
                      <Tag
                        tone={q.state === "delivered" ? "run" : needsYou(q) ? "you" : "calm"}
                        shape="none"
                      >
                        {sayAngel(badge(q))}
                      </Tag>
                    </div>
                  )}

                  <div className="gn-text">
                    <Markdown text={t.text} />
                  </div>
                </div>
              </div>
            </li>
          )
        })}
      </ol>

      {remaining > 0 && (
        <div className="gn-more-wrap">
          <Button
            kind="quiet"
            className="gn-more-btn"
            onClick={() => {
              feel("open")
              setShown(Math.max(shown, effectiveShown) + NOTES_PAGE)
            }}
          >
            Show older ({Math.min(NOTES_PAGE, remaining)} of {remaining} left)
          </Button>
        </div>
      )}
    </div>
  )
})

// --- Shared Note Composer (for History "Notes without a quest", hidden when archived) ---

export type NoteComposerProps = {
  projectId: string
  archived?: boolean
  me?: User
  onSend?: (text: string) => boolean
}

export function NoteComposer(props: NoteComposerProps) {
  const { projectId, archived, me, onSend } = props
  const hasMeProp = "me" in props
  const noteField = noteFieldOf(projectId)
  const draftOpts = useMemo<KeptTextOptions>(
    () => (hasMeProp ? { reader: me?.id, role: me?.role, projectId } : { projectId }),
    [hasMeProp, me?.id, me?.role, projectId],
  )
  const [text, setText, storageKey] = useKeptTextState(noteField, draftOpts)
  const [sending, setSending] = useState(false)
  const [status, setStatus] = useState("")
  const textRef = useRef(text)
  textRef.current = text
  const pendingRef = useRef<{ text: string; clientId: string } | undefined>(undefined)
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const noteTarget = useMemo(() => ({ project: projectId }), [projectId])
  const scopeKey = `${storageKey ?? ""}\0${projectId}`
  const [prevScope, setPrevScope] = useState(scopeKey)
  const scopeRef = useRef(scopeKey)
  scopeRef.current = scopeKey
  const sendGenRef = useRef(0)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    sendGenRef.current++
    pendingRef.current = undefined
  }, [scopeKey])

  // Reset transient send/error state immediately whenever the reader, revocation state, or workspace changes.
  if (prevScope !== scopeKey) {
    setPrevScope(scopeKey)
    if (sending) setSending(false)
    if (status) setStatus("")
  }

  if (archived) return null

  const update = (next: string) => {
    textRef.current = next
    setText(next)
    if (status) setStatus("")
  }

  const finishSent = (trimmed: string, rawSent: string) => {
    pendingRef.current = undefined
    notifySent(noteField, trimmed)
    feel("send")
    setStatus("")
    if (textRef.current.trim() === trimmed) {
      textRef.current = ""
      setText("", rawSent)
    }
  }

  const send = () => {
    const rawSent = textRef.current
    const trimmed = rawSent.trim()
    if (!trimmed || sending) return
    if (onSend) {
      if (onSend(trimmed)) finishSent(trimmed, rawSent)
      return
    }
    const sendStorageKey = storageKey
    const sendScope = scopeRef.current
    if (!sendStorageKey) {
      setStatus("Sign in to write a note.")
      return
    }
    const gen = ++sendGenRef.current
    const clientId = pendingRef.current?.text === trimmed ? pendingRef.current.clientId : makeActionId()
    pendingRef.current = { text: trimmed, clientId }
    setSending(true)
    setStatus("")
    void change("tavern", { project: projectId, text: trimmed, clientId })
      .then(a => {
        const stillCurrent = mountedRef.current && scopeRef.current === sendScope && sendGenRef.current === gen
        if (a.ok) {
          if (stillCurrent) {
            finishSent(trimmed, rawSent)
          } else {
            clearStoredIfMatches(sendStorageKey, rawSent)
          }
        } else if (stillCurrent) {
          if (a.offline) {
            // Keep draft and clientId so retrying after a half-open drop never duplicates or loses text.
            setStatus("Connection lost. Your note is kept — tap Write to retry.")
          } else {
            pendingRef.current = undefined
            setStatus(a.why || "Could not send your note. Your draft is kept.")
          }
        }
      })
      .finally(() => {
        if (mountedRef.current && scopeRef.current === sendScope && sendGenRef.current === gen) {
          setSending(false)
        }
      })
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    send()
  }

  return (
    <form className="gn-form" onSubmit={submit}>
      <textarea
        ref={areaRef}
        className="gn-input"
        value={text}
        rows={1}
        maxLength={1000}
        placeholder="Write to the Leaders"
        aria-label="Write to the Leaders"
        onChange={e => update(e.target.value)}
        onKeyDown={e => {
          if (sends(e)) submit(e)
        }}
      />
      <Button type="submit" kind="main" disabled={!text.trim() || sending} loading={sending}>
        Write
      </Button>
      <Dictation key={scopeKey} field={noteField} target={noteTarget} value={text} onChange={update} textarea={areaRef} />
      {status && <p className="gn-status" role="status">{status}</p>}
    </form>
  )
}
