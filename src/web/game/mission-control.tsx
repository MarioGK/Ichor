import { useEffect, useMemo, useRef, useState } from "react"
import { fetchQuestSummary, getLatestQuestSummary } from "../changes/cache-store.ts"
import type { FullThreadTree } from "../../full-thread.ts"
import { Icon } from "../icons.tsx"
import { makePlacer, type PlaceFn, type PlaceScope } from "../places.ts"
import { Button, Sheet, Tabs } from "./kit.tsx"
import { Reader } from "./full-thread.tsx"
import { missionRows, snapshot, type MissionNode, type MissionRoot, type MissionSnapshot } from "./mission-model.ts"
import css from "./mission-control.css" with { type: "text" }

type Options = {
  roots: MissionRoot[]
  reload?: (signal: AbortSignal) => Promise<MissionRoot[]>
  quest?: { scope: PlaceScope; id: string }
  place?: PlaceFn
  compact?: boolean
  onOpen?: () => void
}

const stamp = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" })

export function MissionControl(props: Options) {
  const [tab, setTab] = useState("")
  const compact = props.compact
  return <>
    <style>{css}</style>
    <div className="mission-open" data-compact={compact || undefined}>
      {!compact && <Button data-mission="" icon={<Icon name="cpu" />} aria-haspopup="dialog" onClick={() => setTab("feed")}>Mission control</Button>}
      <Button aria-haspopup="dialog" aria-label="Agent tree" tip={compact ? "Agent tree" : undefined}
        icon={compact ? <Icon name="cpu" /> : undefined} onClick={() => { props.onOpen?.(); setTab("tree") }}>{compact ? null : "Agent tree"}</Button>
    </div>
    {tab && <Panel {...props} tab={tab} setTab={setTab} />}
  </>
}

function Panel(props: Options & { tab: string; setTab: (tab: string) => void }) {
  const { tab, setTab, quest, place } = props
  const [roots, setRoots] = useState(props.roots)
  const [data, setData] = useState(new Map<string, MissionSnapshot>())
  const [retry, setRetry] = useState(0)
  const [failedList, setFailedList] = useState(false)
  const [selected, select] = useState<MissionNode>()
  const [files, setFiles] = useState<string[]>()
  const current = useRef(props)
  current.current = props
  const panels = useRef<HTMLDivElement>(null)
  const position = useRef(0)
  const { nodes, events } = useMemo(() => missionRows(roots, data), [roots, data])
  const failed = roots.filter(root => data.get(root.url)?.offline).length
  const pending = roots.filter(root => !data.has(root.url)).length
  const running = nodes.filter(n => n.running).length

  useEffect(() => {
    if (!quest || !selected || files) return
    const cached = getLatestQuestSummary(quest.id)
    if (cached) { setFiles(cached.files); return }
    const ac = new AbortController()
    void fetchQuestSummary(quest.id, undefined, ac.signal).then(info => {
      if (!ac.signal.aborted) setFiles(info?.files ?? [])
    })
    return () => ac.abort()
  }, [selected, files, quest?.id])

  useEffect(() => {
    if (selected) return
    if (panels.current) panels.current.scrollTop = position.current
    let timer: ReturnType<typeof setTimeout>
    let cycle: AbortController | undefined
    let known = roots
    const seen = new Map(data)
    const publish = (url: string, value: MissionSnapshot) => {
      seen.set(url, value)
      setData(new Map(seen))
    }

    // Keep slow historical workers from holding up active ones. Each run has
    // at most one outstanding request, and the whole panel has at most three.
    function start() {
      clearTimeout(timer)
      cycle?.abort()
      if (document.hidden) return
      const { signal } = cycle = new AbortController()
      const pending = new Set<string>()
      const active = (r: MissionRoot) => {
        const tree = seen.get(r.url)?.tree
        return r.running || tree?.running || tree?.descendants.some(d => d.running)
      }
      const queue = new Set(known.map(r => r.url))
      async function read(root: MissionRoot) {
        const prev = seen.get(root.url)
        const q = new URLSearchParams({ tree: "1", activity: "1" })
        if (prev?.tree?.mark) q.set("have", prev.tree.mark)
        try {
          const r = await fetch(root.url + "?" + q, { cache: "no-store", signal })
          if (!r.ok) throw new Error()
          const next: FullThreadTree | { same: true } = await r.json()
          if (signal.aborted) return
          if ("same" in next && prev) {
            if (prev.offline) publish(root.url, { ...prev, offline: false })
          } else if ("descendants" in next && Array.isArray(next.descendants)) {
            publish(root.url, snapshot(prev, next))
          } else throw new Error()
        } catch {
          if (!signal.aborted) publish(root.url, { recent: [], ...prev, offline: true })
        } finally {
          pending.delete(root.url)
          drain()
        }
      }
      function drain() {
        if (signal.aborted) return
        const waiting = known.filter(root => queue.has(root.url))
          .sort((a, b) => Number(!!active(b)) - Number(!!active(a)) || b.started - a.started)
        for (const root of waiting) {
          if (pending.size >= 3 || (pending.size >= 2 && !active(root))) break
          queue.delete(root.url)
          pending.add(root.url)
          void read(root)
        }
      }
      async function poll() {
        const reload = current.current.reload
        if (reload) {
          try {
            const list = await reload(signal)
            if (signal.aborted) return
            known = list
            setRoots(list)
            setFailedList(false)
          } catch {
            if (signal.aborted) return
            setFailedList(true)
          }
        }
        for (const root of known) {
          if (!pending.has(root.url) && (active(root) || !seen.has(root.url))) queue.add(root.url)
        }
        drain()
        timer = setTimeout(poll, 4000)
      }
      drain()
      timer = setTimeout(poll, 4000)
    }
    start()
    document.addEventListener("visibilitychange", start)
    return () => {
      cycle?.abort()
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", start)
    }
  }, [retry, selected])

  if (selected) return <Reader url={selected.url} title={selected.title} close={() => select(undefined)}
    place={place ?? (quest && makePlacer({ scope: quest.scope, questId: quest.id, files }))} />
  const open = (node: MissionNode) => {
    position.current = panels.current?.scrollTop ?? 0
    select(node)
  }
  return <Sheet open title="Mission control" subtitle={`${running} running · ${nodes.length} ${nodes.length === 1 ? "agent" : "agents"}`}
    onClose={() => setTab("")} headerExtra={<Button aria-label="Refresh agents" icon={<Icon name="refresh" />} onClick={() => setRetry(n => n + 1)}>{null}</Button>}>
    <section className="mission">
      <Tabs label="Mission control" value={tab} onChange={setTab}
        items={[{ id: "feed", label: "Activity" }, { id: "tree", label: "Agent tree" }]} />
      {failedList && <p role="alert">Could not update the agent list.</p>}
      {failed > 0 && <p role="status">{failed} unavailable · Showing last known activity.</p>}
      {nodes.some(node => data.get(node.url)?.tree?.truncated) && <p role="status">Some delegated agents could not be listed.</p>}
      <div ref={panels} className="mission-scroll" key={tab}>
        {tab === "tree" ? <ol className="mission-tree">
          {nodes.map(node => <li key={node.url} data-depth={node.depth} style={{ marginInlineStart: `calc(${Math.min(4, node.depth)} * var(--space-4))` }}>
            <Button full className="mission-row" onClick={() => open(node)}>
              <span className="mission-line"><strong>{node.title}</strong>
                <small data-running={node.running}>{node.running ? "Running" : node.status}</small></span>
              {node.parent && <span>From {node.parent}</span>}
              {node.detail && <span>{node.detail}</span>}
            </Button>
            {node.href && data.get(node.url)?.offline && <a href={node.href}>Open saved messages</a>}
          </li>)}
        </ol> : <ol className="mission-feed">
          {events.map(({ node, entry }) => <li key={node.url + ":" + entry.i}>
            <Button full className="mission-row" onClick={() => open(node)}>
              <span className="mission-line"><strong>{node.title}</strong>
                {entry.at && <time>{stamp.format(entry.at)}</time>}</span>
              <span data-role={entry.role}>{entry.role === "tool" ? entry.title || "Tool call" : (entry.role === "user" ? "Prompt · " : "") + entry.text}</span>
            </Button>
          </li>)}
        </ol>}
        {pending ? <p role="status">Checking {pending} more…</p> : !events.length && tab === "feed" && <p role="status">No recent activity. Open the agent tree to see the runs.</p>}
      </div>
    </section>
  </Sheet>
}
