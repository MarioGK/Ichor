import { change } from "../../live.ts"
import { Section, Text } from "../row.tsx"
import { items, type Tab, type ViewProps } from "../tab.ts"
import { LogoSection } from "../logo.tsx"
import { ReposSection } from "../repos.tsx"

const S = items({
  name: { name: "Name", what: "What this God is called everywhere.", help: "It shows in the menu, in messages and in notifications. The repository keeps its own name.", words: "title rename" },
  logo: { name: "Picture", what: "How you find this God at a glance.", help: "Ichor looks for a logo in the repository. A choice of yours stays until you change it.", words: "logo icon image sigil avatar upload" },
  url: { name: "Repository", what: "The Git address where the work of this God goes.", help: "Change it only when the repository has moved. Quests that run now go on with the new address.", words: "git github address url", who: "owner" },
  branch: { name: "Main branch", what: "Finished quests are added here, and new ones begin from it.", help: "Nearly every repository calls it main.", words: "git master trunk", who: "owner" },
  repos: { name: "Additional repositories", what: "Other Git repositories this God and its quests can read and change.", help: "Quests can branch, build, diff and land changes across every repository listed here.", words: "multi repo repositories extra companion", who: "owner" },
})
const View = ({ p }: ViewProps) => p ? <>
  <Section><Text s={S.name} value={p.name} max={60} need="A name" save={name => change("project", { id: p.id, name })} /><LogoSection p={p} s={S.logo} /></Section>
  <Section title="God’s files" who="owner">
    <a className="button" href={`#folder/local/${p.id}`}>Open local files</a>
  </Section>
  <Section title="Where the work goes" who="owner">
    <Text s={S.url} value={p.url} type="url" need="An address" save={url => change("project", { id: p.id, url })} ask={v => `All work of ${p.name} then goes to ${v}.`} />
    <Text s={S.branch} value={p.branch} usual="main" type="url" need="A branch" max={200} save={branch => change("project", { id: p.id, branch })} ask={v => `Finished quests then go to ${v}, no longer to ${p.branch}.`} />
    <ReposSection p={p} s={S.repos} />
  </Section>
</> : null
export const general: Tab = { id: "general", place: "god", name: "Name and repository", what: "What this God is called, how it looks, and where its work goes.", icon: "workspace", who: "member", items: S, now: ({ p }) => { const main = p?.url?.replace(/^.*[:/]([^/]+\/[^/]+?)(\.git)?\/?$/, "$1"); const extra = p?.repos?.length ?? 0; return main ? (extra ? `${main} (+${extra})` : main) : undefined }, View }
