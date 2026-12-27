import { Button } from "../../game/kit.tsx"
import { useState } from "react"
import { change, order, useLiveStore, useShallow } from "../../live.ts"
import { freshNote } from "../../../fresh-notes.ts"
import { FreshDialog } from "../../fresh.tsx"
import { Known } from "../known.tsx"
import { short } from "../../ui.tsx"
import { Own, Section, useRole } from "../row.tsx"
import { items, type Tab, type ViewProps } from "../tab.ts"

const S = items({
  add: { name: "Tell it something to remember", what: "It keeps this for all quests from now on.", help: "One fact in one sentence works best. The agents of its quests read it too.", words: "note fact remember add", who: "owner" },
  known: { name: "What it remembers", what: "The newest first.", help: "The God adds to it by itself. Forget what is wrong or no longer true.", words: "memory notes facts forget delete" },
  fresh: { name: "Start fresh", what: "A new conversation, when the God is stuck in an old thought.", help: "Older messages stay and can be shown. Quests, routines and settings go on.", words: "reset new conversation clear restart", who: "owner" },
})
function View({ p }: ViewProps) {
  const openNotes = useLiveStore(useShallow(s => p ? s.message.filter(m => m.project === p.id && freshNote(m)) : []))
  const owner = useRole() === "owner", [note, write] = useState(""), [why, say] = useState(""), [all, setAll] = useState(false), [open, setOpen] = useState(false)
  if (!p) return null
  const known = [...(p.memory ?? [])].sort((a, b) => b.at - a.at), list = all ? known : known.slice(0, 8)
  const shown = list.map(m => ({ id: m.id, text: m.text, note: [m.from, m.at ? short(m.at) : ""].filter(Boolean).join(", ") }))
  return <>
    <Section who="owner">
      <Own s={S.add}><form className="stack" onSubmit={e => { e.preventDefault(); const text = note.trim(); if (text) void change("memory.add", { project: p.id, text }).then(a => { say(a.ok ? "" : a.why); if (a.ok) write("") }) }}>
        <textarea rows={2} value={note} maxLength={300} placeholder="We release only on weekdays." aria-label={S.add.name} onChange={e => write(e.target.value)} />
        {why && <p className="st-note" data-bad="" role="alert">Not saved. {why}</p>}
        <div><Button kind="main" type="submit" className="go" disabled={!note.trim()}>Remember this</Button></div></form></Own>
    </Section>
    <Section>
      <Own s={S.known}>
        {owner ? <Known empty="Nothing yet." items={shown} forget={id => order("memory.forget", { project: p.id, memory: id })} /> : <ul className="known">{shown.map(m => <li key={m.id}><div>{m.text}<small>{m.note}</small></div></li>)}</ul>}
        {known.length > 8 && <Button feelKind={false} onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${known.length}`}</Button>}
      </Own>
    </Section>
    {!p.archived && <Section who="owner"><Own s={S.fresh}><div className="fresh-section"><Button feelKind={false} onClick={() => setOpen(true)}>Start fresh</Button></div>
      <FreshDialog open={open} onClose={() => setOpen(false)} project={p} openNotes={openNotes} factCount={known.length} currentFreshId={p.fresh?.at(-1)?.id ?? ""} /></Own></Section>}
  </>
}
export const memory: Tab = { id: "memory", place: "god", name: "Memory", what: "What this God knows about you and the project.", icon: "note", who: "member", items: S, now: ({ p }) => `${p?.memory?.length ?? 0} notes`, View }
