import { useLayoutEffect, useState, type ReactNode } from "react"
import type { PlanDraft } from "../../plan-draft.ts"
import type { User } from "../../types.ts"
import { useLiveSlice } from "../live.ts"
import { planRequest } from "../planning.ts"
import { Button, Sheet } from "./kit.tsx"

type Props = {
  me: User
  project?: string
  resumeId: string
  close: () => void
  children: (plan: PlanDraft) => ReactNode
}

export function ownPlan(found: PlanDraft, me: User, available: string[]) {
  return found.by === me.id && me.role !== "guest" && found.projects.length > 0 && found.projects.length <= 12 &&
    new Set(found.projects).size === found.projects.length &&
    found.projects.every(id => available.includes(id)) && (me.role === "owner" || found.projects.length === 1)
}

// The directory preview can be out of date by the time the person taps it.
// The signed-in read, not a cached question or a status, identifies the draft.
export function canResumePlan(found: PlanDraft, me: User, project: string, resumeId: string, active: string[]) {
  return !!resumeId && found.id === resumeId && ownPlan(found, me, active) &&
    found.projects.includes(project) && !!found.turns.length && !found.quests
}

// Discard the entire editor, including pending reads, at each access or connection boundary.
export function ResumePlan(props: Props) {
  const { me, project, resumeId, close } = props
  const live = useLiveSlice(s => ({ reader: s.me, projects: s.project, state: s.state, hello: s.hellos }))
  const active = live.projects.filter(p => !p.archived).map(p => p.id).sort()
  if (live.state !== "open" || live.reader?.id !== me.id || live.reader.role !== me.role ||
      me.role === "guest" || !project || !active.includes(project) || !resumeId) {
    return <Sheet open title="Continue your plan" onClose={close}>
      <p role="status">{live.state === "open" ? "This plan is unavailable." : "Waiting to reconnect…"}</p>
    </Sheet>
  }
  return <ReadPlan key={JSON.stringify([me.id, me.role, project, resumeId, live.hello, active])}
    {...props} project={project} active={active} />
}

function ReadPlan({ me, project, resumeId, close, active, children }: Props & { project: string; active: string[] }) {
  const [plan, setPlan] = useState<PlanDraft>()
  const [failed, setFailed] = useState(false)
  useLayoutEffect(() => {
    if (failed) return
    let gone = false
    void planRequest({ action: "get", id: resumeId }).then(found => {
      if (gone) return
      if (canResumePlan(found, me, project, resumeId, active)) setPlan(found)
      else setFailed(true)
    }).catch(() => { if (!gone) setFailed(true) })
    return () => { gone = true }
  }, [failed]) // The key above binds this read to a single reader, scope and hello.
  if (plan) return children(plan)
  return <Sheet open title="Continue your plan" onClose={close}>
    {failed ? <>
      <p role="alert">Couldn’t reopen this plan. Try again or check Saved plans.</p>
      <Button onClick={() => setFailed(false)}>Try again</Button>
    </> : <p role="status">Opening your plan…</p>}
  </Sheet>
}
