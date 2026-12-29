import { useState } from "react"
import type { Project } from "../../types.ts"
import { useInboxPrioritySave } from "./inbox-priority-save.ts"
import { Button, Field, Sheet } from "./kit.tsx"
import css from "./inbox-priority.css" with { type: "text" }

type Props = { projects: Project[]; priorities: Record<string, 1 | 2>; connected: boolean }

export function InboxPriority({ projects, priorities, connected }: Props) {
  const [open, setOpen] = useState(false)
  const { choose, pending, errors } = useInboxPrioritySave(priorities, connected)
  return <>
    <Button kind="quiet" size="sm" className="ib-priority" aria-haspopup="dialog" aria-expanded={open}
      onClick={e => {
        // Touch browsers may leave focus on the previous control. The sheet restores this trigger.
        e.currentTarget.focus({ preventScroll: true })
        setOpen(true)
      }}>Project priorities</Button>
    {open && <Sheet open onClose={() => setOpen(false)} title="Project priorities"
      subtitle="Higher priorities appear first in your Inbox. Choose Normal to reset.">
      <style>{css}</style>
      {!connected && <div role="status">Offline. Reconnect to change priorities.</div>}
      {!projects.length ? <div role="status">No projects yet.</div> :
        <div className="ib-priorities">
          {projects.map(({ id, name }) => {
            const saving = pending.has(id)
            const error = errors.get(id)
            return <Field key={id} label={name} hint={saving ? "Saving…" : undefined}
              error={error && `${error} Choose a level again to retry.`}>
              <select data-priority-project={id} disabled={!connected || saving} aria-busy={saving}
                value={Object.hasOwn(priorities, id) ? priorities[id] : 0}
                onChange={e => choose(id, Number(e.currentTarget.value) as 0 | 1 | 2)}>
                <option value="0">Normal</option>
                <option value="1">High</option>
                <option value="2">Highest</option>
              </select>
            </Field>
          })}
        </div>}
    </Sheet>}
  </>
}
