import { useState, useSyncExternalStore } from "react"
import { prefs, subscribePrefs } from "../effects/prefs.ts"
import { Icon } from "../icons.tsx"
import { etaSeenRef } from "../eta-seen.ts"
import { shortEtaSeen, type AtlasModel, type AtlasQuestPlace } from "./model.ts"
import { Traveler } from "./party-journey.tsx"
import css from "./quest-progress.css" with { type: "text" }

/** Keep the focus on the same quest as workers report in. A tap opens its map panel. */
export function QuestProgress({ model, select, owner = true }: { model: AtlasModel; select: (id: string) => void; owner?: boolean }) {
  const [selected, setSelected] = useState("")
  const { strength } = useSyncExternalStore(subscribePrefs, prefs, prefs)
  const items = model.list.map(item => model.byId[item.id]).filter((item): item is AtlasQuestPlace =>
    item?.kind === "quest" && !item.needs && (item.state === "building" || item.state === "judging" || item.state === "waiting" || item.state === "planned"))
  const index = Math.max(0, items.findIndex(item => item.id === selected))
  const current = items[index]
  if (!current) return null
  const { glance, n, title, id, sub } = current
  const seen = owner ? shortEtaSeen(current.eta, id) : undefined
  const shown = seen && sub.endsWith(seen.text) ? seen : undefined
  const percent = Math.round(glance.progress * 100)
  const party = current.state === "waiting" ? 0 : glance.now.filter(w => w.kind !== "ichor").length
  const leader = glance.now.find(member => member.sigil)
  return <section className="atlas-focus" aria-label="Quest progress" data-strength={strength} data-tone={glance.tone}>
    <style>{css}</style>
    <button type="button" className="atlas-focus-open" data-place={id} onClick={() => select(id)}>
      {party ? <Traveler role={current.state === "judging" ? "angel" : leader ? "leader" : "builder"} avatar={leader?.sigil} />
        : <Icon name="quests" size={18} />}
      <span className="atlas-focus-title"><b>#{n} {title}</b><small>{shown
        ? <>{sub.slice(0, sub.length - shown.text.length)}<span ref={etaSeenRef(shown.quest, shown.form, shown.text)}>{shown.text}</span></>
        : sub}</small></span>
      <span className="atlas-focus-party" data-motion-caption="progress" data-quest={id}>
        <Icon name="heroes" size={16} />
        {party > 0 ? `${party} working` : "Waiting"}
      </span>
      <strong>{percent}%</strong>
      <span className="atlas-focus-track" aria-hidden="true"><i key={id} style={{transform: 'scaleX(' + glance.progress + ')'}} /></span>
    </button>
    {items.length > 1 && <button type="button" className="atlas-focus-next" aria-label={`Next quest, showing ${index + 1} of ${items.length}`}
      onClick={() => setSelected(items[(index + 1) % items.length]!.id)}>
      {index + 1}/{items.length}<Icon name="next" size={14} />
    </button>}
  </section>
}
