import { useLive } from "../../live.ts"
import { Own, Section } from "../row.tsx"
import { items, type Tab } from "../tab.ts"

const S = items({
  version: { name: "This version", what: "What runs right now.", help: "Ichor renews itself. An open page loads a new version by itself when you are not writing.", words: "release update new" },
  data: { name: "Your data", what: "Where everything is kept.", help: "When the store does not answer, changes are kept on the server and sent later.", words: "store terrascale database saved" },
})
function View() {
  const live = useLive(), s = live.store
  return <Section title="Ichor">
    <Own s={S.version}><p>{live.version.slice(0, 9) || "Not known"}</p></Own>
    <Own s={S.data}><p>{!s ? "Not known yet." : !s.ok ? "The store does not answer. Changes are kept and sent later." : s.kind === "file" ? "In a file on the server." : "At TerraScale."}</p></Own>
  </Section>
}
export const about: Tab = { id: "about", place: "ichor", name: "About", what: "What runs here, and where your data is.", icon: "info", who: "all", items: S, now: ({ live }) => live.store && !live.store.ok ? "The store does not answer" : undefined, View }
