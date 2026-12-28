/** A private conversation. Only the explicit Start control can release reviewed briefs. */
import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { phases, type PlanDraft, type PlanRequest } from "../../plan-draft.ts"
import type { User } from "../../types.ts"
import { clearPlannedWish, copyPlanInput, usePlanInput } from "../composer.tsx"
import { Dictation, notifySent } from "../dictation.tsx"
import { useLiveSlice, useLiveStore } from "../live.ts"
import { makeId } from "../outbox.ts"
import { planRequest } from "../planning.ts"
import { Tray } from "../tray.tsx"
import { Icon, short } from "../ui.tsx"
import { useVoice } from "../voice/take.ts"
import { BeingArt } from "./art.tsx"
import { AnswerHistory, formatPlanChoices, PlanQuestion, PlanReview, ProjectPicker, type AdaptivePlanReply } from "./brainstorm-parts.tsx"
import { Button, Field, Sheet, Tag } from "./kit.tsx"
import css from "./brainstorm.css" with { type: "text" }

type Props = { me: User; project?: string; close: () => void }
type Request = Exclude<PlanRequest, { action: "list" }>
type SendMeta = { fromChoice?: boolean; picksKey?: string }
const problem = (error: unknown) => error instanceof Error ? error.message : "Reopen the draft and try again."

export function planTurnKey(plan: Pick<PlanDraft, "id" | "version" | "turns"> | undefined): string {
  const reply = plan?.turns.at(-1)?.reply
  if (!plan || !reply) return ""
  return JSON.stringify([plan.id, plan.version, plan.turns.length, reply.phase, reply.question ?? ""])
}

function remembered(key: string) {
  try { return localStorage.getItem(key) } catch { return null }
}
function remember(key: string, value?: string) {
  try { if (value) localStorage.setItem(key, value); else localStorage.removeItem(key) } catch {}
}
function readPicks(key: string): string[] {
  const raw = remembered(key)
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : []
  } catch {
    return []
  }
}
function writePicks(key: string, labels: string[]) {
  remember(key, labels.length ? JSON.stringify(labels) : undefined)
}

export function Brainstorm({ me, project, close }: Props) {
  const owner = me.role === "owner"
  const { all, connected, hello } = useLiveSlice(s => ({ all: s.project, connected: s.state === "open", hello: s.hellos }))
  const projects = all.filter(p => !p.archived)
  const names = new Map(projects.map(p => [p.id, p.name]))
  const storage = (key: string) => JSON.stringify(["plan", me.id, key])
  const origin = storage("new " + (project ?? ""))
  const [newId] = useState(() => remembered(origin) || makeId())
  const [plan, setPlan] = useState<PlanDraft>()
  const [recent, setRecent] = useState<PlanDraft[]>([])
  const [selected, setSelected] = useState<string[]>(() => {
    const saved = owner && remembered(storage("scope " + newId))
    if (saved) return saved.split(",")
    return project ? [project] : projects.length === 1 ? [projects[0]!.id] : []
  })
  const [beforeEdit, setBeforeEdit] = useState<string[]>()
  const editing = !!beforeEdit
  const [error, setError] = useState("")
  const [pending, setPending] = useState(false)
  const [savedOpen, setSavedOpen] = useState(false)
  const [pickedByTurn, setPickedByTurn] = useState<Record<string, string[]>>({})
  const lock = useRef(false)
  const top = useRef<HTMLDivElement>(null)
  const area = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const field = "plan " + (plan?.id ?? newId)
  const draft = usePlanInput(field)
  const take = useVoice(field, me.id)
  const recording = !!take && take.state !== "failed" && take.state !== "done"
  const latest = plan?.turns.at(-1)
  const current = latest?.reply as AdaptivePlanReply | undefined
  const turnKey = planTurnKey(plan)
  const picksKey = turnKey ? storage("picks " + turnKey) : ""
  const currentChoices = current?.choices ?? []
  const multi = current?.multi === true
  const validLabels = new Set(currentChoices.map(c => c.label))
  const savedPicks = picksKey ? (pickedByTurn[picksKey] ?? readPicks(picksKey)) : []
  const selectedChoices = savedPicks.filter(label => validLabels.has(label))
  const started = !!plan?.quests?.length
  const invalid = !selected.length || selected.some(id => !names.has(id))
  const changed = !!plan && (plan.projects.length !== selected.length || !selected.every(id => plan.projects.includes(id)))
  const reviewing = current?.phase === "review" && !!current.briefs?.length
  const waiting = !!plan?.busy || !!plan?.starting && !plan.error
  const busy = pending || waiting
  const writing = !!draft.text.trim() || !!draft.files.length || recording
  const active = !started && !plan?.starting
  const title = selected.length > 1 || (!plan && !project) ? "Grand God" : (names.get(selected[0] ?? "") ?? "God") + " · Plan first"
  const recentHere = recent.filter(d => d.id !== plan?.id && (!project || d.projects.includes(project)))
  const resume = !plan && recent.find(d => d.id === newId)

  useLayoutEffect(() => {
    remember(origin, newId)
    if (project) copyPlanInput("plan " + newId, project)
  }, [project, newId, origin])

  useEffect(() => {
    if (!plan && !editing && owner && remembered(origin) === newId) remember(storage("scope " + newId), selected.join(","))
  }, [plan, editing, owner, origin, newId, selected])

  useLayoutEffect(() => {
    const body = top.current?.closest(".gk-sheet-body")
    if (body && !body.contains(document.activeElement)) body.scrollTop = 0
  }, [plan?.id, plan?.version, current, started, editing])

  useEffect(() => {
    let gone = false
    if (connected) void planRequest({ action: "list" }).then(plans => {
      if (!gone) setRecent(plans)
    }, reason => { if (!gone) setError(problem(reason)) })
    return () => { gone = true }
  }, [connected, hello])

  function receive(next: PlanDraft) {
    setPlan(next)
    setSelected(next.projects)
    setBeforeEdit(undefined)
    setSavedOpen(false)
    setError("")
  }

  useEffect(() => {
    if (!connected || !plan || !waiting) return
    let gone = false
    let timer: ReturnType<typeof setTimeout>
    const check = async () => {
      try {
        const found = await planRequest({ action: "get", id: plan.id })
        if (!gone) { receive(found); return }
      } catch (reason) {
        if (!gone) { setError(problem(reason)); timer = setTimeout(check, 3000) }
      }
    }
    timer = setTimeout(check, 3000)
    return () => { gone = true; clearTimeout(timer) }
  }, [connected, plan, hello, waiting])

  function dropPicks(key: string) {
    writePicks(key, [])
    setPickedByTurn(prev => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  function toggleChoice(label: string) {
    if (!picksKey || !validLabels.has(label) || pending || invalid || !active) return
    const next = selectedChoices.includes(label)
      ? selectedChoices.filter(item => item !== label)
      : [...selectedChoices, label]
    writePicks(picksKey, next)
    setPickedByTurn(prev => ({ ...prev, [picksKey]: next }))
  }

  async function request(action: Request, meta?: SendMeta) {
    if (lock.current) return
    const el = area.current
    const caret = el && document.activeElement === el
      ? { start: el.selectionStart, end: el.selectionEnd, dir: el.selectionDirection ?? undefined }
      : undefined
    lock.current = true
    setPending(true)
    setError("")
    try {
      const found = await planRequest(action).catch(async reason => {
        // The server may have saved the first turn before the connection failed.
        // Read that exact id before offering to send again.
        if (action.action !== "send" || plan) throw reason
        return planRequest({ action: "get", id: action.id }).catch(() => { throw reason })
      })
      if (useLiveStore.getState().me?.id !== me.id) return
      const first = found.turns[0]
      const initial = !plan && found.id === newId
      if (initial) {
        if (project && first) clearPlannedWish(project, first.text, first.media ?? [])
        if (remembered(origin) === newId) remember(origin)
        remember(storage("scope " + newId))
      }
      const sameWish = first && first.text === draft.text.trim() && (first.media?.length ?? 0) === draft.files.length &&
        draft.files.every((f, i) => f.ready && f.id === first.media?.[i])
      if (meta?.picksKey) dropPicks(meta.picksKey)
      if (initial ? sameWish : action.action === "send" && !meta?.fromChoice) {
        notifySent(field, draft.text)
        draft.clear()
      }
      receive(found)
    } catch (reason) {
      setError(problem(reason))
      if (caret) requestAnimationFrame(() => {
        const target = area.current
        if (!target || !target.isConnected) return
        target.focus({ preventScroll: true })
        target.setSelectionRange(caret.start, caret.end, caret.dir)
      })
    } finally {
      lock.current = false
      setPending(false)
    }
  }

  function send(answer?: string, meta?: SendMeta) {
    if (invalid || busy || resume || !active || !connected || recording || draft.files.some(f => !f.ready || !f.id)) return
    const text = answer ?? (draft.text.trim() || (changed ? "Update the plan for the selected projects. Keep my earlier decisions where they still apply." : ""))
    if (!text && !draft.files.length) return
    void request({
      action: "send",
      id: plan?.id ?? newId,
      version: plan?.version ?? 0,
      projects: selected,
      text,
      ...(!meta?.fromChoice && draft.files.length ? { media: draft.files.map(f => f.id!) } : {}),
    }, meta)
  }

  const canStart = plan && !started && !changed && !editing && !waiting && reviewing
  const count = current?.briefs?.length ?? 0
  const phase = current?.phase
  const inputLabel = plan ? "Your reply" : "Your wish"
  const projectList = selected.map(id => names.get(id) ?? "Unavailable").join(", ")
  const controls = active && !plan?.busy
  return <Sheet open title={title} subtitle={started ? "Quest progress" : plan?.starting ? "Starting your quests" : "Private draft · Only Start creates quests"}
    onClose={close}
    footer={canStart && <div className="brain-start">
      {writing && <small>Send or clear your reply before starting.</small>}
      <Button kind="you" full icon={<Icon name="play" />} loading={pending} disabled={writing || !connected || invalid || !plan.scopeKey}
        onClick={() => void request({ action: "start", id: plan.id, version: plan.version, scopeKey: plan.scopeKey })}>
        {plan.starting ? "Retry Start" : "Start " + count + (count === 1 ? " quest" : " quests")}
      </Button>
    </div>}>
    <style>{css}</style>
    <div className="brainstorm" ref={top} onMouseDown={e => e.stopPropagation()}>
      {!connected && <p role="status">Offline. Your words stay here until you reconnect.</p>}
      {error && <div className="brain-notice" role="alert">{error}
        {plan && !plan.busy && <Button disabled={pending || !connected} onClick={() => void request({ action: "get", id: plan.id })}>Refresh draft</Button>}
      </div>}
      {!plan && <div className="brain-intro">
        {!project && <BeingArt being="empress" level={20} theme="dark" size={48} />}
        <p>{!project && "Pick projects for a Grand Quest. "}I’ll challenge the idea and suggest alternatives. You decide.</p>
      </div>}
      {resume && <Button full kind="main" disabled={pending || !connected || recording}
        onClick={() => void request({ action: "get", id: newId })}>Resume saved wish</Button>}
      {!plan && !!recentHere.length && <details open={savedOpen} onToggle={e => setSavedOpen(e.currentTarget.open)}>
        <summary className="fold-sum"><Icon name="down" size={14} />Saved plans ({recentHere.length})</summary>
        {recentHere.map(d => <Button className="brain-row" key={d.id} full disabled={pending || !connected || recording}
          onClick={() => void request({ action: "get", id: d.id })}>
          <strong className="brain-preview">{d.turns[0]?.text || "Plan"}</strong>
          <small>{d.quests?.length ? "View quests" : d.busy ? "Thinking" : "Resume draft"} · {short(d.updated)} · {d.projects.map(id => names.get(id)).join(", ")}</small>
        </Button>)}
      </details>}
      {owner && ((!plan && !project) || editing)
        ? <ProjectPicker projects={projects} selected={selected} disabled={pending} toggle={id => {
            const next = selected.includes(id) ? selected.filter(item => item !== id) : [...selected, id]
            setSelected(next)
          }} />
        : <div className="brain-line">
          <span className="brain-scope">{projectList}</span>
          {owner && active && !busy && <Button size="sm" disabled={recording} onClick={() => setBeforeEdit(selected)} icon={<Icon name={selected.length > 1 ? "edit" : "plus"} />}>
            {selected.length > 1 ? "Projects" : "Add projects"}
          </Button>}
        </div>}
      {editing && <div className="brain-line">
        <Button onClick={() => { setSelected(beforeEdit); setBeforeEdit(undefined) }}>Cancel</Button>
        <Button kind="main" disabled={invalid || pending} onClick={() => setBeforeEdit(undefined)}>Use selection</Button>
      </div>}
      {changed && !editing && <p className="brain-notice">Update the draft to check the new scope. Earlier answers stay in the conversation.</p>}
      {plan && invalid && <p role="alert">Choose an available project to continue.</p>}
      {plan && !editing && !changed && <>
        {plan.busy && <div role="status" className="brain-wait">
          <Tag tone="run" pulse>{selected.length > 1 ? "Grand God is planning" : "Your God is planning"}</Tag>
          <p>You can close this and return from Saved plans.</p>
        </div>}
        {plan.error && <div className="brain-notice" role="alert">{plan.error}
          {!current && <Button disabled={busy || !connected} onClick={() => void request({ action: "retry", id: plan.id, version: plan.version })}>Try again</Button>}
        </div>}
        {current && !plan.busy && <div className="brain-round" key={plan.version} aria-live="polite">
          {!started && <div className="brain-stage"><Tag tone={reviewing ? "done" : "you"} shape="none">{phase && phase[0]!.toUpperCase() + phase.slice(1)}</Tag>
            <small>Phase {phase && phases.indexOf(phase) + 1} of {phases.length}</small></div>}
          {reviewing ? <PlanReview draft={plan} reply={current} projects={projects} close={close} /> :
            <PlanQuestion
              reply={current}
              selected={multi ? selectedChoices : []}
              disabled={multi ? pending || invalid || !active : pending || writing || !connected || invalid || !active}
              sending={pending}
              sendDisabled={pending || writing || !connected || invalid || !active || !selectedChoices.length || draft.files.some(f => !f.ready || !f.id)}
              writing={writing}
              onPick={label => multi ? toggleChoice(label) : send(label, { fromChoice: true, picksKey })}
              onSendSelected={() => {
                if (!selectedChoices.length) return
                const formatted = formatPlanChoices(currentChoices, selectedChoices)
                if (formatted) send(formatted, { fromChoice: true, picksKey })
              }}
              onClearSelected={() => { if (picksKey) dropPicks(picksKey) }}
            />}
        </div>}
      </>}
      {controls && !editing && <div className="brain-input"
        onPaste={e => {
          if (!owner || pending || !e.clipboardData.files.length) return
          e.preventDefault()
          draft.add(e.clipboardData.files)
        }}
        onDragOver={e => { if (e.dataTransfer.types.includes("Files")) e.preventDefault() }}
        onDrop={e => {
          if (!e.dataTransfer.files.length) return
          e.preventDefault()
          if (owner && !pending) draft.add(e.dataTransfer.files)
        }}>
        <Field label={inputLabel}>
          <textarea ref={area} aria-label={inputLabel} rows={plan ? 2 : 3} maxLength={20000} readOnly={pending} value={draft.text}
            placeholder={plan ? "Answer, change direction or ask for research…" : "What would you like to achieve?"}
            onChange={e => draft.write(e.currentTarget.value)} />
        </Field>
        <Tray files={draft.files} onDrop={draft.remove} onRetry={draft.retry} onAttachMarked={draft.mark} />
        {draft.notes.map(n => <p role="status" key={n}>{n}</p>)}
        {!!draft.files.length && <small>Quests receive the reviewed briefs. Files added in chat keep their workspace access.</small>}
        <Dictation key={field} field={field} target={owner ? {} : { project: selected[0] }} value={draft.text} onChange={draft.write} textarea={area}
          around={button => <div className="brain-actions" onMouseDown={e => e.preventDefault()}>
          {owner && <>
            <input ref={picker} hidden type="file" multiple onChange={e => { if (e.target.files) draft.add(e.target.files); e.target.value = "" }} />
            <Button icon={<Icon name="clip" />} aria-label="Attach files to draft" disabled={pending} onClick={() => picker.current?.click()}>{null}</Button>
          </>}
          {button}
          <Button className="brain-send" kind={reviewing && !writing ? "quiet" : "main"} icon={<Icon name="send" />} loading={pending}
            disabled={invalid || !!resume || !connected || recording || (!draft.text.trim() && !changed && !draft.files.length) || draft.files.some(f => !f.ready)} onClick={() => send()}>
            {!plan ? "Brainstorm" : changed ? "Update plan" : "Reply"}
          </Button>
        </div>} />
      </div>}
      {plan && <AnswerHistory turns={plan.turns} revise={reviewing && active && !editing && !changed && !busy && !writing
        ? text => { draft.write(text); area.current?.focus() } : undefined} />}
      {plan && !started && <Button full onClick={close}>Save for later</Button>}
    </div>
  </Sheet>
}
