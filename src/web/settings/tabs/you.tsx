import { Button } from "../../game/kit.tsx"
import { useLive } from "../../live.ts"
import { Person } from "../../ui.tsx"
import { saveDevice, useDevice, usualDevice, type Device } from "../../device.ts"
import { Choice, Own, Section } from "../row.tsx"
import { onDevice } from "../save.ts"
import { items, type Tab } from "../tab.ts"

const S = items({
  enter: { name: "Enter", what: "What this key does while you write.", help: "With Ctrl or Cmd it always sends. On a phone, a new line is handy for longer wishes: the arrow sends.", words: "return key send new line write shift" },
  start: { name: "Ichor opens with", what: "Where you land when you open Ichor or tap a God.", help: "The map shows all quests at a glance. The chat is quicker when you mostly write.", words: "start page home first map chat" },
  data: { name: "Download your data", what: "One file with everything that Ichor keeps for you.", help: "The owner gets all of it, a member their own words. Pictures and recordings are listed in it, but are not inside.", words: "export backup json save copy" },
  account: { name: "Signed in as", what: "Who you are in Ichor.", help: "Your name and address come from TerraScale, where you sign in. Others in your Gods see your name.", words: "account email user profile" },
  out: { name: "Sign out", what: "Ends your visit on all your devices.", help: "You need to sign in again afterwards. Quests go on without you.", words: "logout leave" },
})
const keep = (change: Partial<Device>) => { let there = false; return onDevice(() => { there = saveDevice(change) }, () => there) }
function View() {
  const d = useDevice(), { me } = useLive(), role = me?.role === "guest" ? "Guest" : me?.role === "member" ? "Member" : "Owner"
  return <>
  <Section title="How you work" note="Only this device">
    <Choice s={S.enter} value={d.enter} usual={usualDevice.enter} options={[["send", "Sends"], ["line", "New line"]]} save={enter => keep({ enter })} />
    <Choice s={S.start} value={d.start} usual={usualDevice.start} options={[["map", "The map"], ["chat", "The chat"]]} save={start => keep({ start })} />
  </Section>
  <Section title="Your account">
    <Own s={S.account}>{me && <ul className="st-list"><li><Person id={me.id} /><span className="st-grow"><b>{me.name || "The owner"}</b><small>{me.email ? `${me.email} · ` : ""}{role}</small></span></li></ul>}</Own>
    <Own s={S.out}><form method="post" action="/auth/logout"><Button type="submit">Sign out</Button></form></Own>
    <Own s={S.data}><p><a className="button" href="/about/data" download>Download</a></p></Own>
  </Section></>
}
export const you: Tab = { id: "you", place: "ichor", name: "You", what: "Your account, and how Ichor works for you.", icon: "person", scope: "Only you", who: "all", items: S, now: ({ live }) => live.me?.name || live.me?.email, View }
