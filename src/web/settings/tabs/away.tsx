import { order, useLive } from "../../live.ts"
import { short, Tile } from "../../ui.tsx"
import { Own, Section } from "../row.tsx"
import { items, type Seen, type Tab } from "../tab.ts"

const S = items({
  back: { name: "In the archive", what: "Read them, or bring them back to work.", help: "Nothing runs for them and nothing is deleted. When you bring one back, everything goes on where it stopped.", words: "archived restore hidden old workspace room" },
})
const away = ({ live }: Pick<Seen, "live">) => [...live.project.filter(p => p.archived).map(p => ({ at: p.archived!, id: p.id, name: p.name, kind: "workspace" as const })), ...live.room.filter(r => r.archived).map(r => ({ at: r.archived!, id: r.id, name: r.name, kind: "room" as const }))].sort((a, b) => b.at - a.at)
function View() {
  return <Section title="Archive"><Own s={S.back}><ul className="st-list">{away({ live: useLive() }).map(x => <li key={x.id}>
    <Tile kind={x.kind} id={x.id} size={32} /><span className="st-grow"><b>{x.name}</b><small>{x.kind === "room" ? "Room" : "God"}, since {short(x.at)}</small></span>
    <div className="orders"><a className="button" href={`#${x.kind === "room" ? "r" : "w"}/${x.id}`}>Read</a><button onClick={() => order(x.kind === "room" ? "room" : "project", { id: x.id, archived: false })}>Bring back</button></div>
  </li>)}</ul></Own></Section>
}
export const archived: Tab = { id: "archive", place: "ichor", name: "Archive", what: "Gods and rooms that rest.", icon: "archive", who: "owner", items: S, now: s => `${away(s).length} there`, shows: s => away(s).length > 0, View }
