import { change, useLive } from "../../live.ts"
import { Choice, Section, Several } from "../row.tsx"
import { items, type Tab, type ViewProps } from "../tab.ts"

const S = items({
  rule: { name: "Where it may work", what: "On all servers, or only on some.", help: "Fewer servers mean that quests wait longer. Choose some when only they have what this project needs.", words: "machine server only not any" },
  servers: { name: "These servers", what: "The ones that the choice above means.", help: "Without any, no server is left for “Only on these”, and work waits.", words: "machine list" },
})
function View({ p }: ViewProps) {
  const own = useLive().server.filter(s => !s.rented).sort((a, b) => a.id.localeCompare(b.id))
  return p ? <Section title="Servers">
    <Choice s={S.rule} value={p.rule} usual="any" options={[["any", "On any"], ["only", "Only on these"], ["but", "Not on these"]]} save={rule => change("project", { id: p.id, rule })} />
    {p.rule !== "any" && <Several s={S.servers} value={p.servers} options={own.map(s => ({ id: s.id, label: s.id }))} empty="There is no server of your own." save={servers => change("project", { id: p.id, servers })} />}
  </Section> : null
}
export const where: Tab = { id: "servers", place: "god", name: "Servers", what: "On which machines the agents of this God work.", icon: "server", who: "member", items: S, now: ({ p }) => !p || p.rule === "any" ? "On any" : `${p.rule === "only" ? "Only" : "Not"} ${p.servers.join(", ") || "none"}`, View }
