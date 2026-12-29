import { useProjects } from "../../live.ts"
import { ArchiveList, TrashList, useTrash } from "../project-delete.tsx"
import { Own, Section } from "../row.tsx"
import { items, type Seen, type Tab } from "../tab.ts"

const S = items({
  back: { name: "In the archive", what: "Read them, bring them back to work, or delete them.", help: "Nothing runs for them and nothing is deleted until you delete it yourself. When you bring one back, everything goes on where it stopped.", words: "archived restore hidden old workspace delete remove project" },
  deleted: { name: "Deleted projects", what: "Hidden everywhere, with all data kept.", help: "Put one back and it is in the archive again, with its quests and messages. Nothing starts to work by that. Repositories, keys and servers are never touched.", words: "trash bin undelete recover restore deleted project" },
})
const away = ({ live }: { live: Pick<Seen["live"], "project"> }) => live.project.filter(p => p.archived).sort((a, b) => b.archived! - a.archived!)
function View() {
  const trash = useTrash()
  return <Section>
    <Own s={S.back}><ArchiveList projects={away({ live: { project: useProjects() } })} trash={trash} /></Own>
    <Own s={S.deleted}><TrashList trash={trash} /></Own>
  </Section>
}
// Always there for the owner: with the last archived project deleted, this is the way to put it back.
export const archived: Tab = { id: "archive", place: "ichor", name: "Archive", what: "Gods that rest, and deleted projects.", icon: "archive", who: "owner", items: S, now: s => `${away(s).length} there`, View }
