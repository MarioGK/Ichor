/** Compact entry to the same private, newest-first index as All Gods. */
import { useEffect, useRef, useState } from "react"
import { planLinkId } from "../../address.ts"
import type { PlanSummary } from "../../plan-draft.ts"
import { useMe, useProjects } from "../live.ts"
import { go, Icon, type Route } from "../ui.tsx"
import { canPlanIn, planStatus, useUnfinishedPlans } from "../unfinished-plans.ts"
import { Planner } from "./brainstorm-open.tsx"
import { Button, Sheet } from "./kit.tsx"
import "./plan-shortcuts.css"

type Props = { route: Route; project?: string; onNew?: () => void }
const chat = (project: string) => "w/" + encodeURIComponent(project) + "/chat"

export function PlanShortcuts({ route, project, onNew }: Props) {
  const me = useMe()
  const projects = useProjects()
  const eligible = !!me && (!project || projects.some(p => p.id === project && canPlanIn(me, p)))
  const { plans, contextKey, error, refresh } = useUnfinishedPlans(eligible)
  const rows = project ? plans.filter(d => d.projects.includes(project)) : plans
  const first = rows[0]
  const linked = eligible && project && route.name === "workspace-chat" && route.id === project
    ? planLinkId(route.raw) : undefined
  const [show, setShow] = useState("")
  const expanded = !!contextKey && show === contextKey && !linked
  const last = useRef(route.raw)
  useEffect(() => {
    setShow("")
    if (!project && last.current !== route.raw && (route.at === "home" || route.at === "menu")) refresh()
    last.current = route.raw
  }, [project, route.at, route.raw, refresh])
  // A close, browser Back or a workspace switch may leave a changed plan behind.
  useEffect(() => {
    if (linked) return refresh
  }, [linked, refresh])
  if (!eligible || !me) return null

  function entry(d: PlanSummary) {
    const where = project ?? d.projects[0]!
    const context = project ? "" : projects.find(p => p.id === where)?.name
    return <Button key={d.id} data-plan-continue={d.id} size="sm" full className="plan-continue"
      aria-haspopup="dialog" feelKind="open" onClick={() => {
        setShow("")
        go(chat(where) + "?plan=" + d.id)
      }}>
      <span>Continue plan · {planStatus[d.status]}</span>
      <strong>{context && context + " · "}{d.title}</strong>
    </Button>
  }

  return <>
    {first && <div className="plan-shortcuts" data-plan-shortcuts={project ? "chat" : "menu"}>
      {entry(first)}
      {rows.length > 1 && <Button size="sm" aria-label={`Your plans (${rows.length})`} aria-haspopup="dialog"
        data-plan-more="" aria-expanded={expanded} onClick={() => setShow(contextKey)}>
        {rows.length} <Icon name="down" size={12} />
      </Button>}
      {onNew && <Button size="sm" data-plan-new="" aria-label="New plan" onClick={onNew}>New</Button>}
    </div>}
    {!first && error && (project || route.at === "menu") && <Button size="sm" onClick={refresh}>Retry loading plans</Button>}
    {expanded && first && <Sheet open title="Your plans" onClose={() => setShow("")}>
      <div className="plan-list">{rows.map(entry)}</div>
    </Sheet>}
    {linked && project && <Planner key={linked} me={me} project={project} resumeId={linked}
      onMove={next => go(chat(next) + "?plan=" + linked, true)}
      close={() => go(chat(project), true)} />}
  </>
}
