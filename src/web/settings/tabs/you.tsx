import { useLive } from "../../live.ts"
import { Person } from "../../ui.tsx"
import { Own, Section } from "../row.tsx"
import { items, type Tab } from "../tab.ts"

const S = items({
  account: { name: "Signed in as", what: "Who you are in Ichor.", help: "Your name and address come from TerraScale, where you sign in. Others in your Gods see your name.", words: "account email user profile" },
  out: { name: "Sign out", what: "Ends your visit on all your devices.", help: "You need to sign in again afterwards. Quests go on without you.", words: "logout leave" },
})
function View() {
  const { me } = useLive(), role = me?.role === "guest" ? "Guest" : me?.role === "member" ? "Member" : "Owner"
  return <Section title="Your account">
    <Own s={S.account}>{me && <ul className="st-list"><li><Person id={me.id} /><span className="st-grow"><b>{me.name || "The owner"}</b><small>{me.email ? `${me.email} · ` : ""}{role}</small></span></li></ul>}</Own>
    <Own s={S.out}><form method="post" action="/auth/logout"><button>Sign out</button></form></Own>
  </Section>
}
export const you: Tab = { id: "you", place: "ichor", name: "You", what: "Your account, and how Ichor works for you.", icon: "person", who: "all", items: S, now: ({ live }) => live.me?.name || live.me?.email, View }
