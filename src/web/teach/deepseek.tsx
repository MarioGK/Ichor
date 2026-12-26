import { useState } from "react"
import { AGENT_GB, memoryHeadroom } from "../../agent-memory.ts"
import type { DeepSeekWork, OwnerModelList } from "../../deepseek.ts"
import { CATALOG_FRESH_MS, makerOf, MODEL_SPEC_RE, splitModel, type Model, type ModelServer, type ServerCatalog } from "../../model-list.ts"
import { defaultValue } from "../../model-sets.ts"
import { rentedCan } from "../../rent-models.ts"
import { workerRole } from "../../server-role.ts"
import type { Project, Server, TeachRule } from "../../types.ts"
import { Button } from "../game/kit.tsx"
import { useLiveSlice } from "../live.ts"
import { limitFor, type ModelsHook } from "../models.tsx"
import { useNow } from "../ui.tsx"
import { injectStyleOnce } from "../style-once.ts"
import deepseekCss from "./deepseek.css" with { type: "text" }

injectStyleOnce("teach-deepseek", deepseekCss)

type Props = {
  cat: ModelsHook
  p?: Project
  gods: Project[]
  rules: TeachRule[]
  choose?: (id: string, model: string) => void
}

function deep(spec: string) {
  const { provider, id } = splitModel(spec)
  return !!provider && makerOf(provider, id).toLowerCase() === "deepseek"
}

function catalogIssue(read: ServerCatalog | undefined, now: number) {
  if (!read) return "Catalog unread"
  if (!read.ok) return read.why ? "Refresh failed · " + read.why : "Refresh failed"
  if (!read.goodAt) return "Last successful read unknown"
  if (now - read.goodAt >= CATALOG_FRESH_MS) return "Stale catalog"
}

// Match Party placement and serverHeadroom in servers.ts. A listing never reserves a place.
function blocked(s: Server, now: number) {
  if (!s.on) return "Disabled"
  if (!workerRole(s)) return "Gods and Angels only"
  if (s.rented && (s.rented.state !== "awake" || s.rented.drain)) return "Not taking work"
  const l = s.load
  if (!l) return "Status unknown"
  if (!l.online) return "Offline"
  if (now - l.at > 60_000) return "Stale server status"
  if (memoryHeadroom(l) < AGENT_GB || (l.diskGb ?? Infinity) < 8) return "Low memory or disk"
}

// Read the same status as catalog.canRun without registering a wish for a probe.
function rentedIssue(s: Server, key: string) {
  if (!s.rented) return
  if (!rentedCan(key)) return "Unavailable on rented servers"
  const answer = s.rented.answers?.[key]
  if (answer === undefined) return "Not checked yet on this server"
  if (!(answer > 0)) return "Model did not answer on this server"
}

function eligible(s: Server, g: Project) {
  return (!s.rented || s.rented.project === g.id) &&
    (g.rule === "any" || g.servers.includes(s.id) === (g.rule === "only"))
}

const stamp = (at: number) => new Date(at).toLocaleString()

function Evidence({ work }: { work: DeepSeekWork[] }) {
  if (!work.length) return <p>No recorded completion here.</p>
  return <>{work.map((w, i) => <p className="ds-work" key={i}>
    Completed <time dateTime={new Date(w.ended).toISOString()}>{stamp(w.ended)}</time>
    {" · "}{w.elapsedMs / 1000} s · {w.tries} {w.tries === 1 ? "try" : "tries"}
    <code>{w.model}</code>
  </p>)}</>
}

function Choice({ model, row, work, scope, rule, save }: {
  model: Model; row: ModelServer; work: DeepSeekWork[]; scope: Project[]; rule: number; save: (spec: string) => void
}) {
  const [wanted, setWanted] = useState("")
  const rawLevels = row.levels ?? model.levels
  const levels = rawLevels.filter(l => MODEL_SPEC_RE.test(model.key + ":" + l))
  const defaultLevel = row.levels !== undefined ? row.level : model.level
  const proven = work.map(w => splitModel(w.model).level).find(l => l && levels.includes(l))
  const level = levels.includes(wanted) ? wanted : proven ?? splitModel(defaultValue({ ...model, levels, level: defaultLevel })).level
  const spec = levels.length && level ? model.key + ":" + level : model.key
  const allowed = scope.filter(g => [g.models.party, ...(g.allowed?.party ?? [])].some(a =>
    a === spec || (!levels.length && splitModel(a).key === spec)))
  return <>
    <p>Party permission · {scope.length === 1 ? (allowed.length ? "Allowed" : "Not allowed yet") + " in " + scope[0]!.name : allowed.length + " of " + scope.length + " eligible workspaces"}</p>
    <div className="ds-actions">
      {!!levels.length && <label>Level <select value={level} onChange={e => setWanted(e.target.value)}>
        {levels.map(l => <option key={l}>{l}</option>)}
      </select></label>}
      <Button size="sm" onClick={() => save(spec)}>{rule ? "Use in rule " + rule : "Add a rule"}</Button>
    </div>
  </>
}

export function DeepSeek(props: Props) {
  const [open, setOpen] = useState(false)
  return <div className="tc-deep">
    <Button full aria-expanded={open} onClick={() => setOpen(!open)}>
      DeepSeek · {open ? "Hide servers" : "Offers and completed work"}
    </Button>
    {open && <Servers {...props} />}
  </div>
}

function Servers({ cat, p, gods, rules, choose }: Props) {
  const { settings, server: serverList } = useLiveSlice(s => ({ settings: s.settings.find(x => x.id === "main"), server: s.server }))
  const list = cat.list as OwnerModelList | undefined
  const work = (list?.deepseekWork ?? []).filter(w => w.result === "done" && deep(w.model)).sort((a, b) => b.ended - a.ended)
  const models = cat.models.filter(m => deep(m.key))
  const now = Math.max(useNow(), Date.now())
  const [target, setTarget] = useState<string>()
  const id = target ?? rules.find(r => r.model ? deep(r.model) : r.families?.some(f => f.startsWith("deepseek-")))?.id ?? ""
  const rule = rules.findIndex(r => r.id === id) + 1
  const selected = rule ? id : ""
  const busy = cat.loading || cat.refreshing
  const servers = [...serverList].sort((a, b) => Number(work.some(w => w.server === b.id)) - Number(work.some(w => w.server === a.id)))
  const missing = work.filter(w => !serverList.some(s => s.id === w.server))

  return <>
    <div className="ds-tools">
      <div className="ds-actions">
        <Button size="sm" disabled={busy || !cat.refresh} onClick={() => void cat.refresh?.()}>Refresh</Button>
        <span role="status">{busy ? "Reading servers…" : cat.error ? "Refresh failed. Availability unknown." : ""}</span>
      </div>
      {choose ? <label>Rule to edit
        <select value={selected} onChange={e => setTarget(e.target.value)}>
          {rules.map((r, i) => <option key={r.id} value={r.id}>{i + 1}. {r.name}</option>)}
          <option value="">New rule</option>
        </select>
      </label> : <p>To edit here, choose “Let this God differ” above.</p>}
      <p>Choosing saves the model only. “Allow it” grants Party permission {p ? "in this workspace only" : "in all active workspaces"}. Ichor picks the server.</p>
    </div>
    {!serverList.length && <p>No servers configured.</p>}
    <div className="ds-grid">{servers.map(s => {
      const read = cat.servers.find(r => r.id === s.id)
      const issue = catalogIssue(read, now)
      const scope = (p ? [p] : gods).filter(g => eligible(s, g))
      const rent = s.rented?.project ? settings?.rents?.[s.rented.project] : undefined
      const testsOnly = s.rented && (rent?.own?.use ?? settings?.rent.use) === "tests"
      const stop = blocked(s, now) || (testsOnly ? "Tests only" : !scope.length ? "Outside workspace rules" : undefined)
      const here = work.filter(w => w.server === s.id)
      const used = new Set(here.map(w => splitModel(w.model).key))
      const offers = models.flatMap(m => {
        const row = m.servers.find(r => r.id === s.id && r.listed !== false)
        return row ? [{ m, row }] : []
      }).sort((a, b) => Number(used.has(b.m.key)) - Number(used.has(a.m.key)))
      const past = here.filter(w => !offers.some(({ m }) => m.key === splitModel(w.model).key))
      return <section key={s.id} data-server={s.id}>
        <h4>{s.id}{stop && " · " + stop}</h4>
        <p>{issue ?? "Catalog read"}{read?.goodAt ? " · " + stamp(read.goodAt) : ""}
          {!!read?.more && " · Incomplete list (" + read.more + " more)"}</p>
        {!offers.length && <p>{issue || read?.more || cat.error ? "No confirmed offers." : "No DeepSeek offers."}</p>}
        {offers.map(({ m, row }) => {
          const until = limitFor(m.key, [row], settings?.limits, now)?.until
          const reason = stop || (issue || cat.error || busy ? "Availability unknown" : undefined) ||
            (!row.can ? row.why || "Unavailable" : undefined) ||
            rentedIssue(s, m.key) ||
            (until ? "Limited until " + stamp(until) : undefined)
          const history = here.filter(w => splitModel(w.model).key === m.key)
          return <div key={m.key} data-offer={m.key}>
            <code>{m.key}</code>
            <strong>{reason || "Available"}</strong>
            <Evidence work={history} />
            {!reason && choose && <Choice model={m} row={row} work={history} scope={scope} rule={rule} save={spec => choose(selected, spec)} />}
          </div>
        })}
        {!!past.length && <div><strong>Previously used · absent from this list</strong><Evidence work={past} /></div>}
      </section>
    })}</div>
    {missing.map((w, i) => <section key={i}><h4>{w.server} · No longer configured</h4><Evidence work={[w]} /></section>)}
  </>
}
