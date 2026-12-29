import { useMemo, useRef, useState, useTransition, type ReactNode } from "react"
import type { GatewayReport } from "../../skill-gateway.ts"
import type { SkillRow, SkillsView } from "../../skills.ts"
import type { SkillGroups } from "../skills.tsx"
import { Icon } from "../icons.tsx"
import { useUnfinished } from "../settings/unfinished.tsx"
import { short } from "../ui.tsx"
import { Button, Plate, Tabs } from "./kit.tsx"
import { matchesTask, shelf, status, tools, type Tool } from "./skill-shelf.ts"
import css from "./skill-inventory.css" with { type: "text" }

export type GatewayProps = {
  gateway?: GatewayReport
  checking?: boolean
  offline?: boolean
  onCheck?: () => void
}

function gatewayStatus({ gateway, checking, offline }: GatewayProps) {
  if (offline) return "MCP offline"
  if (checking) return "Checking MCP"
  if (!gateway) return "Check MCP"
  if (!gateway.workers.length) return "No workers up"
  return gateway.workers.every(w => w.project && w.models) ? "MCP ready" : "MCP issue"
}

function Gateway({ tool, gateway, checking, offline, onCheck }: GatewayProps & { tool?: Tool }) {
  return <>
    <h2><Icon name={tool?.icon ?? "link"} size={26} />{tool?.name ?? "MCP gateway"}</h2>
    {tool && <><p>{tool.description}</p><code>{tool.operation}</code></>}
    <p className="sk-dim">Read-only checks on online workers. Sleeping workers stay asleep.</p>
    {gateway && <div className="si-checks">
      <p>{gateway.workers.length ? "Last check " + short(gateway.at) : "No online workers to check."}</p>
      {gateway.workers.map(w => <div className="si-check" key={w.server}>
        <strong>{w.server}</strong>
        {tools.map(t => <div key={t.key}>{t.name}<b data-tone={w[t.key] ? "done" : "bad"}>{w[t.key] ? "Passed" : "Failed"}</b></div>)}
      </div>)}
    </div>}
    <Button icon={<Icon name="refresh" size={16} />} full loading={checking} disabled={offline}
      onClick={onCheck}>{checking ? "Checking…" : gateway ? "Check again" : "Check gateway"}</Button>
  </>
}

type Props = GatewayProps & {
  setting?: string
  view: SkillsView
  grouped: SkillGroups
  filter: string
  query: string
  onFilter?: (value: string) => void
  backLabel: string
  onBack: () => void
  onLeave: () => void
  takeOpen?: string
  alerts: ReactNode
  detail: (row: SkillRow) => ReactNode
  comparison: ReactNode
  refresh: ReactNode
}

type Picked = { name: string; review?: boolean } | { gateway: true; tool?: Tool }

// Acknowledging a local copy only advances this inbox. A changed copy needs a fresh review.
function revision(row: SkillRow) {
  return JSON.stringify([row.name, row.bad, row.on.map(o => [o.server, o.state, o.hash])])
}

export function SkillInventory(props: Props) {
  const { setting, view, grouped, filter, query, onFilter, onLeave, onBack, alerts, detail, comparison, refresh } = props
  const [tab, setTab] = useUnfinished("tab", "all")
  const [picked, setPicked] = useUnfinished<Picked | undefined>("picked", undefined)
  const [folded, setFolded] = useUnfinished("folded", false)
  const [kept, setKept] = useState(new Set<string>())
  const [comparing, setComparing] = useUnfinished("comparing", false)
  const [busy, transition] = useTransition()
  const page = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  // Ignore managed copies that are still syncing after acceptance.
  const inbox = useMemo(() => [
    ...grouped.waiting,
    ...grouped.differs.filter(row => !row.waiting && !kept.has(revision(row)) &&
      (!row.library || row.bad || row.on.some(o => !o.ours && (o.state === "different" || o.by && o.state === "missing")))),
  ], [grouped, kept])
  const rows = useMemo(() => [...grouped.differs, ...grouped.same], [grouped])
  const sections = useMemo(() => {
    const lists = new Map<string, SkillRow[]>()
    for (const row of rows) {
      const { title } = shelf(row)
      if (!lists.has(title)) lists.set(title, [])
      lists.get(title)!.push(row)
    }
    return Array.from(lists).sort((a, b) => Number(a[1].length > 2) - Number(b[1].length > 2))
  }, [rows])
  const operations = tools.filter(t => matchesTask(["Explore T3 MCP tools gateway read only", t.name, t.operation, t.description].join(" "), query))
  const filtering = !!query.trim() || tab !== "all"
  const mcp = picked && "gateway" in picked ? picked : undefined
  const selected = picked && "name" in picked
    ? (picked.review ? inbox : view.skills).find(s => s.name === picked.name)
    : undefined
  const active = mcp ? undefined : selected ?? (filtering ? undefined : inbox[0])
  const index = active ? inbox.indexOf(active) : -1
  const pending = index >= 0
  const title = folded || pending || (!mcp && !active) ? "Inbox" : mcp ? "MCP connection" : "Skill details"
  // Settings counts proposals. The inbox can also contain worker copies that need attention.
  const proposals = grouped.waiting.length
  const inboxCount = setting && proposals
    ? `${proposals} ${proposals === 1 ? "proposal" : "proposals"}` + (inbox.length > proposals ? ` · ${inbox.length - proposals} more` : "")
    : `${inbox.length} left`
  const health = gatewayStatus(props)
  const rest = inbox.filter(row => folded || row !== active).slice(0, 3)

  function show(item?: Picked) {
    onLeave()
    setPicked(item)
    setFolded(false)
    // The tab and the standalone page each own one scroll pane. A tile can be many screens below its details.
    page.current?.closest(".page")?.scrollTo({ top: 0 })
    if (setting && !page.current?.querySelector(".si-bar :focus")) {
      page.current?.querySelector<HTMLButtonElement>(".si-bar button")?.focus({ preventScroll: true })
    }
  }

  function pick(row: SkillRow) {
    show({ name: row.name, review: inbox.includes(row) })
  }

  function moveDecision(step: number) {
    if (pending && inbox.length > 1) pick(inbox[(index + step + inbox.length) % inbox.length]!)
  }

  // Browsing must never accept, dismiss, or interrupt a confirmation. Scope the
  // gesture to this decision and leave text selection, scrolling and pinching alone.
  function listenForSwipes(el: HTMLDivElement | null) {
    if (!el || !pending || inbox.length < 2) return
    let start: Touch | undefined
    const cancel = () => { start = undefined }
    function begin(e: TouchEvent) {
      cancel()
      if (e.touches.length !== 1 || !(e.target as Element).closest("h2, .si-source, .sk-desc, .sk-waiting-meta")) return
      const t = e.touches[0]!
      if (t.clientX >= 24 && t.clientX <= innerWidth - 24) start = t
    }
    function move(e: TouchEvent) {
      const t = e.touches[0]
      if (!start || !t || e.touches.length !== 1 || window.getSelection()?.isCollapsed === false) return cancel()
      const dx = Math.abs(t.clientX - start.clientX), dy = Math.abs(t.clientY - start.clientY)
      if (dy > 8 && dy >= dx) return cancel()
      // Chrome otherwise interprets the next tap as stopping an inertial scroll.
      if (e.cancelable && dx > 6 && dx > dy * 2) e.preventDefault()
    }
    function end(e: TouchEvent) {
      const from = start, t = e.changedTouches[0]
      cancel()
      if (!from || !t || from.identifier !== t.identifier || e.touches.length || props.takeOpen) return
      if (window.getSelection()?.isCollapsed === false) return
      const dx = t.clientX - from.clientX
      if (Math.abs(dx) >= 56 && Math.abs(dx) > Math.abs(t.clientY - from.clientY) * 2) moveDecision(dx < 0 ? 1 : -1)
    }
    el.addEventListener("touchstart", begin, { passive: true })
    el.addEventListener("touchmove", move, { passive: false })
    el.addEventListener("touchend", end, { passive: true })
    el.addEventListener("touchcancel", cancel)
    return () => {
      el.removeEventListener("touchstart", begin)
      el.removeEventListener("touchmove", move)
      el.removeEventListener("touchend", end)
      el.removeEventListener("touchcancel", cancel)
    }
  }

  function changeFilter(value: string, nextTab: string) {
    onLeave()
    setPicked(undefined)
    setFolded(!!value.trim() || nextTab !== "all")
    onFilter?.(value)
    transition(() => setTab(nextTab))
  }

  const first = tab !== "mcp" && sections[0]?.[1][0]
  const firstTool = tab !== "skills" && operations[0]
  const gateway = <Button size="sm" className="si-health" data-tone={health === "MCP ready" ? "done" : health === "MCP issue" ? "bad" : "calm"}
    icon={<Icon name={health === "MCP ready" ? "check" : "link"} size={14} />} onClick={() => show({ gateway: true })}>{health}</Button>
  return <div className="sk-shell" data-skills="true">
    <style>{css}</style>
    {!setting && <header className="sk-head">
      <div className="sk-head-left">
        <Button size="sm" className="sk-back-phone" aria-label={props.backLabel}
          icon={<Icon name="back" size={16} />} onClick={onBack}>{null}</Button>
        <h1 className="sk-head-title">Skills &amp; MCP</h1>
      </div>
      {gateway}
    </header>}
    <div className={setting ? "sk-inline" : "page sk-page"} ref={page}>
      <div className="sk-wrap">
        <div className="si-tools" data-setting={setting}>
          <div className="si-search">
            <Icon name="search" size={18} />
            <input ref={search} type="search" aria-label="Search skills, tasks and MCP tools" placeholder={setting ? "Find a skill or tool" : "What do you need to do?"}
              value={filter} onChange={e => changeFilter(e.target.value, tab)} onKeyDown={e => {
                if (e.key !== "Enter" || e.nativeEvent.isComposing || query !== filter) return
                if (first) pick(first)
                else if (firstTool) show({ gateway: true, tool: firstTool })
                else return
                search.current?.blur()
              }} />
            {filter && <Button aria-label="Clear search" icon={<Icon name="close" size={14} />}
              onClick={() => { changeFilter("", tab); search.current?.focus() }}>{null}</Button>}
          </div>
          {setting && gateway}
        </div>
        {alerts}
        <div className="si-layout">
          <div className="si-inspector">
            <Plate flush className="si-focus" tone={pending || (folded && inbox.length) ? "you" : "calm"}>
              <div className="si-bar">
                <Button aria-expanded={!folded} icon={<Icon name={title === "Inbox" ? "inbox" : mcp ? "link" : "file"} size={16} />}
                  onClick={() => {
                    if (folded && inbox[0]) pick(inbox[0])
                    else setFolded(!folded)
                  }}>
                  {title}{title === "Inbox" && <span>{inboxCount}</span>}
                  <Icon name={folded ? "down" : "up"} size={14} />
                </Button>
                {!folded && pending && inbox.length > 1 && <>
                  <Button aria-label="Previous decision" className="si-previous" icon={<Icon name="next" size={16} />} onClick={() => moveDecision(-1)}>{null}</Button>
                  <Button aria-label="Next decision" icon={<Icon name="next" size={16} />} onClick={() => moveDecision(1)}>{null}</Button>
                </>}
                {!folded && !pending && (active || mcp) && <Button aria-label="Return to inbox" icon={<Icon name="back" size={16} />}
                  onClick={() => inbox[0] ? pick(inbox[0]) : show()}>{null}</Button>}
              </div>
              {!folded && <div className="si-content" key={active?.name} ref={listenForSwipes}>
                {mcp ? <Gateway {...props} tool={mcp.tool} /> : active ? <>
                  <h2><Icon name={shelf(active).icon} size={26} />{active.name}</h2>
                  {detail(active)}
                  {pending && !active.waiting && <Button full onClick={() => {
                    setKept(prev => new Set(prev).add(revision(active)))
                    show()
                  }}>{!active.library ? "Keep local" : "Leave unchanged"}</Button>}
                </> : <p>{inbox.length || view.state !== "ok" || filtering ? "Choose a skill or tool to see its details." : "Inbox clear. Choose a skill or tool to inspect it."}</p>}
              </div>}
            </Plate>
            {rest.length > 0 && <div className="si-next">
              <h3>{pending && !folded ? "Up next" : "Waiting for you"}</h3>
              {rest.map(row => <Button full key={row.name} icon={<Icon name={shelf(row).icon} size={18} />} onClick={() => pick(row)}>
                <strong>{row.name}</strong><span>{status(row, view.servers)}</span>
              </Button>)}
            </div>}
          </div>
          <section className="si-library" aria-label="Inventory" aria-busy={busy || filter !== query}>
            <Tabs label="Filter inventory" value={tab} onChange={id => changeFilter(filter, id)}
              items={[{ id: "all", label: "All", count: rows.length + operations.length },
                { id: "skills", label: "Skills", count: rows.length }, { id: "mcp", label: "MCP", count: operations.length }]} />
            <div className="si-sections">
              {tab !== "mcp" && sections.map(([title, list]) => <section key={title} className={list.length > 2 ? "si-wide" : undefined}>
                <h3>{title}</h3>
                <div className="si-grid">
                  {list.map(row => <Button className="si-tile" key={row.name} data-skill={row.name}
                    data-tone={row.waiting ? "you" : row.bad ? "bad" : "calm"} aria-pressed={!folded && active === row}
                    onClick={() => pick(row)}>
                    <span className="si-kind">Skill</span>
                    <span className="si-marks" aria-hidden="true">{row.on.map(o => <i key={o.server} data-state={o.state} />)}</span>
                    <Icon name={shelf(row).icon} size={36} />
                    <strong>{row.name}</strong><span>{status(row, view.servers)}</span>
                  </Button>)}
                </div>
              </section>)}
              {firstTool && <section>
                <h3>Explore T3</h3>
                <div className="si-grid">
                  {operations.map(tool => <Button className="si-tile" key={tool.key} data-tool={tool.key} data-tone="done"
                    aria-pressed={!folded && mcp?.tool === tool} onClick={() => show({ gateway: true, tool })}>
                    <span className="si-kind">MCP</span><Icon name={tool.icon} size={36} />
                    <strong>{tool.name}</strong><span>Read only</span>
                  </Button>)}
                </div>
              </section>}
            </div>
            {!first && !firstTool && <div className="sk-empty">
              <h2>No matches</h2><Button onClick={() => changeFilter("", "all")}>Show everything</Button>
            </div>}
            {first && view.servers.length > 0 && <p className="si-legend">Worker marks in order · {view.servers.map(s => s.id).join(", ")}</p>}
          </section>
        </div>
        {tab !== "mcp" && <>
          {refresh}
          {rows.length > 0 && <details className="sk-fold si-compare" open={comparing} onToggle={e => setComparing(e.currentTarget.open)}>
            <summary className="fold-sum"><Icon name="down" size={14} />Compare worker copies</summary>
            {comparing && comparison}
          </details>}
        </>}
      </div>
    </div>
  </div>
}
