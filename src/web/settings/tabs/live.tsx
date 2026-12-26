import { change } from "../../live.ts"
import { Choice, Section, Text } from "../row.tsx"
import { items, type Tab, type ViewProps } from "../tab.ts"

const S = items({
  push: { name: "After the Angel approves", what: "Choose whether God waits for your approval before publishing.", help: "Ask first sends you a message and waits for your answer. Automatic delivery publishes the quest as soon as it passes.", words: "deploy release merge automatic approve ask quest passed" },
  site: { name: "Live version address", what: "Enter an HTTPS address that reports the running commit to verify delivery.", help: "God checks this address until the new version is running. If you leave it empty, delivery ends when the change reaches the repository.", words: "health url live site deploy check version" },
})
const View = ({ p }: ViewProps) => p ? <Section title="Delivery" note={p.branch}>
  <Choice s={S.push} value={p.push} usual="ask" options={[["ask", "Ask me first"], ["alone", "Go live automatically"]]} save={push => change("project", { id: p.id, push })} />
  <Text s={S.site} value={p.live ?? ""} type="url" placeholder="https://app.example.com/health" save={live => change("project", { id: p.id, live })}>
    <p className="st-note" role="status">{p.live ? "Done when the live version includes the change." : "Done when the change reaches the repository. No live check is set."}</p>
  </Text>
</Section> : null
export const goLive: Tab = { id: "live", place: "god", name: "Going live", what: "Set how God publishes and verifies each quest.", icon: "launch", who: "owner", items: S, now: ({ p }) => p?.push === "alone" ? "Automatic delivery" : "Asks you first", View }
