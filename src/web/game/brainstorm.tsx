/** A private conversation. Only the explicit Start control can release reviewed briefs. */
import { type HTMLAttributes, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { phases, type PlanDraft, type PlanReply, type PlanRequest } from "../../plan-draft.ts"
import { planQuestions } from "../../plan-questions.ts"
import type { AnswerDraft } from "./plan-answers.ts"
import { PlanQuestionGroup } from "./plan-question-group.tsx"
import { usePlanAnswers, usePreviousAnswers } from "./use-plan-answers.ts"
import type { User } from "../../types.ts"
import { clearPlannedWish, copyPlanInput, usePlanInput } from "../composer.tsx"
import { sends, useDevice } from "../device.ts"
import { Dictation, notifySent } from "../dictation.tsx"
import { useLiveSlice, useLiveStore } from "../live.ts"
import { makeId } from "../outbox.ts"
import { planRequest } from "../planning.ts"
import { canPlanIn } from "../unfinished-plans.ts"
import { Tray } from "../tray.tsx"
import { Icon, short } from "../ui.tsx"
import { useVoice } from "../voice/take.ts"
import { BeingArt } from "./art.tsx"
import { PlanAuthor, usePlanScroll, usePlanSuggestion, useReplyHeight } from "./brainstorm-chat.tsx"
import { AnswerHistory, formatPlanChoices, PlanQuestion, PlanReview, ProjectPicker, type AdaptivePlanReply, type PlanComparison } from "./brainstorm-parts.tsx"
import { ownPlan, ResumePlan } from "./brainstorm-resume.tsx"
import { Button, Field, Sheet, Tag } from "./kit.tsx"
import {
  clearTemplateDraft,
  MAX_PLAN_TEXT,
  saveTemplateDraft,
  seedTemplateDraft,
  templateExceedsLimit,
  templateIdRecoveryKey,
  type PlanTemplate,
} from "./quest-template.ts"
import { planChanges } from "./plan-changes.ts"
import css from "./brainstorm.css" with { type: "text" }

type Props = {
  me: User
  project?: string
  resumeId?: string
  onMove?: (project: string) => void
  template?: PlanTemplate
  templateKey?: string
  freshTemplate?: PlanTemplate
  onUseFresh?: () => void
  close: () => void
}
type Request = Exclude<PlanRequest, { action: "resume" | "list" | "reviewed" }>
type AckFailure = { key: string; id: string; version: number; message: string; stale: boolean }
type SendMeta = { fromChoice?: boolean; picksKey?: string }
const problem = (error: unknown) => error instanceof Error ? error.message : "Reopen the draft and try again."
const isStaleError = (message: string) => /draft changed|reviewed plan changed|release rules changed|evidence changed/i.test(message)
const replySig = (reply?: PlanReply) => reply
  ? JSON.stringify([reply.phase, reply.text, reply.question ?? "", reply.proof ?? "", reply.briefs ?? [], reply.choices ?? [], reply.sources ?? [], reply.questions ?? []])
  : ""

export function planTurnKey(plan: Pick<PlanDraft, "id" | "version" | "turns"> | undefined): string {
  const reply = plan?.turns.at(-1)?.reply
  if (!plan || !reply) return ""
  return JSON.stringify([plan.id, plan.version, plan.turns.length, reply.phase, reply.question ?? "", ...(reply.questions ? [reply.questions] : [])])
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

function EarlierAnswers({ plan, id, record, forget }: {
  plan: PlanDraft; id: string; record: AnswerDraft; forget: () => void
}) {
  const { tray, accepted } = usePreviousAnswers(plan, id, record, forget)
  return <details className="brain-saved">
    <summary className="fold-sum">Unsent edits for earlier questions</summary>
    {!accepted && record.answers.map((answer, index) => <div key={index}>
      <strong>{record.questions[index]?.question}</strong>
      <p>{answer.selected.join(", ")}</p>
      <p style={{ whiteSpace: "pre-wrap" }}>{answer.text}</p>
    </div>)}
    <Tray files={tray.files} onDrop={tray.remove} onRetry={tray.retry} onAttachMarked={tray.mark} />
    <Button onClick={() => { tray.clear(); forget() }}>Clear earlier edits</Button>
  </details>
}

export function Brainstorm(props: Props) {
  const { reader, readOnly } = useLiveSlice(s => ({ reader: s.me, readOnly: s.readOnlySession }))
  // Bookmarks and Plan first can bypass the private directory entirely.
  if (readOnly) return <Sheet open title="Planning" onClose={props.close}>
    <p role="status">Planning is unavailable in this read-only session.</p>
  </Sheet>
  if (props.resumeId !== undefined) return <ResumePlan {...props} resumeId={props.resumeId}>
    {saved => <Conversation {...props} saved={saved} />}
  </ResumePlan>
  if (!reader || reader.role === "guest" || ("trying" in reader && reader.trying) || reader.id !== props.me.id || reader.role !== props.me.role) return null
  return <Conversation key={JSON.stringify([reader.id, reader.role, props.project])} {...props} />
}

function Conversation({ me, project, onMove, template, templateKey, freshTemplate, onUseFresh, close, saved }: Props & { saved?: PlanDraft }) {
  const owner = me.role === "owner"
  const isTemplate = !!template
  const { all, connected, hello } = useLiveSlice(s => ({ all: s.project, connected: s.state === "open", hello: s.hellos }))
  const projects = useMemo(() => all.filter(p => canPlanIn(me, p)), [all, me])
  const available = projects.map(p => p.id)
  const names = new Map(projects.map(p => [p.id, p.name]))
  const storage = (key: string) => JSON.stringify(["plan", me.id, key])
  const origin = storage("new " + (project ?? ""))
  const [newId] = useState(() => saved?.id ?? template?.id ?? (remembered(origin) || makeId()))
  const recoveryKey = template ? (templateKey ?? templateIdRecoveryKey(me.id, project, template.id)) : undefined
  const [plan, setPlan] = useState<PlanDraft | undefined>(saved)
  const [recent, setRecent] = useState<PlanDraft[]>([])
  const [selected, setSelected] = useState<string[]>(() => {
    if (saved) return saved.projects
    const scope = !isTemplate && owner && remembered(storage("scope " + newId))
    if (scope) return scope.split(",")
    return project ? [project] : projects.length === 1 ? [projects[0]!.id] : []
  })
  const [beforeEdit, setBeforeEdit] = useState<string[]>()
  const editing = !!beforeEdit
  const [error, setError] = useState("")
  const [stalePlan, setStalePlan] = useState(false)
  const [ackError, setAckError] = useState<AckFailure>()
  const [pending, setPending] = useState(false)
  const [savedOpen, setSavedOpen] = useState(false)
  const [pickedByTurn, setPickedByTurn] = useState<Record<string, string[]>>({})
  const [pageVisible, setPageVisible] = useState(() => typeof document === "undefined" || document.visibilityState !== "hidden")
  const lock = useRef(false)
  const seededIdRef = useRef<string | undefined>(undefined)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const planRef = useRef<PlanDraft | undefined>(plan)
  planRef.current = plan
  const ackInFlight = useRef(false)
  const ackAttempted = useRef(new Set<string>())
  const ackDone = useRef(new Set<string>())
  const lockedDiff = useRef<{ key: string; value: PlanComparison | undefined } | undefined>(undefined)
  const area = useRef<HTMLTextAreaElement>(null)
  const picker = useRef<HTMLInputElement>(null)
  const { enter } = useDevice()
  const latest = plan?.turns.at(-1)
  const latestIndex = plan ? plan.turns.length - 1 : -1
  const questions = planQuestions(latest?.reply)
  const current: AdaptivePlanReply | undefined = latest?.reply?.questions && questions.length === 1
    ? { ...latest.reply, ...questions[0], questions: undefined } : latest?.reply
  const changed = !!plan && (plan.projects.length !== selected.length || !selected.every(id => plan.projects.includes(id)))
  const group = usePlanAnswers(plan, me.id)
  const grouped = !!group.key && !changed && !editing
  const [groupRecording, setGroupRecording] = useState(false)
  const field = grouped ? group.key : "plan " + (plan?.id ?? newId)
  const draft = usePlanInput(field)
  const message = grouped ? group.text : draft.text
  const overLimit = templateExceedsLimit(message)
  const take = useVoice(field, me.id)
  const recording = groupRecording || (!!take && take.state !== "failed" && take.state !== "done")
  useLayoutEffect(() => {
    if (grouped) group.syncTray(draft.files.length)
  }, [field, draft.files.length, group.answers])
  const turnKey = planTurnKey(plan)
  const picksKey = turnKey ? storage("picks " + turnKey) : ""
  const currentChoices = current?.choices ?? []
  const multi = current?.multi === true
  const validLabels = new Set(currentChoices.map(c => c.label))
  const savedPicks = picksKey ? (pickedByTurn[picksKey] ?? readPicks(picksKey)) : []
  const selectedChoices = savedPicks.filter(label => validLabels.has(label))
  const started = !!plan?.quests?.length
  const invalid = !selected.length || selected.some(id => !names.has(id))
  const reviewing = current?.phase === "review" && !!current.briefs?.length
  const waiting = !!plan?.busy || !!plan?.starting && !plan.error
  const busy = pending || waiting
  const writing = !!draft.text.trim() || !!draft.files.length || recording
  const outstanding = writing || !!group.previous.length
  const active = !started && !plan?.starting
  const reviewSig = useMemo(() => (reviewing ? replySig(current) : ""), [reviewing, current])
  const roundSig = useMemo(() => replySig(latest?.reply), [latest?.reply])
  const roundKey = plan ? `${plan.id}:${latestIndex}:${roundSig}` : ""
  const reviewKey = plan && reviewing && !started ? `${me.id}:${plan.id}:${latestIndex}:${reviewSig}` : ""
  const liveComparison = useMemo<PlanComparison | undefined>(
    () => (plan && reviewing && !started ? planChanges(plan) : undefined),
    [plan, reviewing, started],
  )
  if (reviewKey && lockedDiff.current?.key !== reviewKey) {
    lockedDiff.current = { key: reviewKey, value: liveComparison }
  } else if (reviewKey && !lockedDiff.current?.value && liveComparison) {
    lockedDiff.current = { key: reviewKey, value: liveComparison }
  } else if (!reviewKey) {
    lockedDiff.current = undefined
  }
  const comparison = reviewKey ? (lockedDiff.current?.value ?? liveComparison) : undefined
  const canAckReview = !!plan && !started && !plan.starting && !plan.busy && !editing && !changed && !invalid && reviewing && connected && pageVisible && !stalePlan
  const grand = selected.length > 1 || (!plan && !project)
  const being = grand ? "empress" : names.get(selected[0] ?? "") ?? "ichor"
  const title = grand ? "Grand God" : "Plan first"
  const recentHere = recent.filter(d => d.id !== plan?.id && ownPlan(d, me, available) && (!project || d.projects.includes(project)))
  const resume = !plan && recentHere.find(d => d.id === newId)
  const { stream, away, latest: jumpToLatest } = usePlanScroll(editing || changed ? "" : roundKey + started, waiting)

  useEffect(() => {
    const onVisibility = () => setPageVisible(document.visibilityState !== "hidden")
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [])

  const writeDraft = (text: string) => {
    draft.write(text)
    if (isTemplate && recoveryKey && !plan) {
      saveTemplateDraft(recoveryKey, { id: newId, text, seeded: true, updated: Date.now() })
    }
  }

  useLayoutEffect(() => {
    if (saved) return
    if (isTemplate) {
      if (!plan && recoveryKey && template && seededIdRef.current !== template.id) {
        seededIdRef.current = template.id
        seedTemplateDraft({
          recoveryKey,
          template,
          currentText: draft.text,
          hasFiles: draft.files.length > 0,
          write: draft.write,
        })
      }
      return
    }
    // Receiving a saved turn must not restore the new-wish ID cleared on acknowledgement.
    if (plan) return
    remember(origin, newId)
    if (project) copyPlanInput("plan " + newId, project)
  }, [isTemplate, plan, recoveryKey, template, project, newId, origin, saved])

  useEffect(() => {
    if (isTemplate) return
    if (!plan && !editing && owner && remembered(origin) === newId) remember(storage("scope " + newId), selected.join(","))
  }, [isTemplate, plan, editing, owner, origin, newId, selected])

  const offer = usePlanSuggestion(
    owner && active && !grouped && !changed && !editing && !waiting && !stalePlan ? current : undefined,
    picksKey, me.id, area, draft.text, writeDraft, invalid || pending || !connected || recording || overLimit, plan?.turns,
  )

  useReplyHeight(area, field, draft.text, active && !editing)

  useEffect(() => {
    let gone = false
    if (connected && !saved && !isTemplate) void planRequest({ action: "list" }).then(plans => {
      if (!gone && mounted.current && useLiveStore.getState().me?.id === me.id) setRecent(plans)
    }, reason => {
      if (!gone && mounted.current && useLiveStore.getState().me?.id === me.id) setError(problem(reason))
    })
    return () => { gone = true }
  }, [connected, hello, me.id, saved, isTemplate])

  function receive(next: PlanDraft, opts?: { preserveChoices?: boolean }) {
    const samePlan = planRef.current?.id === next.id
    setPlan(next)
    if (!opts?.preserveChoices || !samePlan) {
      setSelected(next.projects)
      setBeforeEdit(undefined)
    }
    setSavedOpen(false)
    setError("")
    setStalePlan(false)
    setAckError(undefined)
  }

  function checkResponse(found: PlanDraft, id: string, opening = false, requested?: string[]) {
    const live = useLiveStore.getState()
    if (found.id !== id || live.state !== "open" || live.hellos !== hello || live.me?.id !== me.id || live.me.role !== me.role ||
        !ownPlan(found, live.me, live.project.filter(p => canPlanIn(live.me, p)).map(p => p.id)) || !found.turns?.length ||
        (requested ? requested.length !== found.projects.length || requested.some(p => !found.projects.includes(p))
          : (opening || onMove) && project && !found.projects.includes(project))) {
      throw new Error("This plan is unavailable.")
    }
  }

  const acknowledge = useCallback(async (id: string, version: number, key: string, sig: string) => {
    if (ackInFlight.current || ackDone.current.has(key)) return
    const reqUser = me.id
    ackInFlight.current = true
    ackAttempted.current.add(key)
    setAckError(prev => (prev?.key === key ? undefined : prev))
    try {
      const updated = await planRequest({ action: "reviewed", id, version })
      if (!mounted.current || useLiveStore.getState().me?.id !== reqUser) return
      const activePlan = planRef.current
      if (!activePlan || activePlan.id !== id || activePlan.version !== version) return
      checkResponse(updated, id)
      const sameReview = updated.id === id && !updated.quests?.length && !updated.starting
        && updated.turns.length === activePlan.turns.length
        && replySig(updated.turns.at(-1)?.reply) === sig
      if (!sameReview) {
        setStalePlan(true)
        setError("This draft changed. Reopen it to review the latest version.")
        return
      }
      ackDone.current.add(key)
      setPlan(prev => (prev && prev.id === id && prev.version === version ? { ...prev, ...updated } : prev))
    } catch (reason) {
      if (!mounted.current || useLiveStore.getState().me?.id !== reqUser) return
      const activePlan = planRef.current
      if (!activePlan || activePlan.id !== id || activePlan.version !== version) return
      const message = problem(reason)
      const stale = isStaleError(message)
      setAckError({ key, id, version, message, stale })
      if (stale) {
        setStalePlan(true)
        setError(message)
      }
    } finally {
      ackInFlight.current = false
    }
  }, [me.id, hello])

  useEffect(() => {
    if (!canAckReview || !plan || !reviewKey) return
    if (ackAttempted.current.has(reviewKey) || ackDone.current.has(reviewKey)) return
    void acknowledge(plan.id, plan.version, reviewKey, reviewSig)
  }, [canAckReview, plan, reviewKey, reviewSig, acknowledge])

  useEffect(() => {
    if (!connected || !plan || !waiting) return
    let gone = false
    let timer: ReturnType<typeof setTimeout>
    const reqUser = me.id
    const reqId = plan.id
    const reqVersion = plan.version
    const check = async () => {
      try {
        const found = await planRequest({ action: "get", id: reqId })
        if (gone || !mounted.current || useLiveStore.getState().me?.id !== reqUser) return
        const activePlan = planRef.current
        if (!activePlan || activePlan.id !== reqId || activePlan.version !== reqVersion) return
        checkResponse(found, reqId)
        receive(found)
        return
      } catch (reason) {
        if (gone || !mounted.current || useLiveStore.getState().me?.id !== reqUser) return
        const activePlan = planRef.current
        if (!activePlan || activePlan.id !== reqId || activePlan.version !== reqVersion) return
        setError(problem(reason))
        timer = setTimeout(check, 3000)
      }
    }
    timer = setTimeout(check, 3000)
    return () => { gone = true; clearTimeout(timer) }
  }, [connected, plan, hello, waiting, me.id])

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
    const reqUser = me.id
    const reqPlanId = planRef.current?.id
    const preserveChoices = action.action === "get" && (changed || editing)
    const sendingGroup = grouped && action.action === "send"
    if (grouped && action.action === "send") group.submit(action.media ?? [])
    try {
      const found = await planRequest(action).catch(async reason => {
        // The server may have saved the first turn before the connection failed.
        // Read that exact id before offering to send again.
        if (action.action !== "send" || (planRef.current && !sendingGroup)) throw reason
        if (sendingGroup) {
          if (!mounted.current || useLiveStore.getState().me?.id !== reqUser) throw reason
          const saved = await planRequest({ action: "get", id: action.id }).catch(() => { throw reason })
          if (saved.version === action.version && planTurnKey(saved) === turnKey) throw reason
          return saved
        }
        return planRequest({ action: "get", id: action.id }).catch(() => { throw reason })
      })
      if (!mounted.current || useLiveStore.getState().me?.id !== reqUser) return
      checkResponse(found, action.id, action.action === "get" && !planRef.current, action.action === "send" ? action.projects : undefined)
      const activePlan = planRef.current
      if (action.action !== "get" && activePlan) {
        if (activePlan.id !== action.id || activePlan.version !== action.version) return
      } else if (action.action === "get" && activePlan && activePlan.id !== reqPlanId) {
        return
      }
      const first = found.turns[0]
      const initial = !activePlan && found.id === newId
      if (initial) {
        if (isTemplate) {
          if (recoveryKey) clearTemplateDraft(recoveryKey, newId)
        } else {
          if (project && first) clearPlannedWish(project, first.text, first.media ?? [])
          if (remembered(origin) === newId) remember(origin)
          remember(storage("scope " + newId))
        }
      }
      const sameWish = first && first.text === draft.text.trim() && (first.media?.length ?? 0) === draft.files.length &&
        draft.files.every((f, i) => f.ready && f.id === first.media?.[i])
      if (meta?.picksKey) dropPicks(meta.picksKey)
      if (initial ? sameWish : action.action === "send" && !sendingGroup && !meta?.fromChoice) {
        notifySent(field, draft.text)
        draft.clear()
      }
      if (action.action === "get" && found.id === reqPlanId) {
        ackAttempted.current.delete(`${reqUser}:${found.id}:${found.turns.length - 1}:${replySig(found.turns.at(-1)?.reply)}`)
      }
      // The owner may have deliberately replaced the workspace named in a chat link.
      // Move only after the server confirms this exact selection and author.
      if (action.action === "send" && onMove && project && !found.projects.includes(project)) {
        onMove(found.projects[0]!)
        return
      }
      receive(found, { preserveChoices })
    } catch (reason) {
      if (!mounted.current || useLiveStore.getState().me?.id !== reqUser) return
      const activePlan = planRef.current
      if (action.action !== "get" && activePlan && (activePlan.id !== action.id || activePlan.version !== action.version)) return
      const message = problem(reason)
      if (sendingGroup || isStaleError(message)) setStalePlan(true)
      setError(message)
      if (caret) requestAnimationFrame(() => {
        const target = area.current
        if (!target || !target.isConnected) return
        target.focus({ preventScroll: true })
        target.setSelectionRange(caret.start, caret.end, caret.dir)
      })
    } finally {
      lock.current = false
      if (mounted.current) setPending(false)
    }
  }

  const lastHello = useRef(hello)
  useEffect(() => {
    if (!connected || pending || recording || lastHello.current === hello) return
    lastHello.current = hello
    if (grouped && plan) void request({ action: "get", id: plan.id })
  }, [connected, hello, pending, grouped, plan, recording])

  function send(answer?: string, meta?: SendMeta) {
    if (invalid || stalePlan || busy || resume || !active || !connected || recording || overLimit || draft.files.some(f => !f.ready || !f.id)) return
    if (grouped && (!group.text || answer !== undefined)) return
    const text = grouped ? group.text : answer ?? (draft.text.trim() || (changed ? "Update the plan for the selected projects. Keep my earlier decisions where they still apply." : ""))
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
  const activeAckError = canAckReview && ackError && ackError.key === reviewKey && !ackError.stale ? ackError : undefined
  const count = current?.briefs?.length ?? 0
  const inputLabel = plan ? "Your reply" : isTemplate ? "Template draft" : "Your wish"
  const projectList = selected.map(id => names.get(id) ?? "Unavailable").join(", ")
  const choosing = owner && ((!plan && !project) || editing)
  const label = !plan ? "Brainstorm" : changed ? "Update plan" : "Reply"
  if ((project && !available.includes(project)) || (plan && !ownPlan(plan, me, available))) return <Sheet open title={title} onClose={close}>
    <p role="alert">This plan is unavailable. Check your workspace access.</p>
  </Sheet>
  const fileEvents: HTMLAttributes<HTMLDivElement> = {
    onPaste(e) {
      if (!owner || pending || !e.clipboardData.files.length) return
      e.preventDefault()
      draft.add(e.clipboardData.files)
    },
    onDragOver(e) { if (e.dataTransfer.types.includes("Files")) e.preventDefault() },
    onDrop(e) {
      if (!e.dataTransfer.files.length) return
      e.preventDefault()
      if (owner && !pending) draft.add(e.dataTransfer.files)
    },
  }
  const attach = owner && <>
    <input ref={picker} hidden type="file" multiple onChange={e => { if (e.target.files) draft.add(e.target.files); e.target.value = "" }} />
    <Button icon={<Icon name="clip" />} aria-label="Attach files to draft" disabled={pending} onClick={() => picker.current?.click()}>{null}</Button>
  </>
  const subtitle = started ? "Quest progress" : plan?.starting ? (plan.error ? "Start interrupted" : "Starting your quests")
    : isTemplate && !plan ? "Template draft · Nothing starts automatically" : "Private draft · Only Start creates quests"
  return <Sheet open title={title} subtitle={subtitle}
    onClose={close}
    footer={canStart && <div className="brain-start">
      {outstanding && <small>{group.previous.length ? "Check and clear earlier unsent edits before starting." : "Send or clear your reply before starting."}</small>}
      {stalePlan && !outstanding && <small>Reopen the latest review before starting.</small>}
      <Button kind="you" full icon={<Icon name="play" />} loading={pending} disabled={outstanding || !connected || invalid || !plan.scopeKey || stalePlan}
        onClick={() => void request({ action: "start", id: plan.id, version: plan.version, scopeKey: plan.scopeKey })}>
        {plan.starting ? "Retry Start" : "Start " + count + (count === 1 ? " quest" : " quests")}
      </Button>
    </div>}>
    <style>{css}</style>
    <div className="brainstorm" data-template={isTemplate || undefined} onMouseDown={e => e.stopPropagation()}>
      {!choosing && <div className="brain-tools">
        {away && plan ? <Button size="sm" icon={<Icon name="down" />} onMouseDown={e => e.preventDefault()} onClick={jumpToLatest}>Latest</Button> :
          <span className="brain-scope">{projectList}</span>}
        {owner && active && !busy && <Button size="sm" disabled={recording} onClick={() => setBeforeEdit(selected)} icon={<Icon name={selected.length > 1 ? "edit" : "plus"} />}>
          {selected.length > 1 ? "Projects" : "Add projects"}
        </Button>}
        {plan && !started && <Button size="sm" onClick={close}>Save for later</Button>}
      </div>}
      {!connected && <p role="status" className="brain-notice">Offline. Your words stay here until you reconnect.</p>}
      {error && <div className="brain-notice" role="alert">
        <span>{error}</span>
        {plan && !plan.busy && <Button disabled={pending || !connected}
          data-plan-refresh={stalePlan ? "stale" : "refresh"}
          onClick={() => void request({ action: "get", id: plan.id })}>
          {stalePlan && !grouped ? "Reopen latest review" : "Refresh draft"}
        </Button>}
      </div>}
      {!stalePlan && activeAckError && <div className="brain-notice" role="status" data-plan-ack-error>
        <span>Couldn’t save that you viewed this review. Your comparison stays here.</span>
        <Button disabled={pending || !connected} icon={<Icon name="retry" />}
          onClick={() => void acknowledge(activeAckError.id, activeAckError.version, activeAckError.key, reviewSig)}>
          Retry saving review
        </Button>
      </div>}
      <div ref={stream} className="brain-stream" role="region" aria-label="Private conversation" tabIndex={0}>
        {!plan && freshTemplate && onUseFresh && <div className="brain-notice brain-template-fresh" role="status">
          <span>Keeping your unsent template draft.</span>
          <Button size="sm" disabled={pending || recording} onClick={onUseFresh}>Use fresh copy</Button>
        </div>}
        {!plan && !editing && <div className="brain-intro">
          <BeingArt being={being} level={grand ? 20 : 1} theme="dark" size={128} />
          <div>
            <h3>{isTemplate ? "Make it your own" : grand ? "What could we build together?" : "What’s on your mind?"}</h3>
            <p>{isTemplate
              ? "Edit this copy before you send it. Nothing is sent or started until you choose Brainstorm."
              : <>{grand && "Pick the projects to include. "}I’ll challenge your idea and suggest alternatives. You decide what goes in the plan.</>}</p>
          </div>
        </div>}
        {resume && <Button full kind="main" disabled={pending || !connected || recording}
          onClick={() => void request({ action: "get", id: newId })}>Resume saved wish</Button>}
        {!plan && !editing && !!recentHere.length && <details className="brain-saved" open={savedOpen} onToggle={e => setSavedOpen(e.currentTarget.open)}>
          <summary className="fold-sum"><Icon name="down" size={14} />Saved plans ({recentHere.length})</summary>
          {recentHere.map(d => <Button className="brain-row" key={d.id} full disabled={pending || !connected || recording}
            onClick={() => void request({ action: "get", id: d.id })}>
            <strong className="brain-preview">{d.turns[0]?.text || "Plan"}</strong>
            <small>{d.quests?.length ? "View quests" : d.error ? "Needs attention" : d.starting ? "Starting" : d.busy ? "Thinking" : "Resume draft"} · {short(d.updated)} · {d.projects.map(id => names.get(id) ?? "Unavailable").join(", ")}</small>
          </Button>)}
        </details>}
        {choosing && <ProjectPicker projects={projects} selected={selected} disabled={pending} toggle={id => {
          const next = selected.includes(id) ? selected.filter(item => item !== id) : [...selected, id]
          setSelected(next)
        }} />}
        {editing && <div className="brain-line">
          <Button onClick={() => { setSelected(beforeEdit); setBeforeEdit(undefined) }}>Cancel</Button>
          <Button kind="main" disabled={invalid || pending} onClick={() => setBeforeEdit(undefined)}>Use selection</Button>
        </div>}
        {changed && !editing && <p className="brain-notice" data-plan-latest>Update the draft to check the new scope. Earlier answers stay in the conversation.</p>}
        {plan && invalid && <p role="alert">Choose an available project to continue.</p>}
        {plan && !editing && <AnswerHistory key={plan.id} turns={plan.turns} updated={plan.updated} projects={projects} comparison={comparison} started={started}
          being={being} grand={grand}
          revise={reviewing && active && !changed && !busy && !writing
            ? text => { writeDraft(text); area.current?.focus({ preventScroll: true }) } : undefined} />}
        {plan && group.previous.map(([id, record]) => <EarlierAnswers key={id} plan={plan} id={id} record={record}
          forget={() => group.forget(id, record)} />)}
        {plan && !editing && !changed && <>
          {waiting && <div role="status" className="brain-wait" data-plan-latest>
            <Tag tone="run" pulse>{plan.starting ? "Starting your quests" : grand ? "Grand God is planning" : "Your God is planning"}</Tag>
            <p>You can close this and return from Saved plans.</p>
          </div>}
          {plan.error && <div className="brain-notice" role="alert" data-plan-latest>{plan.error}
            {!current && <Button disabled={busy || !connected} onClick={() => void request({ action: "retry", id: plan.id, version: plan.version })}>Try again</Button>}
          </div>}
          {current && !plan.busy && <div className="brain-round" {...(grouped && active ? fileEvents : {})} key={roundKey} aria-live="polite" data-plan-latest>
            <div className="brain-stage">
              <PlanAuthor being={being} grand={grand} />
              {!started && <small>{current.phase[0]!.toUpperCase() + current.phase.slice(1)} · {phases.indexOf(current.phase) + 1} of {phases.length}</small>}
            </div>
            {reviewing ? <PlanReview draft={plan} reply={current} projects={projects} close={close} comparison={comparison} /> :
              grouped ? <PlanQuestionGroup key={group.key} reply={current} answers={group.answers} onChange={group.change}
                disabled={stalePlan || pending || invalid || !active} owner={owner} turns={plan.turns}
                draftKey={group.key} onRecordingChange={setGroupRecording} project={selected[0]} /> :
              <PlanQuestion
                reply={current}
                selected={multi ? selectedChoices : []}
                disabled={stalePlan || pending || invalid || !active || (!multi && (writing || !connected))}
                sending={pending}
                sendDisabled={stalePlan || pending || writing || !connected || invalid || !active || !selectedChoices.length || draft.files.some(f => !f.ready || !f.id)}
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
          {offer.control}
        </>}
      </div>
      {active && !editing && <div className="brain-input" {...fileEvents}>
        {(overLimit || !!draft.files.length || !!draft.notes.length) && <div className="brain-extras">
          {overLimit && <p className="brain-notice" role="alert">
            This draft is {message.length.toLocaleString()} characters. Shorten it to {MAX_PLAN_TEXT.toLocaleString()} or fewer before brainstorming. Nothing was cut.
          </p>}
          <Tray files={draft.files} onDrop={draft.remove} onRetry={draft.retry} onAttachMarked={draft.mark} />
          {draft.notes.map(n => <p role="status" key={n}>{n}</p>)}
          {!!draft.files.length && <small>Chat files keep their workspace access.</small>}
        </div>}
        {grouped ? <div className="brain-actions">
          {attach}
          <Button className="brain-send" style={{ flex: 1 }} kind="main" icon={<Icon name="send" />} loading={pending}
            disabled={pending || stalePlan || invalid || !connected || recording || waiting || overLimit || !group.text ||
              draft.files.some(f => !f.ready || !f.id)} onClick={() => send()}>Reply</Button>
        </div> : <Dictation key={field} field={field} target={owner ? {} : { project: selected[0] }} value={draft.text} onChange={writeDraft} textarea={area}
          around={(button, voiceBusy) => <div className="brain-actions" onMouseDown={e => { if ((e.target as Element).closest("button")) e.preventDefault() }}>
            {attach}
            <Field label={inputLabel}>
              <textarea ref={area} id={offer.id} aria-label={inputLabel} aria-invalid={overLimit || undefined}
                rows={isTemplate && !plan ? 6 : 1}
                {...(!isTemplate && !overLimit && { maxLength: MAX_PLAN_TEXT })}
                readOnly={pending} value={draft.text}
                placeholder={plan ? "Your reply…" : isTemplate ? "Edit this draft…" : "Your idea…"}
                enterKeyHint={isTemplate && !plan || enter === "line" ? "enter" : "send"}
                onCompositionStart={() => { offer.composing.current = true }}
                onCompositionEnd={() => { offer.composing.current = false }}
                onKeyDown={e => {
                  if (e.defaultPrevented || e.nativeEvent.isComposing || offer.composing.current || e.keyCode === 229) return
                  if (!voiceBusy && offer.shortcut(e)) return
                  if (isTemplate && !plan && !e.metaKey && !e.ctrlKey) return
                  if (sends(e)) {
                    e.preventDefault()
                    if (!e.repeat && !voiceBusy) send()
                  }
                }}
                onChange={e => writeDraft(e.currentTarget.value)} />
            </Field>
            {button}
            <Button className="brain-send" kind={reviewing && !writing ? "quiet" : "main"} icon={<Icon name="send" />} loading={pending}
              disabled={stalePlan || invalid || !!resume || !connected || recording || voiceBusy || waiting || overLimit || (!draft.text.trim() && !changed && !draft.files.length) || draft.files.some(f => !f.ready)} onClick={() => send()}>
              {label}
            </Button>
          </div>} />}
      </div>}
    </div>
  </Sheet>
}
