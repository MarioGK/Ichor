/**
 * Shared notes list & composer for quest details and History ("Notes without a quest"),
 * plus pure helpers for partitioning stored notes and resolving old Tavern links.
 */
import { memo, useMemo, useRef, useState, type FormEvent } from "react"
import { sends } from "../device.ts"
import { levelOf } from "../../level.ts"
import { hide } from "../../secret.ts"
import { badge, needsYou } from "../../status.ts"
import type { Leader, Quest, Tavern, User } from "../../types.ts"
import { Dictation, notifySent } from "../dictation.tsx"
import { feel } from "../effects/feel.ts"
import { makeActionId } from "../action-id.ts"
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

// --- Unsent draft persistence per workspace (survives fold close, navigation, reload) ---

const drafts = new Map<string, string>()
/** The key of `useKeptText`, so that what was half written in the Tavern is still there. */
const draftKey = (projectId: string) => `text tavern ${projectId}`

export function readNoteDraft(projectId: string): string {
  if (drafts.has(projectId)) return drafts.get(projectId)!
  let saved = ""
  try {
    saved = localStorage.getItem(draftKey(projectId)) ?? ""
  } catch {}
  drafts.set(projectId, saved)
  return saved
}

export function writeNoteDraft(projectId: string, text: string): void {
  drafts.set(projectId, text)
  try {
    const clean = hide(text)
    if (clean) localStorage.setItem(draftKey(projectId), clean)
    else localStorage.removeItem(draftKey(projectId))
  } catch {}
}

export function clearNoteDraft(projectId: string): void {
  drafts.delete(projectId)
  try {
    localStorage.removeItem(draftKey(projectId))
  } catch {}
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
  onSend?: (text: string) => boolean
}

export function NoteComposer({ projectId, archived, onSend }: NoteComposerProps) {
  const [text, setText] = useState(() => readNoteDraft(projectId))
  const [sending, setSending] = useState(false)
  const [status, setStatus] = useState("")
  const textRef = useRef(text)
  textRef.current = text
  const pendingRef = useRef<{ text: string; clientId: string } | undefined>(undefined)
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const noteField = `tavern ${projectId}`
  const noteTarget = useMemo(() => ({ project: projectId }), [projectId])

  if (archived) return null

  const update = (next: string) => {
    textRef.current = next
    setText(next)
    if (status) setStatus("")
    writeNoteDraft(projectId, next)
  }

  const finishSent = (trimmed: string) => {
    pendingRef.current = undefined
    notifySent(noteField, trimmed)
    feel("send")
    textRef.current = ""
    setText("")
    setStatus("")
    clearNoteDraft(projectId)
  }

  const send = () => {
    const trimmed = textRef.current.trim()
    if (!trimmed || sending) return
    if (onSend) {
      if (onSend(trimmed)) finishSent(trimmed)
      return
    }
    const clientId = pendingRef.current?.text === trimmed ? pendingRef.current.clientId : makeActionId()
    pendingRef.current = { text: trimmed, clientId }
    setSending(true)
    setStatus("")
    void change("tavern", { project: projectId, text: trimmed, clientId })
      .then(a => {
        if (a.ok) {
          finishSent(trimmed)
        } else if (a.offline) {
          // Keep draft and clientId so retrying after a half-open drop never duplicates or loses text.
          setStatus("Connection lost. Your note is kept — tap Write to retry.")
        } else {
          pendingRef.current = undefined
          setStatus(a.why || "Could not send your note. Your draft is kept.")
        }
      })
      .finally(() => setSending(false))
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
      <Dictation field={noteField} target={noteTarget} value={text} onChange={update} textarea={areaRef} />
      {status && <p className="gn-status" role="status">{status}</p>}
    </form>
  )
}
