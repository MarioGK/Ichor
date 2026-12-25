/** Ichor as a GitHub App: make it with one tap, install it on each account, and see for each workspace whether it works. */
import { useCallback, useEffect, useRef, useState } from "react"
import type { Account, Row, State } from "../../github-app.ts"
import { go, Icon } from "../ui.tsx"
import { Button } from "./kit.tsx"
import "./github.css"

/** A yes and a no are told by shape and word, not by colour. */
const Mark = ({ ok }: { ok: boolean }) =>
  <svg className="gh-mark" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><path d={ok ? "M4 10.5l4 4 8-9" : "M10 4v7.5M10 14.5v1.5"} /></svg>

const Works = ({ ok, unknown }: { ok: boolean; unknown?: boolean }) => <small className="gh-state">{ok ? "Works" : unknown ? "Not known right now" : "Does not work yet"}</small>

function Line({ row, unknown }: { row: Pick<Row, "name" | "repo" | "works" | "why">; unknown?: boolean }) {
  return <li className="gh-row" data-ok={row.works || undefined}>
    <Mark ok={row.works} />
    <span><b>{row.name}</b>{row.repo && <small>{row.repo}</small>}{!row.works && row.why && <small>{row.why}</small>}</span>
    <Works ok={row.works} unknown={unknown} />
  </li>
}

function AccountBox({ a, main }: { a: Account; main: boolean }) {
  return <section className="gh-account" data-ok={a.works || undefined}>
    <h2>{a.account}</h2>
    <ul>{a.rows.map(r => <Line key={r.id} row={r} unknown={!a.fix && !a.works} />)}</ul>
    {a.fix && (a.fix.url || a.fix.workspace) && <>
      <a className="gk-btn" data-kind={main ? "you" : "quiet"} data-size="lg" data-full="true" href={a.fix.url ?? `#w/${a.fix.workspace}/setup`}><span className="gk-btn-label">{a.fix.label}</span></a>
      {a.hint && <p className="dim">{a.hint}</p>}
    </>}
  </section>
}

function Make({ again, blocked }: { again?: boolean; blocked?: string }) {
  const [sent, setSent] = useState(false)
  // Coming back with the browser's own button shows the page as it was left.
  useEffect(() => { const on = () => setSent(false); addEventListener("pageshow", on); return () => removeEventListener("pageshow", on) }, [])
  return <section className="gh-make">
    <h2>{again ? "The Ichor app is gone" : "Never handle a key again"}</h2>
    <p>{again ? "It was deleted at GitHub. Make it again, then install it again." : "Ichor becomes an app of yours at GitHub. You choose which repositories it may use, and you can take it off at any time."}</p>
    {blocked ? <p className="why">{blocked}</p> : <form method="post" action="/github/make" onSubmit={() => setSent(true)}>
      <Button type="submit" kind="you" size="lg" full loading={sent}>Make the Ichor app</Button>
    </form>}
    <ol className="gh-steps">
      <li>GitHub shows the app filled in. Tap <b>Create GitHub App</b> there. You may change its name.</li>
      <li>You come back here by yourself, and install it on each account.</li>
    </ol>
    <p className="dim">It may read and write code, nothing else. GitHub calls it public: others could install it too, and Ichor ignores everybody who is not a workspace of yours.</p>
  </section>
}

export function GithubView({ state, look, looking }: { state: State; look?: () => void; looking?: boolean }) {
  if (state.role === "member") return state.rows.length
    ? <section className="gh-account"><h2>Your workspaces</h2><ul>{state.rows.map(r => <Line key={r.id} row={r} />)}</ul></section>
    : <p className="dim">You are in no workspace yet.</p>
  if (!state.app || state.gone) return <Make again={state.gone} blocked={state.blocked} />
  const rows = state.accounts.flatMap(a => a.rows), good = rows.filter(r => r.works).length, first = state.accounts.find(a => a.fix)
  return <>
    <header className="gh-sum">
      <p><b>{!rows.length ? "No workspace is at GitHub yet." : good === rows.length ? "Every workspace works." : `${good} of ${rows.length} workspaces work.`}</b></p>
      {state.quiet && <p className="dim" role="status">GitHub does not answer right now. Ichor tries again by itself.</p>}
    </header>
    {state.accounts.map(a => <AccountBox key={a.account} a={a} main={a === first} />)}
    {state.others.length > 0 && <section className="gh-account"><h2>Elsewhere</h2><ul>{state.others.map(r => <Line key={r.id} row={r} />)}</ul></section>}
    <footer className="gh-foot">
      <Button size="lg" onClick={look} loading={looking}>Look again</Button>
      <a className="gk-btn" data-kind="quiet" data-size="lg" href={state.app.page}><span className="gk-btn-label">The app at GitHub</span></a>
    </footer>
  </>
}

export function GithubPage() {
  const [state, setState] = useState<State>(), [why, setWhy] = useState(""), [looking, setLooking] = useState(false)
  const asked = useRef(0)
  const load = useCallback(async (fresh = false) => {
    const n = ++asked.current
    if (fresh) setLooking(true)
    try {
      const r = await fetch(`/github/state${fresh ? "?fresh" : ""}`), x = await r.json() as State & { wrong?: string }
      if (n !== asked.current) return
      if (r.ok) { setState(x); setWhy("") } else setWhy(x.wrong ?? "That did not work.")
    } catch { if (n === asked.current) setWhy("Ichor does not answer right now.") }
    if (n === asked.current) setLooking(false)
  }, [])
  const done = state?.role === "member" || (state?.role === "owner" && !!state.app && !state.gone && state.accounts.every(a => a.works))
  useEffect(() => {
    void load()
    // Somebody may come back from GitHub in another tab, or say yes there while this page is open.
    const back = () => { if (!document.hidden) void load() }
    document.addEventListener("visibilitychange", back)
    addEventListener("pageshow", back)
    return () => { document.removeEventListener("visibilitychange", back); removeEventListener("pageshow", back) }
  }, [load])
  useEffect(() => {
    if (done && !why) return
    const t = setInterval(() => { if (!document.hidden) void load() }, 15_000)
    return () => clearInterval(t)
  }, [done, why, load])
  return <>
    <header className="bar-top"><button className="icon-button back always" aria-label="Back to the settings" title="Back to the settings" onClick={() => go("settings")}><Icon name="back" /></button><h1>GitHub</h1></header>
    <div className="page"><div className="column gh-page" aria-busy={!state && !why}>
      {why && <p className="why" role="alert">{why} <button onClick={() => void load()}>Try again</button></p>}
      {state ? <GithubView state={state} look={() => void load(true)} looking={looking} /> : !why && <p className="dim" role="status">Asking GitHub…</p>}
    </div></div>
  </>
}
