/** The page "Teach": one card for each model, with what it is for and examples, in the owner's words. The first that fits wins. */
import { useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import { label, splitModel } from "../../model-words.ts"
import { rulesFor, stateOf } from "../../teach.ts"
import type { Project, TeachRule } from "../../types.ts"
import { Dictation } from "../dictation.tsx"
import { Button } from "../game/kit.tsx"
import { ArtIcon } from "../game/world.tsx"
import { change, useLiveSlice, useOwner } from "../live.ts"
import { ModelPick, unavailableWhy, useModels, type ModelsHook } from "../models.tsx"
import { useKeeper } from "../settings/save.ts"
import { DeepSeek } from "./deepseek.tsx"
import { injectStyleOnce } from "../style-once.ts"
import teachCss from "./teach.css" with { type: "text" }

injectStyleOnce("teach-cards", teachCss)

const MAX_EXAMPLES = 12
const PHONE = "(max-width: 999px)"
const phoneQuery = typeof matchMedia === "function" ? matchMedia(PHONE) : undefined
const usePhone = () => useSyncExternalStore(f => { phoneQuery?.addEventListener("change", f); return () => phoneQuery?.removeEventListener("change", f) }, () => !!phoneQuery?.matches, () => true)

const newId = () => `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const examplesSay = (n: number) => n === 1 ? "1 example" : `${n} examples`
const trimmed = (rules: TeachRule[]) => rules.map(r => ({ ...r, examples: r.examples.filter(e => e.trim()) }))
const allowedIn = (g: Project) => [g.models.party, ...(g.allowed?.party ?? [])]

export function TeachCards({ p }: { p?: Project }) {
  const owner = useOwner()
  return owner ? <Cards key={p?.id ?? "all"} p={p} /> : null
}

function Cards({ p }: { p?: Project }) {
  const { settings, projects } = useLiveSlice(s => ({ settings: s.settings.find(x => x.id === "main"), projects: s.project })), cat = useModels(), phone = usePhone()
  const gods = projects.filter(x => !x.archived).sort((a, b) => a.name.localeCompare(b.name))
  const theirs = rulesFor(p, settings)
  const own = !p || !!p.teach
  const project = p ? { project: p.id } : {}
  // A God goes from its own rules to those of all by one tap: that is no news from somebody else.
  const k = useKeeper<TeachRule[]>(`teach/${p?.id ?? "all"}`, theirs, rules => change("teach", { ...project, rules: trimmed(rules) }), !!p)

  // What is written and not yet left. It stands above what comes back from Ichor, so that no letter is taken away.
  const latest = useRef<TeachRule[] | undefined>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const current = () => latest.current ?? k.now.shown
  const rules = own ? current() : theirs

  const [open, setOpen] = useState<string[]>([])
  const [blank, setBlank] = useState<{ rule: string; at: number }>()
  const [at, setAt] = useState("")
  const [said, setSaid] = useState("")
  const [why, setWhy] = useState("")
  const [was, setWas] = useState<TeachRule[]>()
  const next = useRef<string | undefined>(undefined)
  const box = useRef<HTMLDivElement>(null)
  const seen = useRef(new Set<string>())

  // A card without a purpose opens by itself, once.
  useEffect(() => {
    if (!own) return
    const fresh = rules.filter(r => !r.for.trim() && !seen.current.has(r.id)).map(r => r.id)
    if (!fresh.length) return
    for (const id of fresh) seen.current.add(id)
    setOpen(o => phone ? o.length ? o : [fresh[0]!] : [...new Set([...o, ...fresh])])
  }, [rules, own, phone])

  // Where the cursor or the focus goes after a card or a row was added or moved.
  useEffect(() => {
    if (!next.current) return
    const e = box.current?.querySelector<HTMLElement>(next.current)
    if (e) { next.current = undefined; e.focus() }
  })

  const save = () => {
    const e = document.activeElement
    // An example that was just emptied goes away when one leaves it, not while one is in it.
    if (!latest.current || (e instanceof HTMLTextAreaElement && e.dataset.field === "example" && !e.value.trim())) return
    void k.keep(latest.current)
  }
  const edit = (f: (l: TeachRule[]) => TeachRule[]) => {
    latest.current = f(current())
    k.type(latest.current)
    clearTimeout(timer.current)
    timer.current = setTimeout(save, 800)
  }
  const leave = () => {
    clearTimeout(timer.current)
    const v = latest.current
    if (!v) return
    void k.keep(v)
    latest.current = undefined
  }
  const act = (f: (l: TeachRule[]) => TeachRule[]) => {
    clearTimeout(timer.current)
    const v = f(current())
    latest.current = undefined
    setBlank(undefined)
    void k.keep(v)
  }
  // Also when the tab is closed or hidden, or one goes to another tab.
  const last = useRef(leave); last.current = leave
  useEffect(() => {
    const go = () => { if (latest.current) void k.keep(latest.current) }
    const hide = () => { if (document.visibilityState === "hidden") go() }
    const ask = (e: BeforeUnloadEvent) => { go(); if (k.now.state === "waiting") e.preventDefault() }
    addEventListener("pagehide", go)
    addEventListener("beforeunload", ask)
    document.addEventListener("visibilitychange", hide)
    return () => {
      removeEventListener("pagehide", go)
      removeEventListener("beforeunload", ask)
      document.removeEventListener("visibilitychange", hide)
      last.current()
    }
  }, [k])

  const one = (id: string, f: (r: TeachRule) => TeachRule) => (l: TeachRule[]) => l.map(r => r.id === id ? f(r) : r)
  const toggle = (id: string) => setOpen(o => o.includes(id) ? o.filter(x => x !== id) : phone ? [id] : [...o, id])
  const nameOf = (model: string) => (label(splitModel(model).key, cat.models) || model).slice(0, 60)
  const pick = (id: string, model: string) => act(one(id, r => {
    const { families: _, ...rest } = r
    return { ...rest, model, name: nameOf(model) }
  }))
  const add = (model: string) => {
    const id = newId()
    seen.current.add(id)
    act(l => [...l, { id, model, name: nameOf(model), for: "", examples: [] }])
    setOpen(o => phone ? [id] : [...o, id])
    next.current = `[data-rule="${id}"] textarea[data-field="for"]`
  }
  const move = (r: TeachRule, by: -1 | 1) => {
    const i = rules.findIndex(x => x.id === r.id), j = i + by
    if (j < 0 || j >= rules.length) return
    act(l => { const v = [...l], [x] = v.splice(i, 1); v.splice(j, 0, x!); return v })
    setSaid(`${r.name} is now number ${j + 1} of ${rules.length}.`)
    next.current = `[data-rule="${r.id}"] [data-move="${by < 0 ? "up" : "down"}"]`
  }
  const remove = (r: TeachRule) => {
    act(l => l.filter(x => x.id !== r.id))
    setSaid(`${r.name} is removed. Undo brings it back.`)
  }
  const another = (id: string, i: number) => {
    const rule = current().find(r => r.id === id)
    if (!rule || rule.examples.length >= MAX_EXAMPLES) return
    const row = `[data-rule="${id}"] textarea[data-row="${i}"]`
    // The empty row is there already: only the cursor goes back into it.
    if (blank?.rule === id) {
      box.current?.querySelector<HTMLElement>(`[data-rule="${id}"] textarea[data-row="${blank.at}"]`)?.focus()
      return
    }
    setBlank({ rule: id, at: i })
    next.current = row
  }
  // Waits a moment, so that a button below does not move away under the finger that leaves the field.
  const dropEmpty = (field: HTMLTextAreaElement) => setTimeout(() => {
    const e = document.activeElement
    if (e instanceof HTMLTextAreaElement && e.dataset.field === "example" && !e.value.trim()) return
    if (field.parentElement?.querySelector('.dictation:not([data-state="idle"])')) return
    setBlank(b => b && box.current?.querySelector(`[data-rule="${b.rule}"] textarea[data-row="${b.at}"]`) === e ? b : undefined)
    if (current().some(r => r.examples.some(x => !x.trim()))) act(trimmed)
  }, 200)

  // Turning a God to its own rules, or back.
  const turn = async (to: TeachRule[] | null) => {
    k.drop()
    latest.current = undefined
    const a = await change("teach", { ...project, rules: to })
    setWhy(a.ok ? "" : a.why)
    return a.ok
  }

  const target = p?.id ?? gods[0]?.id
  const now = own ? k.now : undefined
  const saying = now?.state === "saving" ? "Saving…" : now?.state === "saved" ? "Saved" : now?.state === "others" ? "Changed by somebody else" : ""

  const undo = !!now?.before && now.state !== "saving"
  const active = !!saying || undo || now?.state === "waiting" || now?.state === "wrong"

  return <div className="tc" ref={box}>
    <div className="tc-status" data-active={active || undefined} data-state={now?.state}>
      {/* Its place is always kept, so that nothing moves away under the finger when it is saved. */}
      {own && <div className="tc-said">
        {!active && <span>{rules.length} {rules.length === 1 ? "rule" : "rules"} · {examplesSay(rules.reduce((n, r) => n + r.examples.length, 0))}</span>}
        <span role="status">{saying}</span>
        {undo && <Button size="sm" feelKind={false} type="button" className="st-undo" onClick={() => { latest.current = undefined; setBlank(undefined); void k.undo() }}>Undo</Button>}
      </div>}
      {now?.state === "waiting" && <p className="st-note" role="status">Not there yet: {now.why} It goes by itself as soon as Ichor answers.</p>}
      {now?.state === "wrong" && <div className="st-note" data-bad="" role="alert"><p>Not saved. {now.why}</p>
        <div className="orders"><Button size="sm" onClick={() => void k.again()}>Try again</Button><Button size="sm" onClick={() => { latest.current = undefined; k.drop() }}>Leave it as it was</Button></div></div>}
    </div>
    <p className="sr-only" aria-live="polite">{said}</p>

    {p && <div className="tc-whose">
      {own ? <>
        <p>Only for this God. Changes for all Gods do not reach it.</p>
        <Button size="sm" onClick={() => { const old = current(); void turn(null).then(ok => { if (ok) setWas(old) }) }}>Use the rules of all Gods again</Button>
      </> : <>
        <p>These hold for all Gods.</p>
        <a className="tc-link" href="#settings/teach">Change them for all Gods</a>
        <Button size="sm" onClick={() => { setWas(undefined); void turn(theirs) }}>Let this God differ</Button>
        {was && <Button size="sm" feelKind={false} type="button" className="st-undo" onClick={() => void turn(was).then(ok => { if (ok) setWas(undefined) })}>Undo</Button>}
      </>}
      {why && <p className="st-note" data-bad="" role="alert">{why}</p>}
    </div>}

    <DeepSeek cat={cat} p={p} gods={gods} rules={rules} choose={own ? (id, model) => {
      if (!id) return add(model)
      pick(id, model)
      setOpen(o => phone ? [id] : [...new Set([...o, id])])
      next.current = `[data-rule="${id}"] .tc-model .mp-trigger`
    } : undefined} />
    {!rules.length && <p className="tc-none">No model is taught yet.</p>}
    {!cat.models.length && rules.some(r => !r.model) && <p className="tc-none" role="status">Waiting for the model list to match rules to available models.</p>}
    <ol className="tc-list">
      {rules.map((r, i) => {
        const isOpen = open.includes(r.id)
        const rows = [...r.examples]
        const empty = own && blank?.rule === r.id && rows.length < MAX_EXAMPLES ? blank.at : undefined
        if (empty !== undefined) rows.splice(empty, 0, "")
        const field = (x: string) => `teach ${p?.id ?? "all"} ${r.id} ${x}`
        const words = (x: string) => ({ field: field(x), at: at === field(x), onFocus: () => setAt(field(x)), target })
        const example = (row: number, text: string) => {
          if (row === empty) {
            const rule = current().find(x => x.id === r.id)
            if (!text || !rule || rule.examples.length >= MAX_EXAMPLES) return
            setBlank(undefined)
            edit(one(r.id, x => ({ ...x, examples: [...x.examples.slice(0, row), text, ...x.examples.slice(row)] })))
          } else {
            const j = empty !== undefined && row > empty ? row - 1 : row
            edit(one(r.id, x => ({ ...x, examples: x.examples.map((old, n) => n === j ? text : old) })))
          }
        }
        return <li key={r.id} className="tc-card" data-rule={r.id} data-open={isOpen || undefined}>
          <button type="button" className="tc-head" aria-expanded={isOpen} onClick={() => toggle(r.id)}>
            <span className="tc-n">{i + 1}</span>
            <span className="tc-title"><b>{r.name}</b><small>{examplesSay(r.examples.length)} · {r.for || "No purpose yet"}</small></span>
            <ArtIcon name={isOpen ? "up" : "down"} size={16} />
          </button>
          <State r={r} p={p} gods={gods} cat={cat} pick={own ? m => pick(r.id, m) : undefined} />
          {isOpen && (own ? <div className="tc-body">
            <div className="tc-model"><span>Model</span>
              <ModelPick value={(r.model ?? stateOf(r, cat.models, p ? allowedIn(p) : gods[0] ? allowedIn(gods[0]) : []).model) || ""} placeholder={r.name} onPick={m => pick(r.id, m)} label={`Model for ${r.name}`} tier="party" project={p?.id} small once />
            </div>
            {r.model && <code className="tc-spec">{r.model}</code>}
            <span className="tc-label">What it is for</span>
            <ExampleEditor {...words("for")} kind="for" label={`What ${r.name} is for`} placeholder="Such as: benchmarks and timing" max={300} value={r.for}
              onChange={v => edit(one(r.id, x => ({ ...x, for: v })))} onBlur={leave} />
            {rows.length > 0 && <span className="tc-label">Examples</span>}
            {rows.map((e, row) => <div className="tc-example" key={row}>
              <ExampleEditor {...words(`ex-${row}`)} kind="example" row={row} label={`Example ${row + 1} for ${r.name}`} placeholder="Make the start page nicer" max={160} value={e}
                onChange={v => example(row, v)} onEnter={() => { if (e.trim()) { leave(); another(r.id, row + 1) } }}
                onBlur={el => { if (el.value.trim()) leave(); else dropEmpty(el) }} />
              <button type="button" className="icon-button tc-icon" aria-label={`Remove example ${row + 1} of ${r.name}`}
                onClick={() => {
                  if (row === empty) return setBlank(undefined)
                  const j = empty !== undefined && row > empty ? row - 1 : row
                  act(one(r.id, x => ({ ...x, examples: x.examples.filter((_, n) => n !== j) })))
                }}>
                <ArtIcon name="trash" size={18} /></button>
            </div>)}
            {rows.length < MAX_EXAMPLES && <Button icon={<ArtIcon name="plus" size={16} />} className="tc-add-example" onClick={() => another(r.id, r.examples.length)}>Add an example</Button>}
            <div className="tc-moves">
              <button type="button" className="tc-icon" data-move="up" aria-label={`Move ${r.name} up`} aria-disabled={i === 0} onClick={() => move(r, -1)}><ArtIcon name="up" size={18} /></button>
              <button type="button" className="tc-icon" data-move="down" aria-label={`Move ${r.name} down`} aria-disabled={i === rules.length - 1} onClick={() => move(r, 1)}><ArtIcon name="down" size={18} /></button>
              <Button icon={<ArtIcon name="trash" size={18} />} className="tc-remove" aria-label={`Remove ${r.name}`} onClick={() => remove(r)}>Remove</Button>
            </div>
          </div> : <div className="tc-body">
            <p>{r.for || "No purpose yet"}</p>
            {r.examples.length > 0 && <ul className="tc-read">{r.examples.map((e, n) => <li key={n}>{e}</li>)}</ul>}
          </div>)}
        </li>
      })}
    </ol>
    {own && <div className="tc-add"><ModelPick value="" placeholder="Add a model" label="Add a model" onPick={add} tier="party" project={p?.id} once /></div>}
  </div>
}

function serverReason(servers: Parameters<typeof unavailableWhy>[0]) {
  const sentence = (why: string) => why.replace(/^./, c => c.toUpperCase()) + (/[.!?…]$/.test(why) ? "" : ".")
  const down = servers.filter(s => !s.can)
  const reasons = down.map(s => unavailableWhy([s]))
  if (new Set(reasons).size > 1) return down.map((s, i) => `${s.id}: ${sentence(reasons[i]!)}`).join(" ")
  return sentence(reasons[0] ?? unavailableWhy(servers))
}

/** What stands in the way of a rule, under its name. Nothing when nothing does. */
function State({ r, p, gods, cat, pick }: { r: TeachRule; p?: Project; gods: Project[]; cat: ModelsHook; pick?: (m: string) => void }) {
  const [why, setWhy] = useState("")
  const each = (p ? [p] : gods).map(g => {
    const allowed = allowedIn(g), s = stateOf(r, cat.models, allowed)
    const key = splitModel(s.model ?? r.model ?? "").key
    // A model that no server can run may also not be allowed yet.
    const no = s.state === "allow" || (s.state === "server" && !!key && !allowed.some(a => splitModel(a).key === key))
    return { ...s, no }
  })
  const list = each.length ? each : [{ ...stateOf(r, cat.models, []), no: false }]
  const bad = (["unread", "gone", "server"] as const).find(x => list.some(s => s.state === x))
  const not = list.filter(s => s.no), model = not[0] ? not[0].model ?? r.model : undefined
  if (bad === "unread" || (!bad && !not.length)) return null
  const found = list.find(s => s.state === "server")
  const servers = cat.models.find(m => m.key === splitModel(found?.model ?? r.model ?? "").key)?.servers ?? []
  const allow = async () => {
    const a = await change("teach.allow", { ...(p && { project: p.id }), model })
    setWhy(a.ok ? "" : a.why)
  }
  return <div className="tc-state" data-state={bad ?? "allow"}>
    {bad === "gone" && <><p>No server has this model.</p>{pick && <ModelPick value="" placeholder="Choose another" label={`Choose another model for ${r.name}`} onPick={pick} tier="party" project={p?.id} small once />}</>}
    {bad === "server" && <p>No server can run it now. {serverReason(servers)}</p>}
    {!!not.length && bad !== "gone" && <>
      <p className="ask">{p ? "Not allowed yet" : `Not allowed yet in ${not.length} of ${gods.length} ${gods.length === 1 ? "God" : "Gods"}`}</p>
      {model && <p><code>{model}</code>Party only · {p ? "this workspace only" : "all active workspaces"}</p>}
      {model && <Button size="sm" onClick={() => void allow()}>Allow it</Button>}
    </>}
    {why && <p className="st-note" data-bad="" role="alert">{why}</p>}
  </div>
}

type FieldProps = {
  kind: "for" | "example"; row?: number; label: string; placeholder: string; max: number; value: string
  field: string; at: boolean; target?: string
  onFocus: () => void; onChange: (v: string) => void; onBlur: (el: HTMLTextAreaElement) => void; onEnter?: () => void
}
/** A text field that grows with its words and takes dictation. */
function ExampleEditor({ kind, row, label, placeholder, max, value, field, at, target, onFocus, onChange, onBlur, onEnter }: FieldProps) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const [used, setUsed] = useState(false)
  const [excess, setExcess] = useState(false)
  const hint = useId()
  const accept = (text: string) => {
    setExcess(text.length > max)
    if (text.length <= max) onChange(text)
  }
  // Native maxLength can swallow the whole edit without an input event.
  useLayoutEffect(() => {
    const el = ref.current!
    const guard = (event: Event, text: string) => {
      const kept = el.value.length - (el.selectionEnd - el.selectionStart)
      if (kept + text.replace(/\r\n?/g, "\n").length <= max) return
      event.preventDefault()
      setExcess(true)
    }
    const before = (event: InputEvent) => {
      if (event.isComposing || !event.inputType.startsWith("insert")) return
      guard(event, event.data ?? (event.inputType === "insertLineBreak" ? "\n" : ""))
    }
    const paste = (event: ClipboardEvent) => guard(event, event.clipboardData?.getData("text/plain") ?? "")
    el.addEventListener("beforeinput", before)
    el.addEventListener("paste", paste)
    return () => {
      el.removeEventListener("beforeinput", before)
      el.removeEventListener("paste", paste)
    }
  }, [max])
  useLayoutEffect(() => {
    const e = ref.current
    if (!e) return
    e.style.height = "auto"
    e.style.height = `${e.scrollHeight + 2}px`
  })
  return <div className="tc-field" data-at={at || undefined}>
    <textarea ref={ref} rows={1} data-field={kind} data-row={row} aria-label={label} placeholder={placeholder} maxLength={max} value={value}
      aria-describedby={excess ? hint : undefined}
      enterKeyHint={onEnter ? "next" : undefined}
      onFocus={e => {
        setUsed(true); onFocus()
        const el = e.currentTarget
        // After the keyboard of the phone is up.
        setTimeout(() => { if (document.activeElement === el) el.scrollIntoView({ block: "nearest" }) }, 300)
      }}
      onChange={e => accept(e.target.value)}
      // To its own microphone is not leaving: an empty row would go away with it.
      onBlur={e => { if (!e.currentTarget.parentElement?.contains(e.relatedTarget as Node | null)) onBlur(e.currentTarget) }}
      onKeyDown={e => { if (onEnter && e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); onEnter() } }} />
    {excess && <p id={hint} className="st-note" data-bad="" role="alert">{kind === "for" ? "Purpose" : "Example"} can have at most {max} characters.</p>}
    {/* A tap on the microphone leaves the cursor in the field, also in Safari, where a button takes no focus. */}
    {used && target && <div onPointerDown={e => e.preventDefault()} onMouseDown={e => e.preventDefault()}>
      <Dictation field={field} target={{ project: target }} value={value} onChange={accept} textarea={ref} />
    </div>}
  </div>
}
