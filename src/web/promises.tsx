/** Engine promises on the page: short model names, overlap waits, proof pictures and cleanup left-overs. */
import { Fragment, useEffect, useRef, useState } from "react"
import { canBeFirst } from "../status.ts"
import type { LeftOver as LeftOverItem, Quest, Shot, Task } from "../types.ts"
import { order, useRole } from "./live.ts"
import { agentHref, type PlaceScope } from "./places.ts"
import { Icon } from "./ui.tsx"

/** Short readable form of provider/model:effort, e.g. "claude-opus-5-6, high". */
export function shortModel(raw?: string): string {
  const s = (raw ?? "").trim()
  if (!s) return ""
  const last = s.slice(s.lastIndexOf("/") + 1)
  const i = last.lastIndexOf(":")
  return i > 0 ? `${last.slice(0, i)}, ${last.slice(i + 1)}` : last
}

export const isBehind = (q: Quest) => (q.state === "planning" || q.state === "working") && !q.anyway && !!q.behind?.length

/** Whether the small card in chat needs the Orders row (MainButton handles model choices). */
export const canOrderSmall = (q: Quest, tasks?: readonly Task[]) =>
  q.state === "asking" || q.state === "push?" || q.state === "stuck" || canBeFirst(q, tasks)

export function ThisOneFirst({
  q,
  tasks,
  tell,
}: {
  q: Quest
  tasks?: readonly Task[]
  tell?: (what: string, text?: string) => boolean
}) {
  if (!canBeFirst(q, tasks)) return null
  return (
    <button
      type="button"
      className="first-act"
      onClick={() => (tell ? tell("first") : order("quest", { id: q.id, what: "first" }))}
    >
      This one first
    </button>
  )
}

export const taskModel = (t: Task) => t.run?.model || t.model

const shotBy = (s: Shot) => s.by === "judge" ? "Angel" : s.n !== undefined ? `Task ${s.n}` : "Builder"
const shotUrl = (id: string) => `/media/${encodeURIComponent(id)}`

/** Pictures taken as proof by the Judge or builders, with a modal viewer. */
export function Shots({ shots, heading = true }: { shots?: Shot[]; heading?: boolean }) {
  const [active, setActive] = useState<Shot>()
  const [gone, setGone] = useState<Record<string, true>>({})
  const dialog = useRef<HTMLDialogElement>(null)
  const back = useRef<HTMLButtonElement | null>(null)

  const close = () => {
    const d = dialog.current
    if (d?.open) d.close()
    setActive(undefined)
    back.current?.focus()
  }

  useEffect(() => {
    if (!active) return
    const d = dialog.current
    if (d && !d.open) d.showModal()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        close()
      }
    }
    addEventListener("keydown", onKey, true)
    return () => removeEventListener("keydown", onKey, true)
  }, [active])

  if (!shots?.length) return null
  const markGone = (id: string) => setGone(g => g[id] ? g : { ...g, [id]: true })

  return <div className="shots-wrap">
    {heading && <h4>Pictures</h4>}
    <div className="shots">
      {shots.map((s, i) => {
        const who = shotBy(s)
        if (gone[s.id]) {
          return <figure key={`${s.id}-${i}`} className="shot-tile shot-gone">
            <div className="shot-missing">Picture is gone</div>
            <figcaption className="shot-cap">
              {s.what && <span className="shot-what">{s.what}</span>}
              <small className="shot-who">{who}</small>
            </figcaption>
          </figure>
        }
        return <figure key={`${s.id}-${i}`} className="shot-tile">
          <button type="button" className="shot-open" onClick={e => { back.current = e.currentTarget; setActive(s) }}>
            <img src={shotUrl(s.id)} alt={s.what || `${who} picture`} loading="lazy" onError={() => markGone(s.id)} />
            <span className="shot-cap">
              {s.what && <span className="shot-what">{s.what}</span>}
              <small className="shot-who">{who}</small>
            </span>
          </button>
        </figure>
      })}
    </div>
    <dialog ref={dialog} className="shot-dialog" aria-label={active?.what || "Picture"}
      onCancel={e => { e.preventDefault(); close() }}
      onClick={e => { if (e.target === e.currentTarget) close() }}>
      {active && <div className="shot-viewer">
        <header className="shot-viewer-head">
          <small className="shot-who">{shotBy(active)}</small>
          <button type="button" className="shot-close" aria-label="Close picture" onClick={close}><Icon name="close" size={16} />Close</button>
        </header>
        <img src={shotUrl(active.id)} alt={active.what || `${shotBy(active)} picture`}
          onError={() => { markGone(active.id); close() }} />
        {active.what && <p className="shot-viewer-cap">{active.what}</p>}
      </div>}
    </dialog>
  </div>
}

type LeftGroup = {
  key: string
  kind: LeftOverItem["kind"]
  server: string
  singular: string
  plural: string
  count: number
  threads: string[]
}

function agentPhrase(why: string): [string, string] {
  if (/still running|background/i.test(why)) return ["still runs something", "still run something"]
  return ["is not settled", "are not settled"]
}

function worktreePhrase(why: string): [string, string] {
  if (/uncommitted|unpushed|not on origin|\.env|not saved/i.test(why)) return ["is not saved", "are not saved"]
  if (/outside/i.test(why)) return ["is outside the work folder", "are outside the work folder"]
  if (/locked/i.test(why)) return ["is locked", "are locked"]
  if (/not settled/i.test(why)) return ["waits for its agent", "wait for their agents"]
  return ["was kept", "were kept"]
}

function summarizeLeft(items: LeftOverItem[]): { groups: LeftGroup[]; detail: string } {
  const byKey = new Map<string, LeftGroup>()
  const lines: string[] = []
  for (const item of items) {
    const why = item.why.replace(/\s+/g, " ").trim()
    if (item.kind === "thread") {
      const [singular, plural] = agentPhrase(why)
      const key = `agent:${item.server}:${singular}`
      const g = byKey.get(key) ?? { key, kind: "thread", server: item.server, singular, plural, count: 0, threads: [] }
      g.count++
      if (item.thread) g.threads.push(item.thread)
      byKey.set(key, g)
      lines.push(`${item.server}: ${item.title ? `${item.title} (${item.thread})` : item.thread} — ${why}`)
    } else if (item.kind === "worktree") {
      const [singular, plural] = worktreePhrase(why)
      const key = `worktree:${item.server}:${singular}`
      const g = byKey.get(key) ?? { key, kind: "worktree", server: item.server, singular, plural, count: 0, threads: [] }
      g.count++
      byKey.set(key, g)
      lines.push(`${item.server}: ${item.path} — ${why}`)
    } else {
      const key = `server:${item.server}`
      const g = byKey.get(key) ?? { key, kind: "server", server: item.server, singular: "did not answer", plural: "did not answer", count: 0, threads: [] }
      g.count++
      byKey.set(key, g)
      lines.push(`${item.server}: ${why}`)
    }
  }
  return { groups: [...byKey.values()], detail: lines.join("\n") }
}

export function hasLeftOver(q: Quest): boolean {
  return (q.state === "delivered" || q.state === "stopped") && !!q.cleaned && !q.cleanup?.next && !!q.cleanup?.left?.length
}

/** One line for agents or work folders left behind after cleanup finishes. Shown only to the owner. */
export function LeftOver({
  q,
  scope,
  knownThreads,
}: {
  q: Quest
  scope?: PlaceScope
  knownThreads?: ReadonlySet<string>
}) {
  const role = useRole()
  if (role !== "owner" && role !== undefined || !hasLeftOver(q)) return null
  const effectiveScope: PlaceScope = scope ?? { at: "w", id: q.project }
  const known = new Set<string>(knownThreads ?? [])
  if (q.leader?.thread) known.add(q.leader.thread)
  if (q.judge?.thread) known.add(q.judge.thread)
  if (q.short?.by?.thread) known.add(q.short.by.thread)
  for (const a of q.agents ?? []) if (a.thread) known.add(a.thread)

  const { groups, detail } = summarizeLeft(q.cleanup!.left)
  return <p className="leftover" data-target="leftover" title={detail}>
    <span className="leftover-tag">Left over:</span>{" "}
    {groups.map((g, i) => {
      const noun = g.kind === "thread" ? (g.count === 1 ? "agent" : "agents") : (g.count === 1 ? "work folder" : "work folders")
      const text = g.kind === "server"
        ? `server ${g.server} did not answer`
        : `${g.count} ${noun} on ${g.server} ${g.count === 1 ? g.singular : g.plural}`
      const matched = g.kind === "thread" ? g.threads.filter(t => known.has(t)) : []
      return <Fragment key={g.key}>
        {i > 0 && ", "}
        {matched.length === 1 && g.count === 1 ? (
          <a className="agent-open" href={agentHref(effectiveScope, q.id, matched[0]!)}>{text}</a>
        ) : matched.length > 0 ? (
          <span>
            {text} (
            {matched.map((th, idx) => (
              <Fragment key={th}>
                {idx > 0 && ", "}
                <a className="agent-open" href={agentHref(effectiveScope, q.id, th)}>Open {idx + 1}</a>
              </Fragment>
            ))}
            )
          </span>
        ) : (
          <span>{text}</span>
        )}
      </Fragment>
    })}.
  </p>
}
