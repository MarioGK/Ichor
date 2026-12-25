import { order } from "../../live.ts"
import { Button } from "../../game/kit.tsx"
import { Own, Section } from "../row.tsx"
import { items, type Tab, type ViewProps } from "../tab.ts"

const S = items({
  archive: { name: "Archive this God", what: "Nothing runs for it any more, and it leaves the menu.", help: "Agents end the turn they are in. Nothing is deleted, and you can bring it back at any time in the settings of Ichor.", words: "remove delete hide end stop close" },
})
const View = ({ p }: ViewProps) => p ? <Section title={p.archived ? "In the archive" : "Archive"}><Own s={S.archive}>
  {p.archived ? <Button kind="main" onClick={() => order("project", { id: p.id, archived: false })}>Bring it back</Button> : <Button kind="danger" confirmLabel={`Yes, archive ${p.name}`} onClick={() => order("project", { id: p.id, archived: true })}>Archive</Button>}
</Own></Section> : null
export const end: Tab = { id: "archive", place: "god", name: "Archive", what: "Puts this God to rest.", icon: "archive", who: "owner", items: S, now: ({ p }) => p?.archived ? "Rests now" : undefined, View }
