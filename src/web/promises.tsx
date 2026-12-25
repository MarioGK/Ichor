/** Engine promises on the page: model choices, overlap waits, run models, task checks and proof pictures. */
import { Fragment, useEffect, useRef, useState } from "react"
import type { LeftOver as LeftOverItem, Quest, Run, Shot, Task, Tier } from "../types.ts"
import { order, useRole } from "./live.ts"
import { clock, Icon, safeLink, span, useNow } from "./ui.tsx"

const tiers: Record<Tier, string> = { god: "God", leader: "Leader", party: "party", judge: "Judge", helper: "helper" }

/** Short readable form of provider/model:effort, e.g. "claude-opus-5-6, high". */
export function shortModel(raw: string): string {
  const s = raw.trim()
  if (!s) return ""
  const last = s.slice(s.lastIndexOf("/") + 1)
  const i = last.lastIndexOf(":")
  return i > 0 ? `${last.slice(0, i)}, ${last.slice(i + 1)}` : last
}

export function Model({ model }: { model?: string }) {
  if (!model) return null
  return <span className="model" title={model}>{shortModel(model)}</span>
}

export const isBehind = (q: Quest) => q.state === "working" && !q.anyway && !!q.behind?.length

export function behindWord(nums: number[]): string {
  const list = [...new Set(nums)]
  if (list.length === 1) return `After quest ${list[0]}`
  return `After quests ${list.slice(0, -1).join(", ")} and ${list.at(-1)}`
}

export function stateExtra(q: Quest, guest?: boolean): { word?: string; look?: "wait" | "ask" } {
  if (guest || q.state === "delivered" || q.state === "stopped") return {}
  if (q.wants) return { word: "Waits for a model", look: "ask" }
  if (isBehind(q)) return { word: behindWord(q.behind!), look: "wait" }
  return {}
}

/** Whether the small card in chat needs the Orders row (Wants has its own buttons). */
export const canOrderSmall = (q: Quest) => q.state === "asking" || q.state === "push?" || q.state === "stuck" || isBehind(q)

/** Shown when a model reached its limit and the owner chose to pick another. */
export function Wants({ q }: { q: Quest }) {
  const w = q.wants
  if (!w || q.state === "delivered" || q.state === "stopped") return null
  return <div className="wants" role="group" aria-label="Choose a model">
    <p className="wants-ask"><Model model={w.model} /> reached its limit for the {tiers[w.tier]}. Pick another:</p>
    <div className="wants-list">
      {w.models.map(m => {
        const limited = m.until !== undefined
        const until = limited ? clock(m.until!) : undefined
        return <button key={m.model} type="button" className="wants-pick" disabled={limited}
          title={limited ? `${m.model} — at its limit until ${until}` : m.model}
          onClick={() => order("quest", { id: q.id, what: "model", text: m.model })}>
          <span className="wants-name">{shortModel(m.model)}</span>
          {limited && <small className="wants-until">until {until}</small>}
        </button>
      })}
    </div>
  </div>
}

export function StartAnyway({ q }: { q: Quest }) {
  if (!isBehind(q)) return null
  return <button type="button" className="anyway" onClick={() => order("quest", { id: q.id, what: "anyway" })}>Start anyway</button>
}

export function taskPartyRow(t: Task, roleName: string): { key: string; role: string; what: string; run: Run } | undefined {
  if (t.check && !t.check.ended) return { key: `${t.id}-check`, role: "Helper", what: `Work of task ${t.n} is being checked`, run: t.check }
  if (t.state === "running" && t.run) return { key: t.id, role: roleName, what: t.title, run: t.run }
}

export function taskStatus(t: Task): string {
  if (t.check && !t.check.ended) return "being checked"
  if (t.state === "done") return "done"
  if (t.state === "running") return "at work"
  if (t.state === "stuck") return "stuck"
  return t.after.length ? `waits for ${t.after.join(", ")}` : "waits for room"
}

export const taskModel = (t: Task) => t.run?.model || t.model

function RunSpan({ run }: { run: Run }) {
  const now = useNow()
  return <>{span((run.ended ?? now) - run.started)}</>
}

export function TaskCheck({ t }: { t: Task }) {
  const checking = t.check && !t.check.ended ? t.check : undefined
  const link = checking ? safeLink(checking.link) : undefined
  if (!checking && !t.checked) return null
  return <>
    {checking && <small className="task-checking">
      Check on {checking.server}, <RunSpan run={checking} />{checking.model && <> · <Model model={checking.model} /></>}
      {link && <> <a className="thread" href={link} target="_blank" rel="noreferrer" aria-label="Open the check thread in T3 Code" title="Open the check thread in T3 Code">Thread<Icon name="out" size={12} /></a></>}
    </small>}
    {t.checked && <p className="task-checked"><span className="checked-tag">Checked</span> {t.checked}</p>}
  </>
}

const shotBy = (s: Shot) => s.by === "judge" ? "Judge" : s.n !== undefined ? `Task ${s.n}` : "Builder"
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
  links: { href: string; title: string }[]
}

function threadPhrase(why: string): [string, string] {
  if (/still running|background/i.test(why)) return ["still runs something", "still run something"]
  return ["is not settled", "are not settled"]
}

function worktreePhrase(why: string): [string, string] {
  if (/uncommitted|unpushed|not on origin|\.env|not saved/i.test(why)) return ["is not saved", "are not saved"]
  if (/outside/i.test(why)) return ["is outside T3 Code", "are outside T3 Code"]
  if (/locked/i.test(why)) return ["is locked", "are locked"]
  if (/thread is not settled/i.test(why)) return ["waits for its thread", "wait for their threads"]
  return ["was kept", "were kept"]
}

function summarizeLeft(items: LeftOverItem[]): { groups: LeftGroup[]; detail: string } {
  const byKey = new Map<string, LeftGroup>()
  const lines: string[] = []
  for (const item of items) {
    if (item.kind === "thread") {
      const [singular, plural] = threadPhrase(item.why)
      const key = `thread:${item.server}:${singular}`
      const g = byKey.get(key) ?? { key, kind: "thread", server: item.server, singular, plural, count: 0, links: [] }
      g.count++
      const href = safeLink(item.link)
      if (href) g.links.push({ href, title: item.title ? `${item.title} (${item.thread})` : item.thread })
      byKey.set(key, g)
      lines.push(`${item.server}: ${item.title ? `${item.title} (${item.thread})` : item.thread} — ${item.why}`)
    } else if (item.kind === "worktree") {
      const [singular, plural] = worktreePhrase(item.why)
      const key = `worktree:${item.server}:${singular}`
      const g = byKey.get(key) ?? { key, kind: "worktree", server: item.server, singular, plural, count: 0, links: [] }
      g.count++
      byKey.set(key, g)
      lines.push(`${item.server}: ${item.path} — ${item.why}`)
    } else {
      const key = `server:${item.server}`
      const g = byKey.get(key) ?? { key, kind: "server", server: item.server, singular: "did not answer", plural: "did not answer", count: 0, links: [] }
      g.count++
      byKey.set(key, g)
      lines.push(`${item.server}: ${item.why}`)
    }
  }
  return { groups: [...byKey.values()], detail: lines.join("\n") }
}

/** One line for threads or worktrees left behind after cleanup finishes. Shown only to the owner. */
export function LeftOver({ q }: { q: Quest }) {
  const role = useRole()
  if (role === "guest") return null
  if (q.state !== "delivered" && q.state !== "stopped") return null
  if (!q.cleaned || q.cleanup?.next || !q.cleanup?.left?.length) return null
  const { groups, detail } = summarizeLeft(q.cleanup.left)
  return <p className="leftover" title={detail}>
    <span className="leftover-tag">Left over:</span>{" "}
    {groups.map((g, i) => {
      const text = g.kind === "server"
        ? `server ${g.server} did not answer`
        : `${g.count} ${g.kind}${g.count === 1 ? "" : "s"} on ${g.server} ${g.count === 1 ? g.singular : g.plural}`
      return <Fragment key={g.key}>
        {i > 0 && ", "}
        <span>{text}</span>
        {g.links.map((l, j) => <Fragment key={l.href + j}>
          {" "}
          <a className="thread" href={l.href} target="_blank" rel="noreferrer" title={`Open ${l.title} in T3 Code`}>
            {g.links.length === 1 ? "Thread" : `Thread ${j + 1}`}<Icon name="out" size={12} />
          </a>
        </Fragment>)}
      </Fragment>
    })}.
  </p>
}
