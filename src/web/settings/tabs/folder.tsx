import { change, useLiveSlice } from "../../live.ts"
import { Section, Text } from "../row.tsx"
import { items, type Tab } from "../tab.ts"

const S = items({
  home: { name: "Shared repository", what: "Optional Git address for shared instructions, skills and plans.", help: "Clear the address to disconnect the shared library. Each God keeps its local files and history.", words: "git home skills plans instructions address" },
})
function View() {
  const { home, status } = useLiveSlice(s => ({ home: s.settings.find(x => x.id === "main")?.home ?? "", status: s.home })), away = status?.state === "offline"
  return <>
    <Section title="Local files">
      <p>Each God has a private Git repository on the Ichor server. Every save creates a version you can read later.</p>
      <a className="button" href="#folder/local">Open files</a>
    </Section>
    <Section title="Shared library">
      <Text s={S.home} value={home} type="url" placeholder="git@github.com:you/ichor-home.git" save={url => change("home", { url })} ask={v => home && !v ? "Disconnect the shared library for all Gods?" : undefined}>
        {away && <p className="st-note">Shared repository offline. {status!.pending ? `${status!.pending} changes waiting.` : ""}</p>}
      </Text>
      {home && <p><a className="button" href="#folder">Open shared library</a></p>}
    </Section>
  </>
}
export const folder: Tab = { id: "folder", place: "ichor", name: "God’s folder", what: "Browse, edit and review each God’s files.", icon: "store", who: "owner", items: S, now: ({ live }) => live.settings.find(s => s.id === "main")?.home ? live.home?.state === "offline" ? "Local · Shared offline" : "Local + shared" : "Local Git", View }
