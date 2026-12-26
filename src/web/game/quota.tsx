/** The quota. The owner sees quota.mariogk.com itself in a frame; a member sees only how much of each kind of model is left. */
import { useEffect, useState, type FormEvent, type ReactNode } from "react"
import { isOwner } from "../../rights.ts"
import type { LeftOf, MemberQuota, OwnerLine, OwnerQuota } from "../../quota-member.ts"
import { holds, onQuota, useLive } from "../live.ts"
import { clock, go, short, useNow } from "../ui.tsx"
import { Button, Meter, Skeleton } from "./kit.tsx"
import "./quota.css"

/** A frame says nothing when its page does not come. After this long Ichor says it. */
const SLOW_MS = 20_000

const about = (ms: number) => ms < 5_400_000 ? `${Math.max(5, Math.round(ms / 300_000) * 5)} more minutes` : ms < 129_600_000 ? `${Math.round(ms / 3_600_000)} more hours` : `${Math.round(ms / 86_400_000)} more days`
const when = (at: number, now: number) => at - now < 72_000_000 ? clock(at) : `${short(at)}, ${clock(at)}`

/** What Ichor knows and the page in the frame does not say: at most one line, or nothing. */
export function lineOf({ spent, out }: OwnerLine, now: number): string | undefined {
  const here = spent.filter(s => s.until > now), one = here[0]
  if (one) return here.length === 1 ? `${one.name} has reached its limit. Ichor tries it again at ${when(one.until, now)}.` : `${here.length} models have reached their limit. Ichor tries ${one.name} first, at ${when(one.until, now)}.`
  if (!out || out.more <= now) return
  return out.at <= now ? `Nothing is left of ${out.name}. There is more at ${when(out.more, now)}.` : `${out.name} is enough for about ${about(out.at - now)} at this pace. There is more at ${when(out.more, now)}.`
}

const wrongOf = async (r: Response) => (await r.json().catch(() => ({})) as { wrong?: string }).wrong

function Head({ children }: { children?: ReactNode }) {
  return <header className="qf-head">
    <Button kind="quiet" size="sm" className="qf-menu" onClick={() => go("menu")}>Menu</Button>
    <h1>Quota</h1>
    {children}
  </header>
}

/** Ichor reads the numbers for the members with a login of its own. It asks for it only when that one does not work any more. */
function OwnerStatus({ line, now, done }: { line: OwnerLine; now: number; done: (l: OwnerLine) => void }) {
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [wrong, setWrong] = useState("")
  const send = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    setBusy(true); setWrong("")
    try {
      const r = await fetch("/quota/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ user: f.get("user"), password: f.get("password") }) })
      if (r.ok) return done(await r.json() as OwnerLine)
      setWrong(await wrongOf(r) ?? "That did not work.")
    } catch { setWrong("Ichor is not reachable right now.") } finally { setBusy(false) }
  }
  return <QuotaRecovery line={line} now={now} open={open} busy={busy} wrong={wrong} send={send}
    toggle={() => { setOpen(!open); setWrong("") }} />
}

function age(at: number | undefined, now: number) {
  if (at === undefined || !Number.isFinite(at) || at > now) return "age unknown"
  const minutes = Math.floor((now - at) / 60_000)
  if (!minutes) return "less than a minute ago"
  const hours = Math.floor(minutes / 60), days = Math.floor(hours / 24)
  if (days) return `${days} day${days === 1 ? "" : "s"} ${hours % 24} hr ago`
  return `${hours ? hours + " hr " : ""}${minutes % 60} min ago`
}

function LastReadings({ last, now }: { last?: MemberQuota; now: number }) {
  if (!last?.models.length) return <p>No previous readings.</p>
  return <>
    <p>Stale readings · {age(last.at, now)}</p>
    <dl className="qf-last">
      {last.models.map(m => <div key={m.id}>
        <dt>{m.name}</dt>
        {m.now && <dd>Short term {m.now.left}% left</dd>}
        {m.week && <dd>Week {m.week.left}% left</dd>}
      </div>)}
    </dl>
  </>
}

type RecoveryProps = {
  line: OwnerLine
  now: number
  open: boolean
  busy: boolean
  wrong: string
  send: (e: FormEvent<HTMLFormElement>) => void
  toggle: () => void
}

export function QuotaRecovery({ line, now, open, busy, wrong, send, toggle }: RecoveryProps) {
  const said = lineOf(line, now)
  if (line.reads && !said) return null
  return <div className="qf-status">
    {said && <p className="qf-line" role="status">{said}</p>}
    {!line.reads && <div className="qf-recovery">
      <div>
        <div className="qf-line">
          <span>Ichor needs to sign in to update readings for members.</span>
          {!open && <Button kind="quiet" size="sm" onClick={toggle}>Sign Ichor in</Button>}
        </div>
        <LastReadings last={line.last} now={now} />
      </div>
      {open && <form className="qf-own" onSubmit={send}>
        <p>Use your Quota login. Ichor saves it on its server. The page below signs in separately.</p>
        <label>Username<input name="user" autoComplete="off" autoCapitalize="none" spellCheck={false} required maxLength={200} /></label>
        <label>Password<input name="password" type="password" autoComplete="off" required maxLength={500} /></label>
        {wrong && <p role="alert">{wrong}</p>}
        <div><Button type="submit" kind="main" loading={busy}>Sign Ichor in</Button><Button kind="quiet" onClick={toggle}>Cancel</Button></div>
      </form>}
    </div>}
  </div>
}

const WHY = {
  ichor: "Ichor is not reachable right now.",
  away: "The quota page does not answer right now.",
  slow: "The quota page takes very long. Your connection may be weak.",
  refused: "The quota page does not let Ichor show it here yet. It opens in a new tab.",
}

function Framed() {
  const [quota, setQuota] = useState<OwnerQuota>(), [line, setLine] = useState<OwnerLine>(), [round, setRound] = useState(0)
  const [state, setState] = useState<"wait" | "here" | keyof typeof WHY>("wait"), now = useNow()
  // A new version of Ichor does not reload the page while somebody signs in or reads in the frame.
  useEffect(() => { const hold = () => true; holds.add(hold); return () => { holds.delete(hold) } }, [])
  useEffect(() => onQuota(q => { if ("quota" in q) setLine(q.quota) }), [])
  useEffect(() => {
    let here = true
    setState("wait")
    const slow = setTimeout(() => { if (here) setState(s => s === "wait" ? "slow" : s) }, SLOW_MS)
    fetch("/quota").then(async r => {
      if (!r.ok) throw new Error()
      const q = await r.json() as OwnerQuota
      if (!here) return
      setQuota(q); setLine(q.line)
      if (q.why) setState(q.why)
    }).catch(() => { if (here) setState("ichor") })
    return () => { here = false; clearTimeout(slow) }
  }, [round])
  const framed = quota && !quota.why && (state === "wait" || state === "here")
  return <div className="qf-page">
    <Head>{quota && <a className="qf-tab" href={quota.url} target="_blank" rel="noopener noreferrer">Open in a new tab</a>}</Head>
    {line && <OwnerStatus key={String(line.reads)} line={line} now={now} done={setLine} />}
    <div className="qf-box">
      {framed && <iframe key={round} src={quota.url} title="Quota" referrerPolicy="no-referrer" data-here={state === "here" || undefined}
        sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox" onLoad={() => setState("here")} />}
      {state === "wait" && <div className="qf-over" role="status"><p>Opening the quota…</p><Skeleton lines={6} /></div>}
      {state !== "wait" && state !== "here" && <div className="qf-over" role="alert"><p>{WHY[state]}</p><Button kind="main" onClick={() => setRound(n => n + 1)}>Try again</Button></div>}
    </div>
  </div>
}

const Row = ({ name, x, now }: { name: string; x?: LeftOf; now: number }) => x ? <div className="qf-row">
  <Meter label={`${name} · ${x.left} % left`} value={x.left / 100} tone={x.left < 15 ? "bad" : "calm"} size="sm" />
  {x.more !== undefined && x.more > now && <small>More at {when(x.more, now)}</small>}
</div> : null

export function QuotaLeft({ quota, now }: { quota: MemberQuota; now: number }) {
  if (!quota.models.length) return <p className="qf-dim">Ichor has no numbers yet.</p>
  return <>
    {quota.models.map(m => <section key={m.id} aria-label={m.name}>
      <h2>{m.name}</h2>
      <Row name="Now" x={m.now} now={now} />
      <Row name="This week" x={m.week} now={now} />
    </section>)}
    {quota.at !== undefined && <p className="qf-dim">Read at {clock(quota.at)}.</p>}
  </>
}

function Left() {
  const now = useNow(), [quota, setQuota] = useState<MemberQuota>(), [failed, setFailed] = useState(false)
  const read = () => {
    setFailed(false)
    fetch("/quota").then(async r => { if (!r.ok) throw new Error(); setQuota(await r.json() as MemberQuota) }).catch(() => setFailed(true))
  }
  // Ichor reads it once for all and sends each change here.
  useEffect(() => onQuota(q => { if ("left" in q) { setQuota(q.left); setFailed(false) } }), [])
  useEffect(read, [])
  return <div className="qf-page">
    <Head />
    <div className="qf-left">
      <p className="qf-dim">What is left of the models that work for you.</p>
      {quota ? <QuotaLeft quota={quota} now={now} />
        : failed ? <><p role="alert">Ichor is not reachable right now.</p><Button kind="main" onClick={read}>Try again</Button></>
        : <p className="qf-dim" role="status">Looking…</p>}
    </div>
  </div>
}

export function Quota() {
  return isOwner(useLive().me) ? <Framed /> : <Left />
}
