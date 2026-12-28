import type { FullThreadEntry, FullThreadTree } from "../../full-thread.ts"

export type MissionRoot = {
  url: string
  title: string
  detail?: string
  status: string
  running: boolean
  started: number
  href?: string
}

export type MissionSnapshot = {
  tree?: FullThreadTree
  offline?: boolean
  recent: NonNullable<FullThreadTree["activity"]>
}

export type MissionNode = MissionRoot & { depth: number; parent?: string }
export type MissionEvent = { node: MissionNode; entry: FullThreadEntry }

/** Keep observed changes while the panel is open. Streaming edits replace their own row. */
export function snapshot(previous: MissionSnapshot | undefined, tree: FullThreadTree): MissionSnapshot {
  const events = new Map<string, MissionSnapshot["recent"][number]>()
  for (const item of [...(previous?.recent ?? []), ...(tree.activity ?? [])]) {
    events.set(JSON.stringify([item.thread, item.entry.i]), item)
  }
  const recent = [...events.values()].sort((a, b) => (b.entry.at ?? 0) - (a.entry.at ?? 0)).slice(0, 100)
  return { tree, recent }
}

/** Only follow parent edges reachable from this specific recorded run. */
export function missionRows(roots: MissionRoot[], snapshots: Map<string, MissionSnapshot>) {
  const nodes: MissionNode[] = []
  const events: MissionEvent[] = []
  for (const root of roots) {
    const data = snapshots.get(root.url)
    const tree = data?.tree
    const node = { ...root, depth: 0, running: tree?.running ?? root.running }
    nodes.push(node)
    if (!tree) continue
    const index = new Map([[tree.root, node as MissionNode]])
    const children = new Map<string, FullThreadTree["descendants"]>()
    for (const child of tree.descendants) {
      const list = children.get(child.parent) ?? []
      list.push(child)
      children.set(child.parent, list)
    }
    const visit = (id: string, parent: MissionNode) => {
      for (const child of children.get(id) ?? []) {
        if (index.has(child.thread)) continue
        const next = {
          url: root.url + "?" + new URLSearchParams({ child: child.thread }),
          title: child.title || "Subagent", status: child.status.replaceAll("_", " "),
          running: child.running, started: root.started, depth: parent.depth + 1, parent: parent.title,
        }
        index.set(child.thread, next)
        nodes.push(next)
        visit(child.thread, next)
      }
    }
    visit(tree.root, node)
    for (const { thread, entry } of data.recent) {
      const agent = index.get(thread)
      if (agent) events.push({ node: agent, entry })
    }
  }
  events.sort((a, b) => (b.entry.at ?? b.node.started) - (a.entry.at ?? a.node.started) || b.entry.i - a.entry.i)
  return { nodes, events: events.slice(0, 200) }
}
