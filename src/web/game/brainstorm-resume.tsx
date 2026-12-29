import { useLayoutEffect, useState, type ReactNode } from "react"
import type { PlanDraft } from "../../plan-draft.ts"
import type { User } from "../../types.ts"
import { useLiveSlice } from "../live.ts"
import { planScope } from "../unfinished-plans.ts"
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
  return found.by === me.id && (me.role === "owner" || me.role === "member") && !("trying" in me && me.trying) &&
    Array.isArray(found.projects) && found.projects.length > 0 && found.projects.length <= 12 &&
    new Set(found.projects).size === found.projects.length &&
    found.projects.every(id => available.includes(id)) && (me.role === "owner" || found.projects.length === 1)
}

export function canResumePlan(found: PlanDraft, me: User, project: string, resumeId: string, active: string[]) {
  return /^[a-f0-9]{24}$/.test(resumeId) && found.id === resumeId && ownPlan(found, me, active) &&
    found.projects.includes(project) && !!found.turns?.length && !found.quests
}

export function ResumePlan(props: Props) {
  const { me, project, resumeId, close } = props
  const live = useLiveSlice(s => ({ me: s.me, project: s.project, state: s.state, hellos: s.hellos }))
  const scope = planScope(live)
  if (!scope || live.me?.id !== me.id || live.me.role !== me.role ||
      !project || !scope.projects.has(project) || !/^[a-f0-9]{24}$/.test(resumeId)) {
    return <Sheet open title="Continue your plan" onClose={close}>
      <p role="status">{live.state === "open" ? "This plan is unavailable." : "Waiting to reconnect…"}</p>
    </Sheet>
  }
  return <ReadPlan key={JSON.stringify([scope.key, project, resumeId])}
    {...props} project={project} active={[...scope.projects]} />
}

function ReadPlan({ me, project, resumeId, close, active, children }: Props & { project: string; active: string[] }) {
  const [plan, setPlan] = useState<PlanDraft>()
  const [failed, setFailed] = useState(false)
  useLayoutEffect(() => {
    if (failed) return
    let gone = false
    void planRequest({ action: "get", id: resumeId, project }).then(found => {
      if (gone) return
      if (canResumePlan(found, me, project, resumeId, active)) setPlan(found)
      else setFailed(true)
    }).catch(() => { if (!gone) setFailed(true) })
    return () => { gone = true }
  }, [failed])
  if (plan) return children(plan)
  return <Sheet open title="Continue your plan" onClose={close}>
    {failed ? <>
      <p role="alert">Couldn’t reopen this plan. Try again or check Saved plans.</p>
      <Button onClick={() => setFailed(false)}>Try again</Button>
    </> : <p role="status">Opening your plan…</p>}
  </Sheet>
}
