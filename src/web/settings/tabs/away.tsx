import { conditions } from "../../../setting-metadata.ts"
import { Button } from "../../game/kit.tsx"
import { order, useProjects } from "../../live.ts"
import { short, Tile } from "../../ui.tsx"
import { Own, Section } from "../row.tsx"
import { items, type Seen, type Tab } from "../tab.ts"

const S = items({
  back: { name: "In the archive", what: "Read them, or bring them back to work.", help: "Nothing runs for them and nothing is deleted. When you bring one back, everything goes on where it stopped.", words: "archived restore hidden old workspace" },
})
const away = ({ live }: { live: Pick<Seen["live"], "project"> }) => live.project.filter(p => p.archived).sort((a, b) => b.archived! - a.archived!)
function View() {
  return <Section><Own s={S.back}><ul className="st-list">{away({ live: { project: useProjects() } }).map(x => <li key={x.id}>
    <Tile kind="workspace" id={x.id} size={32} /><span className="st-grow"><b>{x.name}</b><small>Since {short(x.archived!)}</small></span>
    <div className="orders"><a className="button" href={`#w/${x.id}`}>Read</a><Button feelKind={false} onClick={() => order("project", { id: x.id, archived: false })}>Bring back</Button></div>
  </li>)}</ul></Own></Section>
}
export const archived: Tab = { id: "archive", place: "ichor", name: "Archive", what: "Gods that rest.", icon: "archive", who: "owner", items: S, now: s => `${away(s).length} there`, shows: conditions.archived, View }
