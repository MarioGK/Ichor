/** Renders rich chat forms inside a message bubble: live quest cards, quest pictures, workspace logo, tables and charts. */
import { Fragment } from "react"
import type { BracketBlock } from "../blocks.ts"
import { badge } from "../status.ts"
import type { Project, Quest } from "../types.ts"
import { markQuest } from "./mark-quest.ts"
import { Markdown } from "./markdown.tsx"
import { Shots } from "./promises.tsx"
import { QuestLine } from "./game/chat.tsx"
import { questPath } from "./ui.tsx"
import { StateIcon, Tile } from "./ui.tsx"

export type MessageBlocksProps = {
  text: string
  names?: string[]
  /** True for God messages; false for people so bracket forms stay plain text. */
  allowBrackets?: boolean
  output?: boolean
  canMark?: boolean
  projectId?: string
  projects?: Project[]
  quests?: Quest[]
  guest?: boolean
  /** Quest IDs that already have a full QuestCard elsewhere in the stream. */
  compactQuests?: readonly string[]
}

function QuestRef({ q, guest }: { q: Quest; guest?: boolean }) {
  const inner = <>
    <StateIcon state={q.state} size={14} />
    <span className="md-quest-ref-n">{q.n !== undefined ? `Quest ${q.n}` : "Quest"}</span>
    <span className="md-quest-ref-title">{q.title}</span>
    <span className="md-quest-ref-state">{badge(q, { guest })}</span>
  </>
  if (guest) return <div className="md-quest-ref" data-state={q.state}>{inner}</div>
  return <a className="md-quest-ref" data-state={q.state} href={`#${questPath(q)}`}>{inner}</a>
}

export function MessageBlocks({
  text,
  names = [],
  allowBrackets = false,
  output,
  canMark = false,
  projectId,
  projects = [],
  quests = [],
  guest = false,
  compactQuests,
}: MessageBlocksProps) {
  if (!allowBrackets) return <Markdown text={text} names={names} />

  const seen = new Set<string>(compactQuests ?? [])
  const findQuest = (n: number) => projectId
    ? quests.find(q => q.project === projectId && q.n === n)
    : undefined

  const renderBracket = (b: BracketBlock, key: string) => {
    if (b.kind === "quest") {
      const q = findQuest(b.n)
      if (!q) return <p key={key}>{b.raw}</p>
      if (seen.has(q.id)) return <QuestRef key={key} q={q} guest={guest} />
      seen.add(q.id)
      return <div key={key} className="md-quest-card"><QuestLine q={q} guest={guest} /></div>
    }
    if (b.kind === "pictures") {
      const q = findQuest(b.n)
      if (!q || !q.shots?.length) return <p key={key}>{b.raw}</p>
      return <div key={key} className="md-pictures">
        <Shots shots={q.shots} heading={false} onMark={canMark ? markQuest(q) : undefined} />
      </div>
    }
    if (b.kind === "logo") {
      const project = projectId ? projects.find(p => p.id === projectId) : undefined
      if (!project) return <p key={key}>{b.raw}</p>
      return <div key={key} className="md-logo" role="img" aria-label={`${project.name} logo`}>
        <Tile kind="workspace" id={project.id} />
      </div>
    }
    return <Fragment key={key} />
  }

  return <Markdown text={text} names={names} renderBracket={renderBracket} output={output} />
}
