/** "Use as template" action for delivered Victory quests. Loads Brainstorm only on demand. */
import { useEffect, useRef, useState } from "react"
import type { Project, Quest, User } from "../../types.ts"
import { peekPlanInput } from "../composer.tsx"
import { change, useLiveStore } from "../live.ts"
import { Icon } from "../ui.tsx"
import { Button } from "./kit.tsx"
import { later } from "./later.tsx"
import {
  canUseQuestTemplate,
  formatQuestTemplate,
  openTemplateDraft,
  parseQuestTemplateResponse,
  replaceTemplateDraft,
  templateRecoveryKey,
  type PlanTemplate,
} from "./quest-template.ts"

const Planner = later(async () => (await import("./brainstorm.tsx")).Brainstorm, "div")

type OpenState = {
  meId: string
  project: string
  quest: string
  key: string
  active: PlanTemplate
  fresh?: PlanTemplate
}

export function QuestTemplateOpen({
  q,
  project,
  me,
  guest,
  locked,
  connected,
}: {
  q: Quest
  project?: Project
  me?: User
  guest?: boolean
  locked?: boolean
  connected: boolean
}) {
  const allowed = canUseQuestTemplate(q, { me, guest, locked, project })
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const [open, setOpen] = useState<OpenState>()
  const lockRef = useRef(false)
  const seqRef = useRef(0)
  const mountedRef = useRef(true)
  const scopeKey = `${me?.id ?? ""}\0${q.project}\0${q.id}`

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      seqRef.current++
      lockRef.current = false
    }
  }, [])

  // Invalidate in-flight responses and close open sheet when the source quest or signed-in account changes.
  useEffect(() => {
    seqRef.current++
    lockRef.current = false
    setPending(false)
    setError("")
    setOpen(undefined)
  }, [scopeKey])

  // Close immediately if access, archive state, or undo status changes while the template draft is open.
  useEffect(() => {
    if (!allowed) {
      seqRef.current++
      lockRef.current = false
      setPending(false)
      setError("")
      setOpen(undefined)
    }
  }, [allowed])

  if (!allowed || !me) return null

  const openFromQuest = async () => {
    if (lockRef.current || !connected) {
      if (!connected) setError("No connection. Reconnect and try again.")
      return
    }
    const reqId = ++seqRef.current
    const reqUser = me.id
    const reqProject = q.project
    const reqQuest = q.id
    lockRef.current = true
    setPending(true)
    setError("")
    try {
      const answer = await change("brainstorm", {
        action: "template",
        project: reqProject,
        quest: reqQuest,
      }, 12_000)
      if (!mountedRef.current || reqId !== seqRef.current) return

      const live = useLiveStore.getState()
      const liveQuest = live.quest.find(item => item.id === reqQuest && item.project === reqProject)
      const liveProject = live.projectById.get(reqProject)
      if (live.state !== "open") {
        setError("No connection. Reconnect and try again.")
        return
      }
      if (
        live.me?.id !== reqUser ||
        !liveQuest ||
        !canUseQuestTemplate(liveQuest, {
          me: live.me,
          guest: false,
          locked: !!liveProject?.archived,
          project: liveProject,
        })
      ) {
        setError("This template is no longer available.")
        return
      }

      if (!answer.ok) {
        setError(answer.why || "Could not load this template. Try again.")
        return
      }

      const payload = parseQuestTemplateResponse(answer.output)
      const freshText = formatQuestTemplate(payload)
      const key = templateRecoveryKey(reqUser, reqProject, reqQuest)
      const result = openTemplateDraft({
        key,
        freshText,
        existingText: id => peekPlanInput("plan " + id).text,
        existingHasFiles: id => peekPlanInput("plan " + id).hasFiles,
      })

      setOpen({
        meId: reqUser,
        project: reqProject,
        quest: reqQuest,
        key,
        active: result.active,
        fresh: result.fresh,
      })
    } catch (reason) {
      if (!mountedRef.current || reqId !== seqRef.current) return
      setError(reason instanceof Error ? reason.message : "Could not load this template. Try again.")
    } finally {
      if (reqId === seqRef.current) {
        lockRef.current = false
        if (mountedRef.current) setPending(false)
      }
    }
  }

  const useFresh = open?.fresh
    ? () => {
        const fresh = open.fresh
        if (!fresh) return
        const live = useLiveStore.getState()
        const liveQuest = live.quest.find(item => item.id === open.quest && item.project === open.project)
        const liveProject = live.projectById.get(open.project)
        if (
          live.me?.id !== open.meId ||
          !liveQuest ||
          !canUseQuestTemplate(liveQuest, {
            me: live.me,
            guest: false,
            locked: !!liveProject?.archived,
            project: liveProject,
          })
        ) {
          setOpen(undefined)
          setError("This template is no longer available.")
          return
        }
        replaceTemplateDraft(open.key, fresh)
        setOpen({ ...open, active: fresh, fresh: undefined })
      }
    : undefined

  return (
    <div className="gq-template-open">
      <Button
        kind="quiet"
        data-template-open={q.id}
        icon={<Icon name="make-quest" size={16} />}
        loading={pending}
        disabled={!connected}
        aria-haspopup="dialog"
        aria-expanded={!!open}
        onClick={() => void openFromQuest()}
      >
        Use as template
      </Button>
      {error && <p className="gq-template-warn" role="alert">{error}</p>}
      {!connected && !error && <small className="gq-dim">Connect to copy this quest as a template.</small>}
      {open && (
        <Planner
          key={`${open.meId}:${open.project}:${open.quest}:${open.active.id}`}
          me={me}
          project={open.project}
          template={open.active}
          templateKey={open.key}
          freshTemplate={open.fresh}
          onUseFresh={useFresh}
          close={() => setOpen(undefined)}
        />
      )}
    </div>
  )
}
