import { useState } from "react"
import { later } from "../../game/later.tsx"
import { change, useLiveSlice, type State } from "../../live.ts"
import { folderWorkspace } from "../origin.ts"
import { Section, Text } from "../row.tsx"
import { items, type Tab, type TabMark } from "../tab.ts"

const S = items({
  home: { name: "Shared repository", what: "Optional Git address for shared instructions, skills and plans.", help: "Clear the address to disconnect the shared library. Each God keeps its local files and history.", words: "git home skills plans instructions address local files shared library" },
})

const waitingLabel = (n: number) => `${n} ${n === 1 ? "change" : "changes"} waiting`
const Files = later(async () => (await import("../../god-files.tsx")).GodFiles, "div")

function folderSummary(live: Pick<State, "settings" | "home">): string {
  const hasHome = Boolean(live.settings.find(x => x.id === "main")?.home)
  const pending = live.home?.pending ?? 0
  const offline = live.home?.state === "offline"
  if (!hasHome) return pending > 0 ? `Local Git · ${pending} waiting` : "Local Git"
  if (offline) return pending > 0 ? `Local · Shared offline · ${pending} waiting` : "Local · Shared offline"
  return pending > 0 ? `Local · shared · ${pending} waiting` : "Local + shared"
}

function folderMark(live: Pick<State, "home">): TabMark | undefined {
  if (live.home?.state === "offline") return { text: "Offline", tone: "bad", label: "Shared repository offline" }
  const pending = live.home?.pending ?? 0
  if (pending > 0) return { text: String(pending), tone: "you", label: waitingLabel(pending) }
  return undefined
}

function View() {
  const { home, status, all, connected, account } = useLiveSlice(s => ({
    home: s.settings.find(x => x.id === "main")?.home ?? "", status: s.home,
    all: s.project, connected: s.state === "open", account: s.me?.id,
  }))
  const [choice, setChoice] = useState<{ account?: string; id: string }>()
  const selected = choice && account === choice.account ? choice.id : folderWorkspace()
  const projects = all.filter(p => !p.archived).sort((a, b) => a.name.localeCompare(b.name))
  const project = selected === undefined ? projects[0] : projects.find(p => p.id === selected)
  const pending = status?.pending ?? 0
  const away = status?.state === "offline"
  const waitingText = pending > 0 ? waitingLabel(pending) : ""
  return <>
    {project ? <Files project={project} projects={projects} connected={connected}
      onProject={id => setChoice({ id, account })} fullHref={`#folder/local/${encodeURIComponent(project.id)}`} />
      : <Section title="Local files" wide><p>{projects.length ? "That God is unavailable." : "Add a workspace to open its files."}</p></Section>}
    <Section title="Shared library" wide>
      <Text s={S.home} value={home} type="url" placeholder="git@github.com:you/ichor-home.git" save={url => change("home", { url })} ask={v => home && !v ? "Disconnect the shared library for all Gods?" : undefined}>
        {(away || pending > 0) && (
          <p className="st-note" role="status">
            {away
              ? pending > 0
                ? `Shared repository offline. ${waitingText}.`
                : "Shared repository offline."
              : `${waitingText}.`}
          </p>
        )}
      </Text>
      {home && <p><a className="button" href="#folder">Open shared library</a></p>}
    </Section>
  </>
}
export const folder: Tab = { id: "folder", place: "ichor", name: "God’s folder", what: "Browse, edit and review each God’s files.", icon: "store", who: "owner", items: S, now: ({ live }) => folderSummary(live), mark: ({ live }) => folderMark(live), View }
