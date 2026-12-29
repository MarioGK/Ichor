import { Button } from "../../game/kit.tsx"
import { useLiveSlice } from "../../live.ts"
import { Person } from "../../ui.tsx"
import { saveDevice, useDevice, usualDevice, type Device } from "../../device.ts"
import { Choice, Own, Section } from "../row.tsx"
import { change, onDevice } from "../save.ts"
import { items, type Tab } from "../tab.ts"

type GodCaptionStyle = "fold" | "flag"
const captionStyles = [
  ["fold", "Fold into header", "Compact card below the header that folds in after 4 seconds."],
  ["flag", "Side flag", "Compact tab from the upper right with state icon, quest number and ×."],
] as const satisfies readonly (readonly [GodCaptionStyle, string, string])[]

const S = items({
  enter: { name: "Enter", what: "What this key does while you write.", help: "With Ctrl or Cmd it always sends. On a phone, a new line is handy for longer wishes: the arrow sends.", words: "return key send new line write shift" },
  godCaptionStyle: { name: "God chat quest updates", what: "How quest updates appear in workspace God chat on all your devices.", help: "Applies to your signed-in account across sessions and devices. Strength of effects None keeps them hidden without changing this choice.", words: "caption fold header side flag notification toast quest update workspace" },
  data: { name: "Download your data", what: "One file with everything that Ichor keeps for you.", help: "The owner gets all of it, a member their own words. Pictures and recordings are listed in it, but are not inside.", words: "export backup json save copy" },
  account: { name: "Signed in as", what: "Who you are in Ichor.", help: "Your name and address come from TerraScale, where you sign in. Others in your Gods see your name.", words: "account email user profile" },
  out: { name: "Sign out", what: "Ends your visit on all your devices.", help: "You need to sign in again afterwards. Quests go on without you.", words: "logout leave" },
})
const keep = (change: Partial<Device>) => { let there = false; return onDevice(() => { there = saveDevice(change) }, () => there) }
function View() {
  const d = useDevice()
  const { me, projects } = useLiveSlice(s => ({ me: s.me, projects: s.project }))
  const owned = me?.role === "member" ? projects.filter(p => p.projectOwner && !p.archived).map(p => p.name) : []
  const role = me?.role === "owner" ? "Global owner" : me?.role === "guest" ? "Guest"
    : owned.length ? `Project Owner · ${owned.join(", ")}` : "Member"
  const captionStyle: GodCaptionStyle = (me as { godCaptionStyle?: GodCaptionStyle } | undefined)?.godCaptionStyle === "flag" ? "flag" : "fold"
  return <>
  <Section title="How you work" note="Only this device">
    <Choice s={S.enter} value={d.enter} usual={usualDevice.enter} options={[["send", "Sends"], ["line", "New line"]]} save={enter => keep({ enter })} />
  </Section>
  <Section title="Your account" note="All your devices">
    <Choice s={S.godCaptionStyle} value={captionStyle} usual="fold" options={captionStyles} save={style => change("god.captionStyle", { style })} />
    <Own s={S.account}>{me && <ul className="st-list"><li>
      <Person id={me.id} />
      <span className="st-grow">
        <b>{me.name || (me.role === "owner" ? "The owner" : "You")}</b>
        {me.email && <small>{me.email}</small>}
        <small>{role}</small>
      </span>
    </li></ul>}</Own>
    <Own s={S.out}><form method="post" action="/auth/logout"><Button type="submit">Sign out</Button></form></Own>
    <Own s={S.data}><p><a className="button" href="/about/data" download>Download</a></p></Own>
  </Section></>
}
export const you: Tab = { id: "you", place: "ichor", name: "You", what: "Your account, and how Ichor works for you.", icon: "person", scope: "Only you", who: "all", items: S, now: ({ live }) => live.me?.name || live.me?.email, View }
