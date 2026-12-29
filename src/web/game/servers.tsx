/**
 * Servers: machines as forges of the base (Round 2).
 * - Short <=64px head + one tabular line of numbers without boxes.
 * - Working machines sit on quiet steel (two meters + agents as beings with elapsed time).
 * - Red frame ONLY on a broken/away machine, said once.
 * - Rented machines follow the owned ones after a thin divider, with everything that runs on them: agents and tests.
 * - Orders of today have a tab of their own.
 */
import { Usage } from "../settings/rent-parts.tsx"
import { useEffect, useMemo, useRef, useState } from "react"
import type { AgentJoinEntry } from "../../agents.ts"
import type { OwnUse } from "../../own-use.ts"
import { isOwner } from "../../rights.ts"
import { workerRole } from "../../server-role.ts"
import { eventReason } from "../../status.ts"
import type { Server, Settings, Task } from "../../types.ts"
import { liveCounts, type AgentEntry } from "../counts.ts"
import { feel } from "../effects/feel.ts"
import { Icon } from "../icons.tsx"
import { onAgent, onHello, order, useAllTasks, useLiveSlice, useOwn, type AgentCode, type State } from "../live.ts"

type ServersLive = Pick<State, "me" | "wrong" | "project" | "quest" | "user" | "leader" | "routine" | "server" | "habit" | "message" | "settings">
import { clock, day, go, money, questPath, span } from "../ui.tsx"
import { BeingArt } from "./art.tsx"
import { useArtTone } from "./gate.tsx"
import { serverGlance } from "./glance.ts"
import { Button, formatSince, Meter, SigilFrame, Tabs, useClock } from "./kit.tsx"
import { OwnServerCard } from "./own-server.tsx"
import { OrdersToday } from "./server-orders.tsx"
import { testsByServer, testsLabel, type MachineTest } from "./server-work.ts"
import { angelWords, ArtIcon, isSameDay } from "./world.tsx"
import serversCss from "./servers.css" with { type: "text" }

export type TodayOrderItem = {
  id: string
  at: number
  title: string
  cause: string
  place: string
  href?: string
  undoRoutineId?: string
}

/** Collects today's real orders and events in plain human words. */
export function buildTodayOrders(live: ServersLive, tasks: readonly Task[], now: number): TodayOrderItem[] {
  const out: TodayOrderItem[] = []
  const projectMap = new Map(live.project.map(p => [p.id, p]))

  const interesting = new Set([
    "posted", "go", "paused", "resumed", "stopped", "delivered", "stuck", "pushing", "passed", "back", "waits",
  ])
  for (const q of live.quest) {
    const p = projectMap.get(q.project)
    if (!p || p.archived) continue
    const href = questPath(q)
    const qTasks = tasks.filter(t => t.quest === q.id)
    for (let i = 0; i < (q.events ?? []).length; i++) {
      const ev = q.events![i]!
      if (!isSameDay(ev.at, now) || !interesting.has(ev.what)) continue
      const detail = eventReason(ev, qTasks)
      let title = ""
      let cause = ""
      switch (ev.what) {
        case "posted":
          title = `Asked for #${q.n}: ${q.title}`
          cause = `Waiting for a Leader to plan it${ev.server ? ` on ${ev.server}` : ""}.`
          break
        case "go":
          title = `Started #${q.n}: ${q.title}`
          cause = `Builders began working on the plan${ev.server ? ` on ${ev.server}` : ""}.`
          break
        case "paused":
          title = `Paused #${q.n}: ${q.title}`
          cause = detail || "Work stopped until you resume it."
          break
        case "resumed":
          title = `Resumed #${q.n}: ${q.title}`
          cause = "Work picked up where it left off."
          break
        case "stopped":
          title = `${q.undo ? "Taken back" : "Stopped"} #${q.n}: ${q.title}`
          cause = q.undo ? "It is not live any more." : "Closed without shipping; builders freed."
          break
        case "pushing":
          title = `Shipping #${q.n}: ${q.title}`
          cause = "The Angel passed it; putting it live now."
          break
        case "passed":
          title = `Angel passed #${q.n}: ${q.title}`
          cause = q.state === "push?" ? "Ready for your go-live tap." : "Moving straight to live."
          break
        case "back":
          title = `Angel asked #${q.n} for fixes`
          cause = detail ? angelWords(detail) : "Opened a repair pass before the next round."
          break
        case "delivered":
          title = `#${q.n} went live: ${q.title}`
          cause = q.built || "Live for everyone."
          break
        case "stuck":
          title = `#${q.n} got stuck`
          cause = angelWords(detail || q.why || "Stopped until you retry or steer it.")
          break
        case "waits":
          title = `#${q.n} waited`
          cause = angelWords(detail || ev.why || "All machines were busy.")
          break
      }
      if (title) {
        out.push({
          id: `ev:${q.id}:${i}:${ev.at}`,
          at: ev.at,
          title,
          cause,
          place: ev.server ? `${p.name} · ${ev.server}` : p.name,
          href,
        })
      }
    }
  }

  for (const r of live.routine) {
    if (!isSameDay(r.at, now)) continue
    const p = projectMap.get(r.project)
    const verb = r.kind === "tidy" ? "Tidied" : r.kind === "threads" ? "Cleared threads" : r.kind === "fresh" ? "Fresh start" : "Improved"
    const changes = r.changes?.length ?? 0
    out.push({
      id: `routine:${r.id}`,
      at: r.ended ?? r.at,
      title: r.project ? `${verb} ${p?.name ?? r.project}` : verb,
      cause:
        r.state === "running"
          ? `Running${r.run?.server ? ` on ${r.run.server}` : ""}.`
          : r.state === "undone"
            ? "Changes were taken back."
            : r.state === "failed"
              ? r.why || "Could not finish."
              : changes > 0
                ? `${changes} ${changes === 1 ? "cleanup" : "cleanups"} made.`
                : "Everything was already clean.",
      place: r.run?.server ? `${p?.name ?? r.project} · ${r.run.server}` : (p?.name ?? r.project),
      href: p ? `w/${p.id}/setup` : undefined,
      undoRoutineId: r.state === "done" && r.undo?.length ? r.id : undefined,
    })
  }

  for (const s of live.server) {
    if (!s.rented || !isOwner(live.me) || !isSameDay(s.rented.made, now)) continue
    out.push({
      id: `rented:${s.id}:${s.rented.made}`,
      at: s.rented.made,
      title: `Woke rented machine ${s.id}`,
      cause: s.rented.why || `Your own machines were full (now ${s.rented.state}).`,
      place: "Agent 37",
    })
  }

  for (const h of live.habit) {
    if (!h.last || !isSameDay(h.last, now)) continue
    const p = projectMap.get(h.project)
    out.push({
      id: `habit:${h.id}:${h.last}`,
      at: h.last,
      title: `Scheduled wish to ${p?.name ?? h.project}`,
      cause: h.text.slice(0, 120),
      place: p?.name ?? h.project,
      href: p ? `w/${p.id}` : undefined,
    })
  }

  for (const m of live.message) {
    if (m.from !== "you" || !m.became || !isSameDay(m.at, now)) continue
    const p = projectMap.get(m.project)
    if (!p || p.archived) continue
    const result =
      m.became.kind === "quest" ? "Turned into a quest."
      : m.became.kind === "steer" ? "Steered an active quest."
      : m.became.kind === "answer" ? "God answered directly."
      : m.became.why || "Handled by God."
    out.push({
      id: `msg:${m.id}`,
      at: m.at,
      title: `Told ${p.name}`,
      cause: `${result} “${m.text.slice(0, 72)}”`,
      place: p.name,
      href: `w/${m.project}/chat/${m.id}`,
    })
  }

  return out.sort((a, b) => b.at - a.at)
}

export type ServersProps = {
  live?: State
  tasks?: Task[]
  own?: OwnUse | null
  now?: number
  joins?: AgentJoinEntry[]
  initialCode?: AgentCode & { joined?: boolean }
  onBack?: () => void
  onGo?: (to: string) => void
}

/** Never show placeholder `.invalid` SSH names in the UI. */
export function visibleSsh(ssh: string | null | undefined): string | undefined {
  if (!ssh) return undefined
  if (ssh.toLowerCase().endsWith(".invalid")) return undefined
  return ssh.replace(/^ssh:\/\//, "")
}

/** Human-readable status of a machine's Ichor agent. */
export function agentStatusText(s: Server, now: number): string | undefined {
  if (s.agent?.connected) return "Ichor agent connected"
  if (s.agent && (s.agent.joined > 0 || s.agent.seen)) {
    return s.agent.seen
      ? `Ichor agent not connected, last seen ${span(Math.max(0, now - s.agent.seen))} ago`
      : "Ichor agent not connected"
  }
  if (s.rented) return undefined
  if (s.agent?.only || !visibleSsh(s.ssh) && s.ssh !== null) return "No Ichor agent"
  if (s.agent?.revoked) return "Agent access revoked"
  if (!s.on || s.agent?.why) return undefined
  return "Automatic agent setup"
}

function formatCountdown(ms: number): string {
  const sec = Math.max(0, Math.ceil(ms / 1000))
  const m = Math.floor(sec / 60)
  const s = sec % 60
  if (m === 0) return `${s} s`
  return s === 0 ? `${m} min` : `${m} min ${s} s`
}

async function copyInstallLine(text: string, el: HTMLElement | null): Promise<"copied" | "selected"> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return "copied"
    }
  } catch {}
  if (el && typeof window !== "undefined" && typeof document !== "undefined") {
    try {
      const range = document.createRange()
      range.selectNodeContents(el)
      const sel = window.getSelection()
      if (sel) {
        sel.removeAllRanges()
        sel.addRange(range)
      }
      if (typeof document.execCommand === "function" && document.execCommand("copy")) {
        return "copied"
      }
    } catch {}
  }
  return "selected"
}

type CodeSlot = {
  server: string
  baselineJoined: number
  target: "add" | "card"
  code?: AgentCode
  loading: boolean
  error?: string
  joined?: boolean
}

function AgentInstallBox({
  slot,
  joined,
  now,
  onNewLine,
  onClose,
}: {
  slot: CodeSlot
  joined: boolean
  now: number
  onNewLine: (server: string) => void
  onClose: () => void
}) {
  const codeRef = useRef<HTMLElement>(null)
  const [copyState, setCopyState] = useState<"idle" | "copied" | "selected">("idle")

  useEffect(() => {
    setCopyState("idle")
  }, [slot.code?.line])

  if (joined) {
    return (
      <div className="sv-agent-box sv-agent-box-joined" role="status">
        <p className="sv-agent-joined"><strong>{slot.server} has joined</strong></p>
        <div className="sv-m-actions">
          <Button kind="quiet" size="sm" onClick={onClose}>Done</Button>
        </div>
      </div>
    )
  }

  if (slot.loading && !slot.code) {
    return (
      <div className="sv-agent-box" role="status">
        <p className="sv-m-meta">Making a one-time line for {slot.server}…</p>
      </div>
    )
  }

  if (slot.error && !slot.code) {
    return (
      <div className="sv-agent-box">
        <p className="sv-m-error" role="alert">{slot.error}</p>
        <div className="sv-m-actions">
          <Button kind="quiet" size="sm" onClick={() => onNewLine(slot.server)}>Try again</Button>
          <Button kind="quiet" size="sm" onClick={onClose}>Close</Button>
        </div>
      </div>
    )
  }

  if (!slot.code) return null

  const leftMs = Math.max(0, slot.code.until - now)
  const expired = leftMs <= 0

  return (
    <div className="sv-agent-box" data-expired={expired || undefined}>
      {expired ? (
        <>
          <p className="sv-m-error" role="status">This line for <strong>{slot.server}</strong> has expired.</p>
          <div className="sv-m-actions">
            <Button kind="main" size="md" onClick={() => onNewLine(slot.server)}>New line</Button>
            <Button kind="quiet" size="sm" onClick={onClose}>Cancel</Button>
          </div>
        </>
      ) : (
        <>
          <p className="sv-code-label">Run this line on <strong>{slot.server}</strong>:</p>
          <div className="sv-code-row">
            <pre className="sv-code-pre" tabIndex={0}><code ref={codeRef}>{slot.code.line}</code></pre>
            <Button
              kind="main"
              size="md"
              className="sv-copy-btn"
              onClick={async () => {
                const res = await copyInstallLine(slot.code!.line, codeRef.current)
                setCopyState(res)
              }}
            >
              {copyState === "copied" ? "Copied" : copyState === "selected" ? "Selected" : "Copy"}
            </Button>
          </div>
          <p className="sv-code-countdown">Works for {formatCountdown(leftMs)}.</p>
          <p className="sv-code-note">Works once. Needs Bun, and must not run as root.</p>
          {copyState === "selected" && (
            <p className="sv-m-meta" role="status">Line selected — copy it from your browser.</p>
          )}
          <div className="sv-m-actions">
            <Button kind="quiet" size="sm" onClick={() => onNewLine(slot.server)}>New line</Button>
            <Button kind="quiet" size="sm" onClick={onClose}>Close</Button>
          </div>
        </>
      )}
    </div>
  )
}

export function Servers({ live: propLive, tasks: propTasks, own: propOwn, now: propNow, joins: propJoins, initialCode, onBack, onGo }: ServersProps) {
  const liveStore = useLiveSlice(s => ({
    state: s.state,
    me: s.me,
    wrong: s.wrong,
    project: s.project,
    quest: s.quest,
    user: s.user,
    leader: s.leader,
    routine: s.routine,
    server: s.server,
    habit: s.habit,
    message: s.message,
    settings: s.settings,
  }))
  const tasksStore = useAllTasks()
  const live = propLive ?? liveStore
  const liveOwn = useOwn()
  const ownUse = propOwn === undefined ? liveOwn : propOwn
  const tasks = propTasks ?? tasksStore
  const now = useClock(propNow)
  const tone = useArtTone()
  const nav = onGo ?? go

  const connStateRef = useRef(liveStore.state)
  connStateRef.current = liveStore.state

  // Subscribe to live server & container telemetry only while this page is mounted and visible.
  useEffect(() => {
    if (propLive || typeof document === "undefined") return
    const send = (on: boolean) => {
      if (connStateRef.current === "open") order("watch.servers", { on })
    }
    const sync = () => send(!document.hidden)
    sync()
    const offHello = onHello(() => {
      if (!document.hidden) order("watch.servers", { on: true })
    })
    document.addEventListener("visibilitychange", sync)
    return () => {
      offHello()
      document.removeEventListener("visibilitychange", sync)
      send(false)
    }
  }, [propLive])

  const owner = isOwner(live.me)
  const [adding, setAdding] = useState(() => !!initialCode)
  const [tab, setTab] = useState<"servers" | "orders">("servers")
  const [codeSlot, setCodeSlot] = useState<CodeSlot | undefined>(() =>
    initialCode
      ? {
          server: initialCode.server,
          baselineJoined: 0,
          target: "add",
          code: initialCode.joined ? undefined : { server: initialCode.server, line: initialCode.line, until: initialCode.until },
          loading: false,
          joined: initialCode.joined,
        }
      : undefined,
  )
  const [joins, setJoins] = useState<AgentJoinEntry[] | undefined>(propJoins)
  const [joinsLoading, setJoinsLoading] = useState(false)
  const [joinsOpen, setJoinsOpen] = useState(() => propJoins !== undefined)
  const serversRef = useRef(live.server)
  serversRef.current = live.server

  useEffect(() => {
    if (propJoins !== undefined) setJoins(propJoins)
  }, [propJoins])

  useEffect(() => {
    if (!owner) return
    return onAgent(reply => {
      if (reply.agentCode) {
        const ac = reply.agentCode
        setCodeSlot(cur => {
          const baseline = cur && cur.server === ac.server
            ? cur.baselineJoined
            : (serversRef.current.find(s => s.id === ac.server)?.agent?.joined ?? 0)
          const target = cur && cur.server === ac.server ? cur.target : "add"
          return { server: ac.server, baselineJoined: baseline, target, code: ac, loading: false }
        })
      }
      if (reply.agents) {
        setJoins(reply.agents)
        setJoinsLoading(false)
      }
    })
  }, [owner])

  useEffect(() => {
    if (!live.wrong) return
    setCodeSlot(cur => (cur?.loading ? { ...cur, loading: false, error: live.wrong } : cur))
    setJoinsLoading(false)
  }, [live.wrong])

  const joinedServer = codeSlot ? live.server.find(s => s.id === codeSlot.server) : undefined
  const codeJoined = Boolean(
    codeSlot && (
      codeSlot.joined
      || (joinedServer?.agent && (
        joinedServer.agent.connected
        || (joinedServer.agent.joined > 0 && joinedServer.agent.joined > codeSlot.baselineJoined)
      ))
    ),
  )

  // Drop the one-time code from memory as soon as the machine joins, and refresh the join log if open.
  useEffect(() => {
    if (!codeJoined) return
    setCodeSlot(cur => (cur && (cur.code || !cur.joined) ? { ...cur, code: undefined, loading: false, joined: true } : cur))
    if (joinsOpen && owner) order("agent.list", {})
  }, [codeJoined, joinsOpen, owner])

  const requestAgentCode = (serverName: string, target: "add" | "card") => {
    const existing = live.server.find(s => s.id === serverName)
    const baselineJoined = existing?.agent?.joined ?? 0
    setCodeSlot({ server: serverName, baselineJoined, target, loading: true })
    if (!order("agent.code", { server: serverName })) {
      setCodeSlot(cur => (cur && cur.server === serverName ? { ...cur, loading: false, error: "Ichor is not connected right now." } : cur))
    }
  }

  const requestJoins = () => {
    if (!owner) return
    setJoinsLoading(true)
    if (!order("agent.list", {})) setJoinsLoading(false)
  }

  const byName = (a: Server, b: Server) => a.id.localeCompare(b.id)
  // Rented machines follow the owned group after a divider, and the ones that sleep come last.
  const rented = useMemo(() => live.server.filter(s => s.rented).sort((a, b) => rentRank(a) - rentRank(b) || byName(a, b)), [live.server])

  const allAgents = useMemo(() => liveCounts({ ...live, task: tasks }, tasks, now).all.agents, [live, tasks, now])
  const agentsByServer = useMemo(() => {
    const map = new Map<string, AgentEntry[]>()
    for (const a of allAgents) {
      if (!a.server) continue
      let list = map.get(a.server)
      if (!list) map.set(a.server, list = [])
      list.push(a)
    }
    return map
  }, [allAgents])

  const testsOn = useMemo(() => testsByServer(live.quest, live.project), [live.quest, live.project])
  // Rank by the same work shown on each card. Keep names stable within a group.
  const own = useMemo(() => {
    const rank = (s: Server) => {
      if (!s.on) return 3
      if (!s.load?.online) return 2
      return agentsByServer.has(s.id) || testsOn.get(s.id)?.length || s.other ? 0 : 1
    }
    return live.server.filter(s => !s.rented).sort((a, b) => rank(a) - rank(b) || byName(a, b))
  }, [live.server, agentsByServer, testsOn])
  const tests = [...testsOn.values()].reduce((n, l) => n + l.length, 0)

  const settings = live.settings.find(s => s.id === "main")
  const awayOwn = own.filter(s => s.on && s.load && !s.load.online)
  const awakeAll = live.server.filter(s => s.on && s.load?.online && (!s.rented || s.rented.state === "awake"))
  const connected = live.server.filter(s => s.agent?.connected).length
  const awakeWorkers = awakeAll.filter(workerRole)
  const totalFreeGb = awakeWorkers.reduce((n, s) => n + (s.load?.freeGb ?? 0), 0)
  const otherAgents = live.server.reduce((n, s) => n + (s.other ?? 0), 0)
  const spentToday = settings?.rent_state?.day_usd ?? 0

  return (
    <div className="sv-page" data-servers="true">
      <style>{serversCss}</style>
      {/* Short calm head (<= 64px on desktop) */}
      <header className="sv-head">
        <div className="sv-head-left">
          <Button
            kind="quiet"
            size="sm"
            className="sv-back-phone"
            aria-label="Back to the menu"
            icon={<ArtIcon name="back" size={14} tone={tone} />}
            onClick={() => (onBack ? onBack() : nav("menu"))}
          >
            Menu
          </Button>
          <h1 className="sv-head-title">Servers</h1>
        </div>
        {owner && <Button
          kind="main"
          size="sm"
          icon={<ArtIcon name="plus" size={14} tone="dark" />}
          onClick={() => {
            setAdding(v => {
              if (v && codeSlot?.target === "add") setCodeSlot(undefined)
              return !v
            })
          }}
        >
          {adding ? "Cancel" : "Add server"}
        </Button>}
      </header>

      <div className="sv-body">
        {/* One line of numbers without boxes */}
        <p className="sv-line">
          <span><strong>{awakeAll.length}/{live.server.length}</strong> awake</span>
          {owner && <span><strong>{connected}</strong> {connected === 1 ? "agent" : "agents"} connected</span>}
          <span><strong>{allAgents.length}</strong> active {allAgents.length === 1 ? "thread" : "threads"}</span>
          {tests > 0 && <span><strong>{tests}</strong> {tests === 1 ? "test" : "tests"}</span>}
          {otherAgents > 0 && <span><strong>{otherAgents}</strong> other work</span>}
          {awakeWorkers.length > 0 && <span><strong>{totalFreeGb.toFixed(0)} GB</strong> free on workers</span>}
          {settings?.rent_state && <span><strong>{money(spentToday)}</strong> today</span>}
          {awayOwn.length > 0 && <span className="sv-line-bad">{awayOwn.map(s => s.id).join(", ")} away</span>}
        </p>

        <Tabs
          label="Servers and orders"
          value={tab}
          onChange={id => setTab(id as typeof tab)}
          items={[{ id: "servers", label: "Servers" }, { id: "orders", label: "Orders of today" }]}
        />

        {tab === "orders" && <OrdersToday orders={buildTodayOrders(live, tasks, now)} onGo={nav} />}
        {tab === "servers" && <div className="sv-main">
            {/* Add a server inline panel (Escape closes form without leaving Servers) */}
            {adding && owner && (
              <div
                className="sv-form-box"
                onKeyDown={e => {
                  if (e.key === "Escape") {
                    e.preventDefault()
                    e.stopPropagation()
                    setAdding(false)
                    if (codeSlot?.target === "add") setCodeSlot(undefined)
                  }
                }}
              >
                <span className="sv-sec-title">Add a server</span>
                <p className="sv-m-meta">Ichor installs the agent automatically over SSH. Use a non-root account with Bun.</p>
                <form
                  className="sv-ssh-form"
                  onSubmit={e => {
                    e.preventDefault()
                    const form = new FormData(e.currentTarget)
                    const id = String(form.get("sshId")).trim().toLowerCase()
                    const ssh = String(form.get("ssh")).trim()
                    if (id && order("server", { id, ssh: ssh || id, on: true })) {
                      feel("send")
                      setAdding(false)
                    }
                  }}
                >
                  <div className="sv-form-grid">
                    <label className="sv-field">
                      Short name
                      <input
                        className="sv-input"
                        name="sshId"
                        autoFocus
                        required
                        pattern="[a-z0-9][a-z0-9\-]*"
                        maxLength={40}
                        placeholder="delta"
                        autoCapitalize="none"
                        autoComplete="off"
                        spellCheck={false}
                      />
                    </label>
                    <label className="sv-field">
                      SSH name (if different)
                      <input
                        className="sv-input"
                        name="ssh"
                        pattern="[\w.@:\/\-]+"
                        placeholder="me@delta"
                        autoCapitalize="none"
                        autoComplete="off"
                        spellCheck={false}
                      />
                    </label>
                  </div>
                  <div className="sv-m-actions">
                    <Button type="submit" kind="main">Add server</Button>
                  </div>
                </form>

                <details className="sv-ssh-fold" open={codeSlot?.target === "add" || undefined}>
                  <summary className="fold-sum"><Icon name="down" size={14} />Pair without SSH</summary>
                  <form
                    className="sv-agent-form"
                    onSubmit={e => {
                      e.preventDefault()
                      const form = new FormData(e.currentTarget)
                      const id = String(form.get("id")).trim().toLowerCase()
                      if (!id) return
                      feel("send")
                      requestAgentCode(id, "add")
                    }}
                  >
                    <label className="sv-field">
                      Server name
                      <input
                        className="sv-input"
                        name="id"
                        required
                        pattern="[a-z0-9][a-z0-9\-]*"
                        maxLength={40}
                        placeholder="gamma"
                        defaultValue={codeSlot?.target === "add" ? codeSlot.server : ""}
                        autoCapitalize="none"
                        autoComplete="off"
                        spellCheck={false}
                      />
                    </label>
                    <div className="sv-m-actions">
                      <Button type="submit" kind="quiet" loading={codeSlot?.target === "add" && codeSlot.loading}>
                        Get pairing command
                      </Button>
                      <Button
                        kind="quiet"
                        onClick={() => {
                          setAdding(false)
                          if (codeSlot?.target === "add") setCodeSlot(undefined)
                        }}
                      >
                        Cancel
                      </Button>
                    </div>
                  </form>

                  {codeSlot?.target === "add" && (
                    <AgentInstallBox
                      slot={codeSlot}
                      joined={codeJoined}
                      now={now}
                      onNewLine={srv => requestAgentCode(srv, "add")}
                      onClose={() => {
                        setCodeSlot(undefined)
                        setAdding(false)
                      }}
                    />
                  )}
                </details>
              </div>
            )}

            {/* ALL MACHINES, OWN AND RENTED */}
            <section className="sv-sec" aria-label="All servers">
              <div className="sv-sec-head">
                <span className="sv-sec-title">
                  <ArtIcon name="server" size={14} tone={tone} />
                  <span>Machines ({own.length + rented.length})</span>
                </span>
              </div>

              {own.length + rented.length === 0 && (
                <p style={{ fontSize: "var(--size-3)", color: "var(--dim)" }}>
                  {owner ? "No server of your own yet. Work waits until you add one, or turn on renting below." : "No server yet. Work waits until the owner adds one."}
                </p>
              )}
              <div className="sv-machines">
                {own.map(s => (
                  <ForgeCard
                    key={s.id}
                    s={s}
                    live={live}
                    tasks={tasks}
                    agents={agentsByServer.get(s.id) ?? []}
                    tests={testsOn.get(s.id)}
                    now={now}
                    codeSlot={codeSlot?.target === "card" && codeSlot.server === s.id ? codeSlot : undefined}
                    codeJoined={codeSlot?.target === "card" && codeSlot.server === s.id ? codeJoined : false}
                    onInstallAgent={() => requestAgentCode(s.id, "card")}
                    onCloseCode={() => setCodeSlot(undefined)}
                    onRevokeAgent={() => {
                      order("agent.revoke", { server: s.id })
                      if (joinsOpen) setTimeout(() => order("agent.list", {}), 120)
                    }}
                    onOpenAgent={a => nav(a.href)}
                  />
                ))}
                <OwnServerCard own={ownUse} now={now} />
                {own.length > 0 && rented.length > 0 && (
                  <div className="sv-machine-divider" aria-hidden="true" />
                )}
                {rented.map(s => (
                  <ForgeCard
                    key={s.id}
                    s={s}
                    live={live}
                    tasks={tasks}
                    agents={agentsByServer.get(s.id) ?? []}
                    tests={testsOn.get(s.id)}
                    now={now}
                    onOpenAgent={a => nav(a.href)}
                  />
                ))}
              </div>
            </section>

            {/* RENTING: MONEY AND THE SWITCH */}
            {owner && <RentSection settings={settings} live={live} />}

            {/* FOLDED: WHO JOINED WITH THE ICHOR AGENT */}
            {owner && (
              <details
                className="sv-joins-fold"
                open={joinsOpen || undefined}
                onToggle={e => {
                  const open = e.currentTarget.open
                  setJoinsOpen(open)
                  if (open && propJoins === undefined) requestJoins()
                }}
              >
                <summary className="fold-sum">
                  <Icon name="down" size={14} />
                  <span>Who joined</span>
                  {joins && <span className="sv-joins-count">{joins.length}</span>}
                </summary>
                <div className="sv-joins-body">
                  {joinsLoading && !joins && <p className="sv-m-meta" role="status">Loading join history…</p>}
                  {!joinsLoading && joins && joins.length === 0 && (
                    <p className="sv-m-meta">No machine has joined with the Ichor agent yet.</p>
                  )}
                  {joins && joins.length > 0 && (
                    <ul className="sv-joins-list">
                      {joins.map((j, i) => (
                        <li key={`${j.server}-${j.at}-${i}`} className="sv-join-row">
                          <div className="sv-join-top">
                            <strong>{j.server}</strong>
                            <time dateTime={new Date(j.at).toISOString()}>{day(j.at)}, {clock(j.at)}</time>
                          </div>
                          <p className="sv-join-meta">
                            <span>{j.via === "rented" ? "Rented machine" : j.via === "automatic" ? "Automatic" : "Owner"}</span>
                            {j.host && <><span>·</span><span>{j.host}</span></>}
                            {j.from && j.from !== j.host && <><span>·</span><span>{j.from}</span></>}
                            {j.revoked !== undefined && (
                              <><span>·</span><span className="sv-join-revoked">Key taken back {day(j.revoked)}, {clock(j.revoked)}</span></>
                            )}
                          </p>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </details>
            )}
        </div>}
      </div>
    </div>
  )
}

/** Awake first, then what is being made, then what sleeps. */
const rentRank = (s: Server) => s.rented?.state === "awake" ? 0 : s.rented?.state === "asleep" ? 2 : 1
/** So many show on a card before the rest is folded. */
const SHOWN = 6

function ForgeCard({
  s,
  live,
  tasks,
  agents,
  tests = [],
  now,
  codeSlot,
  codeJoined,
  onInstallAgent,
  onCloseCode,
  onRevokeAgent,
  onOpenAgent,
}: {
  s: Server
  live: ServersLive
  tasks: readonly Task[]
  agents: AgentEntry[]
  tests?: MachineTest[]
  now: number
  codeSlot?: CodeSlot
  codeJoined?: boolean
  onInstallAgent?: () => void
  onCloseCode?: () => void
  onRevokeAgent?: () => void
  onOpenAgent: (a: { href: string }) => void
}) {
  const tone = useArtTone()
  const [expandAgents, setExpandAgents] = useState(false)
  const sg = useMemo(
    () => serverGlance(s, {
      quests: live.quest,
      tasks,
      projects: live.project,
      leaders: live.leader,
      routines: live.routine,
      now,
    }),
    [s, live.quest, tasks, live.project, live.leader, live.routine, now],
  )
  const l = s.load
  const r = s.rented
  const up = !!(l?.online && (!r || r.state === "awake"))
  const away = !!(s.on && !r && ((l && !l.online) || (s.agent?.only && !s.agent.connected)))
  const owner = isOwner(live.me), other = s.other ?? 0
  const turns = up ? agents.length + tests.length + other : 0
  const work = [
    ...tests.map(t => ({ key: t.key, who: "Test", angel: false, being: "Tester", wearer: t.key, level: 1, at: t.project, does: t.does, here: undefined as string | undefined, since: t.since, href: t.href })),
    ...agents.map(a => ({ key: a.key, who: a.who, angel: a.kind === "judge", being: a.sigil ?? a.who, wearer: a.wearer, level: a.level ?? 1, at: a.projectName, does: a.does, here: a.here, since: a.since, href: a.href })),
  ]
  const shown = expandAgents ? work : work.slice(0, SHOWN)

  const workParts: string[] = []
  if (up && agents.length > 0) workParts.push(`${agents.length} ${agents.length === 1 ? "thread" : "threads"}`)
  if (up && tests.length > 0) workParts.push(testsLabel(tests.length))
  if (up && other > 0) workParts.push(`${other} other work`)
  const stateLabel =
    away ? "Away"
    : workParts.length > 0 ? workParts.join(" · ")
    : sg.state

  const cpuRatio = up && l ? l.load1 / Math.max(1, l.cores) : 0
  const memRatio = up && l ? 1 - l.freeGb / Math.max(1, l.totalGb) : 0
  const diskLow = up && l?.diskGb !== undefined && l.diskGb < 10
  const cleanSsh = visibleSsh(s.ssh)
  const hasAgentKey = Boolean(s.agent && (s.agent.joined > 0 || s.agent.connected))
  const agentOnlyAway = Boolean(owner && s.agent?.only && !s.agent.connected)
  const rentedFor = r && live.project.find(p => p.id === r.project)?.name
  const sshLabel = !owner
    ? (r ? "Rented" : undefined)
    : r
      ? `Agent 37${rentedFor ? ` · for ${rentedFor}` : ""}`
      : s.agent?.only
        ? (hasAgentKey ? "Ichor agent" : undefined)
        : cleanSsh
          ? `ssh ${cleanSsh}`
          : s.ssh === null
            ? "This machine"
            : undefined
  const agentLine = owner ? agentStatusText(s, now) : undefined
  const showInstall = owner && !r && !hasAgentKey && (s.agent?.only || s.agent?.revoked || s.agent?.why || (!cleanSsh && s.ssh !== null))
  const showRevoke = owner && !r && hasAgentKey

  return (
    <article
      className="sv-machine machine"
      data-down={(!up || !s.on) && !away ? "true" : undefined}
      data-away={away ? "true" : undefined}
      data-busy={turns > 0 ? "true" : undefined}
    >
      <div className="sv-mhead">
        <div className="sv-mhead-left">
          <h3 className="sv-mname">
            {up && turns > 0 && <span className="sv-live-dot" aria-hidden="true" />}
            <span>{s.id}</span>
          </h3>
          {s.only === "gods" && <span className="sv-own-sub">Gods and Angels only</span>}
          {sshLabel && <span className="sv-mssh">{sshLabel}</span>}
        </div>
        <span
          className="sv-mstate"
          data-live={up && turns > 0 ? "true" : undefined}
          data-away={away ? "true" : undefined}
        >
          {stateLabel}
        </span>
      </div>

      {/* Ichor agent status, note, and agent-only reachability warning */}
      {agentLine && (
        <p className="sv-agent-line" data-connected={s.agent?.connected ? "true" : undefined}>
          {agentLine}
        </p>
      )}
      {owner && s.agent?.why && <p className="sv-agent-why">{s.agent.why}</p>}
      {agentOnlyAway && (
        <p className="sv-m-error">
          {hasAgentKey
            ? "Ichor cannot reach this server while the agent is away."
            : "Ichor cannot reach this server until the agent is installed again."}
        </p>
      )}

      {/* Two meters (CPU + Memory) + quiet disk readout */}
      {up && l && (
        <div className="sv-meters">
          <Meter
            label={`CPU · ${l.load1.toFixed(1)} / ${l.cores}`}
            value={cpuRatio}
            tone={cpuRatio > 0.85 ? "run" : "calm"}
            size="sm"
            showPercent
          />
          <Meter
            label={`Memory · ${l.freeGb.toFixed(0)} GB free`}
            value={memRatio}
            tone={memRatio > 0.85 ? "run" : "calm"}
            size="sm"
            showPercent
          />
          {l.diskGb !== undefined && (
            <div className="sv-disk-row">
              <span>Disk</span>
              <span className="sv-disk-val" data-hot={diskLow || undefined}>
                {l.diskGb.toFixed(0)} GB free{diskLow ? " · Low" : ""}
              </span>
            </div>
          )}
        </div>
      )}

      {/* Fault shown ONCE right here on the broken machine */}
      {l?.error && !r && !agentOnlyAway && <p className="sv-m-error">{l.error}</p>}
      {r?.why && <p className="sv-m-error">{r.why}</p>}
      {s.ill && s.on && <p className="sv-m-meta">It gets no new work now: {Object.values(s.ill)[0]!.why} Ichor tries it again by itself.</p>}
      {s.quiet && up && !r && <p className="sv-m-meta">Not live now: Ichor looks every few seconds instead. {s.quiet}</p>}
      {r?.used && <p className="sv-m-meta"><Usage r={r} /></p>}
      {r && (
        <p className="sv-m-meta">
          Made {span(now - r.made)} ago
          {r.state === "asleep" && r.idle_since ? ` · asleep ${span(now - r.idle_since)}` : ""}
        </p>
      )}

      {/* Agents as sculptural beings with what they do and since when */}
      {work.length > 0 && (
        <div className="sv-m-agents">
          <span className="sv-m-agents-head">
            {up ? `At work (${work.length})` : `Last assigned (${work.length})`}
          </span>
          {shown.map(a => (
            <button
              key={a.key}
              type="button"
              className="sv-m-agent"
              onClick={() => {
                feel("open")
                onOpenAgent(a)
              }}
            >
              <span
                className="sv-being"
                aria-hidden="true"
                >{a.angel
                  ? <SigilFrame kind="angel" judgeState={up ? "fighting" : "waiting"} size={26} />
                  : <BeingArt being={a.being} wearer={a.wearer} level={a.level} state={up ? "working" : "resting"} theme={tone === "light" ? "light" : "dark"} size={26} />}</span>
              <span className="sv-m-agent-body">
                <span className="sv-m-agent-who">{a.who} · {a.at}</span>
                <span className="sv-m-agent-does">{a.does}</span>
                {a.here && <span className="sv-m-agent-here">{a.here}</span>}
              </span>
              <span className="sv-m-agent-time">{formatSince(a.since, now)}</span>
            </button>
          ))}
          {work.length > SHOWN && (
            <Button kind="quiet" size="sm" onClick={() => setExpandAgents(v => !v)}>
              {expandAgents ? "Show fewer" : `+ ${work.length - SHOWN} more`}
            </Button>
          )}
        </div>
      )}

      {r && up && turns === 0 && <p className="sv-m-meta">Nothing runs here right now.</p>}

      {other > 0 && <p className="sv-m-meta">{other} {other === 1 ? "agent" : "agents"} of other work {other === 1 ? "runs" : "run"} here too.</p>}

      {codeSlot && onInstallAgent && onCloseCode && (
        <AgentInstallBox
          slot={codeSlot}
          joined={!!codeJoined}
          now={now}
          onNewLine={() => onInstallAgent()}
          onClose={onCloseCode}
        />
      )}

      {r && r.state === "asleep" ? <p className="sv-m-meta">Costs nothing now. It wakes by itself when work waits.</p> : <div className="sv-m-actions">
        <Button
          kind={away ? "you" : "quiet"}
          size="sm"
          tip={s.on ? "Nothing new starts here. Who works here now goes on." : "New work may start here again."}
          asksFirst={!owner && s.on}
          confirmLabel={other > 0 ? `Pause? ${other} other ${other === 1 ? "agent works" : "agents work"} here` : "Pause for everybody?"}
          onClick={() => order("server", { id: s.id, on: !s.on })}
        >
          {s.on ? (away ? `Pause ${s.id}` : "Pause") : "Use again"}
        </Button>
        {showInstall && onInstallAgent && (
          <Button
            kind="quiet"
            size="sm"
            onClick={onInstallAgent}
          >
            {s.agent?.only || s.agent?.revoked ? "Pair again" : "Pair without SSH"}
          </Button>
        )}
        {showRevoke && onRevokeAgent && (
          <Button
            kind="quiet"
            size="sm"
            asksFirst
            confirmLabel={`Take ${s.id}’s key back?`}
            onClick={onRevokeAgent}
          >
            Take the key back
          </Button>
        )}
        {owner && !r && (
          <Button
            kind="quiet"
            size="sm"
            asksFirst
            confirmLabel={`Remove ${s.id}?`}
            onClick={() => order("server.gone", { id: s.id })}
          >
            Remove
          </Button>
        )}
      </div>}
    </article>
  )
}

function RentSection({ settings, live }: { settings?: Settings; live: ServersLive }) {
  const tone = useArtTone()
  const rent = settings?.rent
  const state = settings?.rent_state
  return (
    <section className="sv-rent rent" aria-label="Renting">
      <div className="sv-sec-head">
        <span className="sv-sec-title">
          <ArtIcon name="rent-cloud" size={14} tone={tone} />
          <span>Renting</span>
        </span>
      </div>

      {state?.halted ? (
        <div className="sv-halted">
          <span><strong>Renting is stopped.</strong> No machine will be rented until you resume it.</span>
          <Button kind="you" size="sm" onClick={() => order("rent.go")}>Start renting again</Button>
        </div>
      ) : (
        <p style={{ fontSize: "var(--size-2)", color: "var(--dim)", lineHeight: 1.45 }}>
          {rent?.on
            ? "Rents Agent 37 machines automatically when your own are full, and sleeps them when idle."
            : "Renting is off. Work waits when your own machines are full."}
        </p>
      )}

      {state?.why && !state.halted && <p className="sv-m-error">{state.why}</p>}
      {live.project.filter(p => !p.archived).flatMap(p => [settings?.rents?.[p.id]?.state?.why, settings?.rents?.[p.id]?.key?.why].filter(Boolean).map(w => <p key={`${p.id} ${w}`} className="sv-m-error">{p.name}: {w}</p>))}

      <label className="sv-rent-toggle switch">
        <span>Rent machines when yours are full</span>
        <input
          type="checkbox"
          role="switch"
          checked={!!rent?.on}
          onChange={e => {
            feel("switch")
            order("rent", { on: e.target.checked })
          }}
        />
      </label>

      {state && (
        <div className="sv-spend-line">
          <span>Balance <strong>{money(state.balance_usd)}</strong></span>
          <span>Today <strong>{money(state.day_usd)}</strong>{rent?.day_usd !== undefined ? ` / ${money(rent.day_usd)}` : ""}</span>
          <span>Month <strong>{money(state.month_usd)}</strong>{rent?.month_usd !== undefined ? ` / ${money(rent.month_usd)}` : ""}</span>
        </div>
      )}

      <div className="sv-m-actions">
        <Button
          kind="quiet"
          size="md"
          asksFirst
          confirmLabel="Yes, stop all work on rented machines"
          icon={<ArtIcon name="stop" size={14} tone={tone} />}
          onClick={() => order("rent.stop")}
        >
          Stop and sleep all
        </Button>
      </div>

      <div className="sv-m-actions"><a className="gk-btn" data-kind="quiet" href="#settings/rent"><span className="gk-btn-label">Size, limits and money</span></a></div>
    </section>
  )
}
