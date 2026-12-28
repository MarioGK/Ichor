import { change, useLiveSlice, type State } from "../../live.ts"
import { settingsWorkspace } from "./../origin.ts"
import { Section, Text } from "../row.tsx"
import { items, type Tab, type TabMark } from "../tab.ts"

const S = items({
  home: { name: "Shared repository", what: "Optional Git address for shared instructions, skills and plans.", help: "Clear the address to disconnect the shared library. Each God keeps its local files and history.", words: "git home skills plans instructions address local files shared library" },
})

const waitingLabel = (n: number) => `${n} ${n === 1 ? "change" : "changes"} waiting`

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
  const { home, status } = useLiveSlice(s => ({ home: s.settings.find(x => x.id === "main")?.home ?? "", status: s.home }))
  const workspace = settingsWorkspace()
  const localHref = workspace ? `#folder/local/${encodeURIComponent(workspace)}` : "#folder/local"
  const pending = status?.pending ?? 0
  const away = status?.state === "offline"
  const waitingText = pending > 0 ? waitingLabel(pending) : ""
  return <>
    <Section title="Local files">
      <p>Each God has a private Git repository on the Ichor server. Every save creates a version you can read later.</p>
      <a className="button" href={localHref}>Open files</a>
    </Section>
    <Section title="Shared library">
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
