/** The Blood Atlas: new start page of a God (head, needs strip, map, unseen God reply, shared Composer). */
import { useCallback, useMemo } from "react"
import type { Project } from "../../types.ts"
import { Composer, Outbox } from "../composer.tsx"
import { order, useLive } from "../live.ts"
import { go, Icon, Tile } from "../ui.tsx"
import css from "./atlas.css" with { type: "text" }
import { AtlasMap } from "./map.tsx"
import { NeedsStrip } from "./needs.tsx"
import { chatSeenAt, latestUnseenReply, oneLineReply } from "./seen.ts"

const EMPTY_NAMES: string[] = []

export default function Atlas({ project }: { project: Project }) {
  const live = useLive()
  const target = useCallback((_text: string) => ({ project: project.id }), [project.id])
  const openQuest = useCallback((questId: string) => go(`w/${project.id}/quest/${questId}`), [project.id])

  const unseen = useMemo(
    () => latestUnseenReply(project.id, live.message, chatSeenAt(project.id)),
    [project.id, live.message],
  )

  return <main className="atlas">
    <style>{css}</style>
    <header className="bar-top">
      <button type="button" className="icon-button back" aria-label="All Gods" onClick={() => go("menu")}>
        <Icon name="back" />
      </button>
      <Tile kind="workspace" id={project.id} />
      <div className="who">
        <h1>{project.name}</h1>
        <small>{project.url?.replace(/^(https:\/\/|ssh:\/\/|git@)/, "").replace(/\.git$/, "")}</small>
      </div>
      <nav className="atlas-nav" aria-label="Workspace views">
        <a className="button quiet" href={`#w/${project.id}/chat`}><Icon name="chat" size={16} />God</a>
        <a className="button quiet" href={`#w/${project.id}/board`}><Icon name="quests" size={16} />List</a>
      </nav>
      <button
        type="button"
        className="icon-button"
        aria-label="Settings of the workspace"
        title="Workspace settings"
        onClick={() => go(`w/${project.id}/setup`)}
      >
        <Icon name="tune" />
      </button>
    </header>

    <NeedsStrip project={project} onOpen={openQuest} />

    <AtlasMap project={project} />

    {unseen && <a className="atlas-reply" href={`#w/${project.id}/chat/${unseen.id}`}>
      <Icon name="chat" size={15} />
      <span className="atlas-reply-who">God</span>
      <span className="atlas-reply-text">{oneLineReply(unseen)}</span>
    </a>}

    {project.archived ? <>
      <Outbox chat={project.id} open={live.state === "open"} />
      <div className="archived-bar" role="status">
        <p>This workspace is archived. Nothing runs.</p>
        <button type="button" className="go" onClick={() => order("project", { id: project.id, archived: false })}>Bring it back</button>
      </div>
    </> : <Composer
      chat={project.id}
      target={target}
      names={EMPTY_NAMES}
      speech={live.speech}
      open={live.state === "open"}
      placeholder={`Write to ${project.name}`}
    />}
  </main>
}
