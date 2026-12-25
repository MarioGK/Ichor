/** Voice for the fields that change a quest or add to it, the same in the chat, on the board and on the quest page. */
import { useEffect, useMemo, useRef } from "react"
import type { Quest } from "../../types.ts"
import { Dictation, notifySent, VoiceOffer } from "../dictation.tsx"
import { useVoice } from "../voice/take.ts"

type Write = "change" | "add"

export function useSpoken({ q, open, setOpen, changes, adds, draft, setDraft, tell, sent }: {
  q: Quest
  /** The field that shows, if one does. */
  open: Write | undefined
  setOpen: (m: Write | undefined) => void
  changes: boolean
  adds: boolean
  draft: string
  setDraft: (text: string) => void
  tell: (what: string, text?: string) => boolean
  sent?: (what: Write) => void
}) {
  const draftRef = useRef(draft)
  draftRef.current = draft
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const changeField = `quest ${q.id} change`
  const addField = `quest ${q.id} add`
  const changeVoice = useVoice(changeField)
  const addVoice = useVoice(addField)
  const target = useMemo(() => q.room ? { room: q.room } : { project: q.project }, [q.room, q.project])

  // Something said is still on its way: the field it belongs to opens again.
  useEffect(() => {
    if (open) return
    if (changes && changeVoice && changeVoice.state !== "failed") setOpen("change")
    else if (adds && addVoice && addVoice.state !== "failed") setOpen("add")
  }, [open, changes, adds, changeVoice, addVoice])

  const field = open === "change" ? changeField : addField
  const type = (text: string) => { draftRef.current = text; setDraft(text) }
  const submit = () => {
    const text = draftRef.current.trim()
    // Only a plan that waits for a Go can be changed; everywhere else the words are added to the quest.
    if (open && text && tell(open === "change" && q.state === "asking" ? "change" : "say", text)) {
      notifySent(field, text)
      sent?.(open)
      type("")
      setOpen(undefined)
    }
  }

  return {
    areaRef,
    type,
    submit,
    dictation: open ? <Dictation field={field} target={target} value={draft} onChange={type} textarea={areaRef} onSend={submit} hideOffer /> : null,
    offers: <><VoiceOffer field={changeField} /><VoiceOffer field={addField} /></>,
  }
}
