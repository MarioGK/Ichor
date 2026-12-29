import { useEffect, useState } from "react"
import { useMe } from "../live.ts"
import { Icon } from "../ui.tsx"
import { refreshUnfinishedPlans } from "../unfinished-plans.ts"
import { onWhere } from "../where.ts"
import { Button } from "./kit.tsx"
import { later } from "./later.tsx"
import "./brainstorm-open.css"

export const Planner = later(async () => (await import("./brainstorm.tsx")).Brainstorm, "div")

/** The private planner loads only on demand. Regular Send never enters this path. */
export function PlanOpen({ project, disabled }: { project?: string; disabled?: boolean }) {
  const me = useMe()
  const [reader, setReader] = useState("")
  const open = !!reader && reader === me?.id
  useEffect(() => {
    if (!open) { setReader(""); return }
    const off = onWhere(() => setReader(""))
    return () => { off(); refreshUnfinishedPlans() }
  }, [open])
  if (!me || me.role === "guest" || ("trying" in me && me.trying) || (!project && me.role !== "owner")) return null
  return <>
    <Button data-plan-open={project || "grand"} size="sm" disabled={disabled}
      icon={project ? undefined : <Icon name="scope-all" />}
      aria-label={project ? "Plan first" : "Grand God"}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setReader(me.id)}>
      {project ? <>Plan<span className="plan-wide"> first</span></> : "Grand God"}
    </Button>
    {open && <Planner key={me.id} me={me} project={project} close={() => setReader("")} />}
  </>
}
