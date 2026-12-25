import { change, useLive } from "../../live.ts"
import { Section, Text } from "../row.tsx"
import { items, type Tab } from "../tab.ts"

const S = items({
  home: { name: "Repository of the folder", what: "Where the Gods keep their instructions, skills and the plans of delivered quests.", help: "A Git repository of your own that Ichor may write to. Empty turns the folder off, and nothing in the repository is deleted.", words: "git home skills plans instructions address" },
})
function View() {
  const live = useLive(), home = live.settings.find(s => s.id === "main")?.home ?? "", away = live.home?.state === "offline"
  return <Section title="God’s folder" scope="For all Gods">
    <Text s={S.home} value={home} type="url" placeholder="git@github.com:you/ichor-home.git" save={url => change("home", { url })} ask={v => home && !v ? "This turns the folder off for all Gods." : undefined}>
      {away && <p className="st-note">GitHub does not answer. It goes there as soon as it does{live.home!.pending ? `: ${live.home!.pending} waiting` : ""}.</p>}
    </Text>
    {home && <p><a className="button" href="#folder">Open the folder</a></p>}
  </Section>
}
export const folder: Tab = { id: "folder", place: "ichor", name: "God’s folder", what: "One folder in Git that all Gods read and write.", icon: "store", who: "owner", items: S, now: ({ live }) => live.settings.find(s => s.id === "main")?.home ? live.home?.state === "offline" ? "GitHub does not answer" : "On" : "Off", View }
