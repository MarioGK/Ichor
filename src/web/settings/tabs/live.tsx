import { change } from "../../live.ts"
import { Choice, Section, Text } from "../row.tsx"
import { items, type Tab, type ViewProps } from "../tab.ts"

const S = items({
  push: { name: "When a quest has passed", what: "Whether it goes live by itself, or waits for your yes.", help: "The Angel has tried it before in both cases. Ask first when somebody else depends on this project.", words: "deploy release merge automatic approve ask" },
  site: { name: "Address that tells the version", what: "Ichor looks there whether the new version really runs.", help: "For a project that puts itself live: an https address that answers with the running commit. A quest is only done when it is there. Empty means that done is done when it is in the repository.", words: "health url live site deploy check version" },
})
const View = ({ p }: ViewProps) => p ? <Section title="After the Angel">
  <Choice s={S.push} value={p.push} usual="ask" options={[["ask", "Ask me first", "It waits, and you get a message."], ["alone", "Go live by itself", "You hear when it is there."]]} save={push => change("project", { id: p.id, push })} />
  <Text s={S.site} value={p.live ?? ""} type="url" placeholder="https://app.example.com/health" save={live => change("project", { id: p.id, live })} />
</Section> : null
export const goLive: Tab = { id: "live", place: "god", name: "Going live", what: "What happens when a quest is finished.", icon: "launch", who: "owner", items: S, now: ({ p }) => p?.push === "alone" ? "By itself" : "Asks you first", View }
