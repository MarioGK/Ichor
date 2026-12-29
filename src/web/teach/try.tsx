/** "Try it" sandbox on the Teach page: test a made-up wish against the Leader without building anything. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from "react"
import { label } from "../../model-words.ts"
import type { Project, TeachPart, TeachTry as TeachTryDoc } from "../../types.ts"
import { sends } from "../device.ts"
import { Dictation, notifySent } from "../dictation.tsx"
import { reducedMotion, subscribePrefs, watchDevice } from "../effects/prefs.ts"
import { Button, Field } from "../game/kit.tsx"
import { useKeptText } from "../kept-text.ts"
import { change, useLiveSlice } from "../live.ts"
import { useModels } from "../models.tsx"
import type { Target } from "../outbox.ts"
import { ruleWords } from "./why.tsx"
import { injectStyleOnce } from "../style-once.ts"
import tryCss from "./try.css" with { type: "text" }

injectStyleOnce("teach-try", tryCss)

const GOD_STORAGE_KEY = "ichor.teach.try.god"
const MOST_WISH = 1_000
const TOO_LONG_MS = 5 * 60_000

function exceedsLimit(el: HTMLTextAreaElement, text: string) {
  const length = el.value.length - (el.selectionEnd - el.selectionStart) + text.replace(/\r\n?/g, "\n").length
  return length > MOST_WISH && length >= el.value.length
}

export const SAMPLE_WISHES = [
  "Make the start page nicer",
  "Make the intro video smaller for phones",
  "Measure which search is faster and use that one",
] as const

function godStorageKey(reader?: string): string | undefined {
  if (!reader) return undefined
  return reader === "owner" ? GOD_STORAGE_KEY : `${GOD_STORAGE_KEY}:${reader}`
}

function readStoredGod(reader?: string): string {
  const key = godStorageKey(reader)
  if (!key) return ""
  try {
    return typeof localStorage !== "undefined" ? (localStorage.getItem(key) ?? "") : ""
  } catch {
    return ""
  }
}

function writeStoredGod(id: string, reader?: string) {
  const key = godStorageKey(reader)
  if (!key) return
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, id)
  } catch {}
}

function subscribeReduced(fn: () => void) {
  const unsubPrefs = subscribePrefs(fn)
  const unsubDevice = watchDevice(fn)
  return () => {
    unsubPrefs()
    unsubDevice()
  }
}

function useReduced(): boolean {
  return useSyncExternalStore(subscribeReduced, reducedMotion, () => false)
}

function useAskingClock(active: boolean, reduced: boolean, startedAt: number | undefined, resetKey: string): number {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    setNow(Date.now())
  }, [resetKey])

  useEffect(() => {
    if (!active || startedAt === undefined || typeof window === "undefined") return
    const leftMs = TOO_LONG_MS - (Date.now() - startedAt)
    if (leftMs <= 0) {
      setNow(Date.now())
      return
    }

    // Even with reduced motion, flip to "That took too long" once 5 minutes pass.
    const late = setTimeout(() => setNow(Date.now()), leftMs + 50)
    if (reduced) return () => clearTimeout(late)

    let timer: ReturnType<typeof setInterval> | undefined
    const tick = () => {
      const cur = Date.now()
      setNow(cur)
      if (cur - startedAt > TOO_LONG_MS && timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
    }
    const start = () => {
      if (timer !== undefined || (typeof document !== "undefined" && document.hidden)) return
      timer = setInterval(tick, 1000)
    }
    const stop = () => {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
    }
    const onVis = () => {
      if (document.hidden) stop()
      else {
        tick()
        if (Date.now() - startedAt <= TOO_LONG_MS) start()
      }
    }
    start()
    document.addEventListener("visibilitychange", onVis)
    return () => {
      clearTimeout(late)
      stop()
      document.removeEventListener("visibilitychange", onVis)
    }
  }, [active, reduced, startedAt])

  return now
}

export type TryViewProps = {
  t?: TeachTryDoc
  name?: (model: string) => string
  now?: number
  leader?: string
  onAgain?: (wish: string) => void
}

/** Pure view of a try result, safe for server rendering without window. */
export function TryView({ t, name = label, now, leader, onAgain }: TryViewProps) {
  if (!t) {
    return <div className="teach-try-out" aria-live="polite" />
  }

  const clockNow = now ?? t.at
  const elapsedMs = Math.max(0, clockNow - t.at)
  const elapsedSec = Math.floor(elapsedMs / 1000)
  const stale = t.state === "asking" && elapsedMs > TOO_LONG_MS
  const viewState = stale ? "stale" : t.state

  const rawLeader = t.by || leader || ""
  const resolvedLeader = rawLeader ? (name(rawLeader) || rawLeader) : ""
  const askingLeader = resolvedLeader || "The Leader"
  const askedBy = resolvedLeader || "the Leader"

  const renderPart = (part: TeachPart, i: number) => {
    const modelName = part.model ? (name(part.model) || part.model) : "Usual model"
    const why = ruleWords(part, name)
    return (
      <li key={`${i}-${part.what}`} className="teach-try-row" data-stands={part.stands?.why || undefined}>
        <div className="teach-try-what">
          <span className="teach-try-num gk-num">{i + 1}</span>
          <span className="teach-try-what-text">{part.what}</span>
        </div>
        <div className="teach-try-pick">
          <strong className="teach-try-model">{modelName}</strong>
          {why && <p className="teach-try-why">{why}</p>}
        </div>
      </li>
    )
  }

  return (
    <section
      className="teach-try-out"
      aria-live="polite"
      aria-atomic="false"
      aria-label="Try result"
      data-state={viewState}
    >
      {t.wish && (
        <p className="teach-try-wish">
          <span className="teach-try-kicker">Wish</span>
          <span>{t.wish}</span>
        </p>
      )}

      {viewState === "asking" && (
        <div className="teach-try-status">
          <span className="teach-try-dot" aria-hidden="true" />
          <p className="teach-try-msg">
            <span>{askingLeader} is thinking. This takes about a minute.</span>
            <span className="teach-try-secs gk-num" aria-live="off">{elapsedSec} s</span>
          </p>
        </div>
      )}

      {viewState === "stale" && (
        <div className="teach-try-status" data-bad="">
          <p className="teach-try-msg">That took too long. Try again.</p>
          <div className="teach-try-again">
            <Button kind="quiet" onClick={() => onAgain?.(t.wish)}>Try again</Button>
          </div>
        </div>
      )}

      {viewState === "failed" && (
        <div className="teach-try-status" data-bad="">
          <p className="teach-try-msg">{t.why?.trim() || "The try did not finish."}</p>
          <div className="teach-try-again">
            <Button kind="quiet" onClick={() => onAgain?.(t.wish)}>Try again</Button>
          </div>
        </div>
      )}

      {viewState === "done" && (
        <>
          {t.parts && t.parts.length > 0 ? (
            <div className="teach-try-table">
              <div className="teach-try-thead" aria-hidden="true">
                <span>Part</span>
                <span>Model and rule</span>
              </div>
              <ol className="teach-try-parts">{t.parts.map(renderPart)}</ol>
            </div>
          ) : (
            <p className="teach-try-empty">No parts were listed.</p>
          )}
          <p className="teach-try-foot">Asked {askedBy}. Nothing was built.</p>
        </>
      )}
    </section>
  )
}

/** Interactive "Try it" panel: pick a God (if needed), write or dictate a wish, and inspect the Leader's model picks. */
export function TeachTry({ p }: { p?: Project }) {
  const { projects, liveTry, reader } = useLiveSlice(s => ({
    projects: s.project,
    liveTry: s.settings[0]?.teachTry,
    reader: s.state === "locked" || s.state === "nogod" || s.me?.role === "guest" ? undefined : s.me?.id,
  }))
  const cat = useModels()
  const reduced = useReduced()
  const godSelectId = useId()
  const fieldId = useId()

  const activeProjects = useMemo(
    () => projects.filter(x => !x.archived).sort((a, b) => a.name.localeCompare(b.name)),
    [projects],
  )

  const [pickedId, setPickedId] = useState<string>(() => readStoredGod(reader))
  const chosen = useMemo(() => {
    if (p) return p
    return activeProjects.find(x => x.id === pickedId) ?? activeProjects[0]
  }, [p, activeProjects, pickedId])

  const projectId = chosen?.id ?? ""
  const fieldKey = p ? `teach.try ${p.id}` : "teach.try"

  const [wish, setWish] = useKeptText(fieldKey)
  const wishRef = useRef(wish)
  wishRef.current = wish
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState("")

  const [blocked, setBlocked] = useState(false)
  const [prevReader, setPrevReader] = useState(reader)
  const readerRef = useRef(reader)
  readerRef.current = reader
  const sendGenRef = useRef(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => {
    sendGenRef.current++
  }, [reader])
  if (prevReader !== reader) {
    setPrevReader(reader)
    const nextGod = readStoredGod(reader)
    if (pickedId !== nextGod) setPickedId(nextGod)
    if (sending) setSending(false)
    if (error) setError("")
    if (blocked) setBlocked(false)
  }
  const tooLong = wish.length > MOST_WISH
  const limitId = fieldId + "-limit"

  // Native maxlength can refuse a keystroke or shorten a paste without an input event.
  useEffect(() => {
    const el = areaRef.current
    if (!el) return
    const before = (e: InputEvent) => {
      if (!e.inputType.startsWith("insert")) return
      const text = e.data ?? (e.inputType === "insertLineBreak" ? "\n" : "")
      if (exceedsLimit(el, text)) {
        e.preventDefault()
        setBlocked(true)
      }
    }
    el.addEventListener("beforeinput", before)
    return () => el.removeEventListener("beforeinput", before)
  }, [])

  const type = useCallback((next: string) => {
    // Keep the entire old draft on overflow, including text after the cursor.
    // Older drafts can still be shortened a little at a time.
    if (next.length > MOST_WISH && next.length >= wishRef.current.length) {
      setBlocked(true)
      return
    }
    setBlocked(false)
    wishRef.current = next
    setWish(next)
    setError("")
  }, [setWish])

  useEffect(() => {
    const el = areaRef.current
    if (!el) return
    el.style.height = "auto"
    const maxH = typeof window !== "undefined" ? Math.max(96, window.innerHeight * 0.32) : 220
    el.style.height = `${Math.min(el.scrollHeight, maxH)}px`
  }, [wish])

  const shownTry = liveTry && projectId && liveTry.project === projectId ? liveTry : undefined
  const isAsking = shownTry?.state === "asking"
  const clockNow = useAskingClock(
    !!isAsking,
    reduced,
    shownTry?.at,
    shownTry ? `${shownTry.id}:${shownTry.at}:${shownTry.state}` : "",
  )

  const formatModel = useCallback((model: string) => label(model, cat.models), [cat.models])
  const dictationTarget = useMemo((): Target => (projectId ? { project: projectId } : {}), [projectId])

  const send = useCallback(async (overrideWish?: string) => {
    // Retry the current edit if there is one. Never send the old value after a refused edit.
    const draft = wishRef.current
    const candidate = draft.trim() ? draft : overrideWish ?? draft
    if (blocked || draft.length > MOST_WISH || candidate.length > MOST_WISH) {
      setBlocked(true)
      return
    }
    const text = candidate.trim()
    if (!text || !projectId || sending) return
    if (overrideWish !== undefined && !wishRef.current.trim()) {
      wishRef.current = text
      setWish(text)
    }
    setError("")
    setSending(true)
    const sendReader = readerRef.current
    const gen = ++sendGenRef.current
    try {
      const ans = await change("teach.try", { project: projectId, wish: text })
      if (!mountedRef.current || readerRef.current !== sendReader || sendGenRef.current !== gen) return
      if (!ans.ok) {
        setError(ans.why || "Could not try that right now.")
      } else {
        notifySent(fieldKey, text)
      }
    } finally {
      if (mountedRef.current && readerRef.current === sendReader && sendGenRef.current === gen) {
        setSending(false)
      }
    }
  }, [projectId, sending, fieldKey, setWish, blocked])

  const onSubmit = (e: FormEvent) => {
    e.preventDefault()
    void send()
  }

  const pickGod = (nextId: string) => {
    setPickedId(nextId)
    writeStoredGod(nextId, reader)
    setError("")
  }

  const fillSample = (sample: string) => {
    type(sample)
    areaRef.current?.focus()
  }

  return (
    <div className="teach-try">
      {!p && activeProjects.length > 1 && (
        <Field className="teach-try-god" label="God">
          <select id={godSelectId} value={projectId} onChange={e => pickGod(e.target.value)}>
            {activeProjects.map(g => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
          </select>
        </Field>
      )}

      <form className="teach-try-form" onSubmit={onSubmit}>
        <label className="gk-sr" htmlFor={fieldId}>A made-up wish</label>
        <textarea
          ref={areaRef}
          id={fieldId}
          className="teach-try-input"
          value={wish}
          rows={2}
          maxLength={tooLong ? undefined : MOST_WISH}
          aria-invalid={tooLong || undefined}
          aria-describedby={blocked || tooLong ? limitId : undefined}
          onPaste={e => {
            if (exceedsLimit(e.currentTarget, e.clipboardData.getData("text/plain"))) {
              e.preventDefault()
              setBlocked(true)
            }
          }}
          placeholder="A made-up wish"
          aria-label="A made-up wish"
          onChange={e => type(e.target.value)}
          onKeyDown={e => {
            if (sends(e)) {
              e.preventDefault()
              void send()
            }
          }}
        />

        {(blocked || tooLong) && <p id={limitId} className="teach-try-err" role="alert">
          {tooLong ? `Shorten the wish to ${MOST_WISH} characters or fewer.` : `That text didn’t fit. Edit the wish to keep it within ${MOST_WISH} characters.`}
        </p>}

        <div className="teach-try-samples" role="group" aria-label="Example wishes">
          {SAMPLE_WISHES.map(sample => (
            <Button size="sm"
              key={sample}
              type="button"
              className="teach-try-sample"
              onClick={() => fillSample(sample)}
            >
              {sample}
            </Button>
          ))}
        </div>

        <div className="teach-try-bar">
          <Button
            type="submit"
            kind="main"
            loading={sending}
            disabled={sending || blocked || tooLong || !projectId || !wish.trim()}
          >
            Try it
          </Button>
          <Dictation
            field={fieldKey}
            target={dictationTarget}
            value={wish}
            onChange={type}
            textarea={areaRef}
          />
        </div>

        {error && <p className="teach-try-err" role="alert">{error}</p>}
      </form>

      <TryView
        t={shownTry}
        name={formatModel}
        now={clockNow}
        leader={chosen?.models?.leader}
        onAgain={w => void send(w)}
      />
    </div>
  )
}
