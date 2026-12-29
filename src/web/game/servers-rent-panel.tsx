/** Automatic rentals have one account switch. Only the original protected disk can offer recovery. */
import { useEffect, useState } from "react"
import type { KeysThere } from "../../about.ts"
import { hourly, TYPES } from "../../rent-sizes.ts"
import { isOwner } from "../../rights.ts"
import { allowed } from "../../server-role.ts"
import type { Server } from "../../types.ts"
import { Icon } from "../icons.tsx"
import { change, type State } from "../live.ts"
import { RentControls } from "../settings/rent-controls.tsx"
import { price, WorkspaceKeys } from "../settings/rent-parts.tsx"
import { injectStyleOnce } from "../style-once.ts"
import { money } from "../ui.tsx"
import { Button } from "./kit.tsx"
import panelCss from "./servers-rent-panel.css" with { type: "text" }

injectStyleOnce("servers-rent-panel", panelCss)

export type ServersRentPanelLive = Pick<State, "state" | "me" | "project" | "server" | "settings">
type Offer = NonNullable<Server["rentalRecovery"]>
const operator = (live: ServersRentPanelLive) => !!live.me && !("trying" in live.me && live.me.trying) && isOwner(live.me)
const keys: [keyof KeysThere, string][] = [
  ["rent", "Agent 37"], ["github", "GitHub"], ["models", "Models"], ["store", "TerraScale"],
  ["signin", "Sign-in"], ["speech", "Speech"],
]

/** Provider failures can contain command output, service credentials or paths. Only fixed messages reach this page. */
function problem(why: string) {
  if (/past due/i.test(why)) return "Payment is overdue at Agent 37."
  if (/balance|wallet/i.test(why)) return "The Agent 37 balance is too low."
  if (/memory|capacity/i.test(why)) return "Waiting for free capacity at Agent 37."
  if (/limit|budget/i.test(why)) return "Spending limit reached."
  if (/github|repository/i.test(why)) return "Check GitHub access."
  if (/key|credential/i.test(why)) return "Check service access."
  if (/changed|no longer|match/i.test(why)) return "This machine changed. Check its status again."
  return "Check Agent 37 before trying again."
}

/** Read presence only, and only when the operator opens this section. */
function Connections() {
  const [status, setStatus] = useState<KeysThere | null>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void fetch("/about/keys", { signal: controller.signal, cache: "no-store" }).then(async response => {
      if (!response.ok) throw new Error()
      const data = await response.json()
      if (!keys.every(([key]) => typeof data?.[key] === "boolean")) throw new Error()
      if (!controller.signal.aborted) setStatus(data)
    }).catch(() => { if (!controller.signal.aborted) setStatus(null) })
    return () => controller.abort()
  }, [attempt])
  if (status === null) return <div className="srp-line">
    <span role="status">Service status unavailable.</span>
    <Button size="sm" onClick={() => { setStatus(undefined); setAttempt(n => n + 1) }}>Try again</Button>
  </div>
  if (!status) return <p role="status">Checking service keys…</p>
  return <ul className="srp-services" aria-label="Service keys">
    {keys.map(([key, label]) => <li key={key}>{label} <strong>{status[key] ? "Set" : "Missing"}</strong></li>)}
  </ul>
}

function AccountAction({ stopped }: { stopped: boolean }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  async function submit() {
    if (busy) return
    setError("")
    setBusy(true)
    const answer = stopped ? await change("rent.go") : await change("rent.stop", {}, 100_000)
    setBusy(false)
    if (!answer.ok) setError(answer.offline ? "No confirmation. Check rental status before retrying." : problem(answer.why))
  }
  return <>
    <Button size="sm" loading={busy} asksFirst kind={stopped ? "quiet" : "danger"}
      confirmLabel={stopped ? "Resume spending?" : "Stop all rented work?"} onClick={submit}>
      {stopped ? "Resume" : "Stop"}
    </Button>
    {error && <p className="sv-m-error" role="alert">{error}</p>}
  </>
}

export function ServersRentPanel({ live }: { live: ServersRentPanelLive }) {
  const [open, setOpen] = useState(false)
  if (!operator(live)) return null
  const main = live.settings.find(s => s.id === "main")
  if (!main?.rent) return null
  const rent = main.rent, state = main.rent_state, stopped = !!state?.halted
  const online = live.state === "open"
  const projects = live.project.filter(p => !p.archived && main.rents?.[p.id])
  const issues = projects.filter(p => main.rents?.[p.id]?.key?.why || main.rents?.[p.id]?.state?.why)
  return <section className="srp-panel" aria-label="Automatic rentals" data-servers-rent-panel="true">
    <div className="srp-head">
      <div className="srp-summary">
        <h2>Agent 37 <span>{!online ? "Offline" : stopped ? "Stopped" : rent.on ? "Automatic" : "Off"}</span></h2>
        {state && <div className="srp-costs">
          <span>Today <strong>{money(state.day_usd)}</strong> / {money(rent.all_day_usd ?? rent.day_usd)}</span>
          <span>Month <strong>{money(state.month_usd)}</strong> / {money(rent.all_month_usd ?? rent.month_usd)}</span>
        </div>}
      </div>
      {online && rent.on && <AccountAction key={live.me!.id + ":" + stopped} stopped={stopped} />}
    </div>
    {online && !stopped && state?.why && <p className="sv-m-error" role="status">{problem(state.why)}</p>}
    {online && !stopped && issues.map(p => {
      const entry = main.rents![p.id]!
      return <p key={p.id} className="sv-m-error">{p.name} · {problem(entry.key?.why || entry.state!.why!)}</p>
    })}
    <details onToggle={e => setOpen(e.currentTarget.open)}>
      <summary><Icon name="down" size={14} />Usage &amp; connections</summary>
      <div className="srp-body">
        <p>Wallet <strong>{money(state?.balance_usd)}</strong> · Disk charges continue during sleep.</p>
        {projects.map(p => {
          const entry = main.rents![p.id]!
          return <div className="srp-line" key={p.id}>
            <strong>{p.name}</strong>
            <span>{entry.key?.own ? "Own key" : "Shared key"}{entry.state ? ` · ${money(entry.state.day_usd)} today · ${money(entry.state.month_usd)} this month` : ""}</span>
          </div>
        })}
        {open && online && <Connections />}
        {open && <WorkspaceKeys key={live.me!.id} projects={live.project.filter(p => !p.archived)} />}
      </div>
    </details>
  </section>
}

function RecoverDisk({ id, offer, rate }: { id: string; offer: Offer; rate: string }) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const backup = offer.mode === "backup"
  async function recover() {
    if (pending) return
    setPending(true)
    setError("")
    const answer = await change("rent.wake", { id, mode: offer.mode, revision: offer.revision }, 30_000)
    if (!answer.ok) {
      setPending(false)
      setError(answer.offline ? "No confirmation. Check the machine before retrying." : problem(answer.why))
    }
  }
  return <div className="srp-recovery">
    <p>{backup ? "Retry the failed backup, then sleep." : "Check parked work for up to 10 minutes."}</p>
    <div className="srp-line">
      <span>{rate}/h awake</span>
      <Button size="sm" kind="you" asksFirst loading={pending} confirmLabel={`Confirm ${rate}/h`} onClick={recover}>
        {pending ? "Requested" : backup ? "Retry backup" : "Inspect disk"}
      </Button>
    </div>
    {error && <p className="sv-m-error" role="alert">{error}</p>}
  </div>
}

/** This is part of the machine card. Ordinary sleepers have no manual start action. */
export function RentalStatus({ live, server }: { live: ServersRentPanelLive; server: Server }) {
  const r = server.rented
  if (!operator(live) || !r) return null
  const offer = server.rentalRecovery
  const main = live.settings.find(s => s.id === "main")
  const asleep = r.state === "asleep"
  const size = r.size && TYPES.includes(r.size.type ?? "default") &&
    [r.size.cpu, r.size.memory_gb, r.size.disk_gb].every(n => Number.isFinite(n) && n > 0) ? r.size : undefined
  const workspace = r.project ? main?.rents?.[r.project] : undefined
  const balance = r.key ? workspace?.state?.balance_usd : main?.rent_state?.balance_usd
  const eligible = asleep && !server.on && live.state === "open" && !!r.instance && !!r.project && r.project !== "image" &&
    live.project.some(p => p.id === r.project && !p.archived && allowed(p, server)) && main?.rent?.on && !main.rent_state?.halted &&
    (!workspace || (workspace.own?.on !== false && !workspace.state?.limit)) &&
    (balance === undefined || (size && balance >= hourly(size) * 24)) && offer && /^[a-f0-9]{64}$/.test(offer.revision) &&
    (offer.mode === "backup" ? !!r.why : offer.mode === "parked" && !r.why)
  return <>
    {size && <p className="sv-m-meta">{price(hourly(size, asleep))}/h {asleep ? "for disk storage" : "while awake"}</p>}
    {r.state === "awake" && live.state === "open" && live.project.some(p => p.id === r.project && !p.archived) &&
      <RentControls key={live.me!.id + ":" + r.instance} server={server} />}
    {r.recoveryUntil && !server.on && !asleep ? <p className="sv-m-meta">Inspecting parked work. No new jobs.</p> :
      eligible && size && offer ? <RecoverDisk key={live.me!.id + ":" + offer.revision} id={server.id} offer={offer} rate={price(hourly(size))} /> :
      r.why ? <p className="sv-m-error">{asleep ? "Backup incomplete. The original disk is kept." : problem(r.why)}</p> : null}
  </>
}
