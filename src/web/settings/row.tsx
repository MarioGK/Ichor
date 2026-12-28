/** The rows of the settings. Each shows its name, what it does, its value, a "?", and says at its own place whether a change was kept. */
import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from "react"
import type { Project } from "../../types.ts"
import { cancelControlMotion } from "../effects/control-motion.ts"
import { reportKeeperResult, type KeeperState } from "../effects/control-state.ts"
import { Button, Plate, Tip } from "../game/kit.tsx"
import { ArtIcon } from "../game/world.tsx"
import { useMe } from "../live.ts"
import { same, useKeeper, type Keeper, type Kept } from "./save.ts"
import { may, roleOf, type Named, type Role, type Who } from "./tab.ts"

/** Whose settings these are, so that the same setting of two Gods is not mixed up. */
export const Space = createContext("ichor")
export const useRole = () => roleOf({ me: useMe() })

/** Things that belong together. It needs a title only when the names in it do not say it. `note` stands beside the title. */
export function Section({ title, note, who, wide, children }: { title?: string; note?: string; who?: Who; wide?: boolean; children: ReactNode }) {
  if (!may(who, useRole())) return null
  return <Plate as="section" flush className="st-section" data-wide={wide || undefined}>
    {title && <header><h2>{title}</h2>{note && <small>{note}</small>}</header>}
    {children}
  </Plate>
}

function Help({ s, usual }: { s: Named; usual?: string }) {
  const text = usual ? `${s.help} Usual: ${usual}.` : s.help
  return <Tip text={text} title={s.name} label={`What is ${s.name}?`} mark={<span className="st-q" aria-hidden="true">?</span>} />
}

type RowProps = { s: Named; id?: string; k?: Keeper<any>; usual?: { value: unknown; label: string }; put?: (v: any) => void; side?: ReactNode; children?: ReactNode; below?: ReactNode; p?: Pick<Project, "projectOwner">; role?: Role }
function Row({ s, id, k, usual, put, side, children, below, p, role }: RowProps) {
  const storeRole = useRole()
  const seen = may(s.who, role ?? storeRole, p)
  const rowRef = useRef<HTMLDivElement>(null)
  const now = k?.now, lone = !now?.before && (now?.state === "still" || now?.state === "others")
  const prevState = useRef<KeeperState | undefined>(now?.state)
  useEffect(() => {
    const next = now?.state
    if (prevState.current !== next) {
      reportKeeperResult(rowRef.current, next, prevState.current)
      prevState.current = next
    }
  }, [now?.state])
  useEffect(() => () => {
    if (rowRef.current) cancelControlMotion(rowRef.current)
  }, [])
  const said = now?.state === "saving" ? "Saving…" : now?.state === "saved" ? "Saved" : now?.state === "here" ? "Saved on this device"
    : now?.state === "lost" ? "Kept only until you close this page" : now?.state === "others" ? "Changed by somebody else" : ""
  if (!seen) return null
  return <div ref={rowRef} className="st-row" data-setting={s.id} data-state={now?.state}>
    <div className="st-head">
      {id ? <label htmlFor={id} id={`${id}-n`}>{s.name}</label> : <h3>{s.name}</h3>}
      <Help s={s} usual={usual?.label} />
      <span className="st-said">
        <span role="status">{said}</span>
        {now?.before && now.state !== "saving" && <Button size="sm" feelKind={false} type="button" className="st-undo" onClick={() => void k!.undo()}>Undo</Button>}
        {lone && usual && !same(now!.shown, usual.value) && <Tip text={`Back to the usual: ${usual.label}`}><button type="button" className="st-undo" aria-label={`${s.name}: back to the usual, ${usual.label}`} onClick={() => put!(usual.value)}><ArtIcon name="undo" size={15} /></button></Tip>}
      </span>
      {side}
    </div>
    <p className="st-what" id={id && `${id}-w`}>{s.what}</p>
    {children}
    {below}
    {now?.state === "waiting" && <p className="st-note" role="status">Not there yet: {now.why} It goes by itself as soon as Ichor answers.</p>}
    {now?.state === "typing" && now.why && <p className="st-note" role="status">{now.why}</p>}
    {now?.state === "wrong" && <div className="st-note" data-bad="" role="alert"><p>Not saved. {now.why}</p>
      <div className="orders"><Button size="sm" onClick={() => void k!.again()}>Try again</Button><Button size="sm" onClick={() => k!.drop()}>Leave it as it was</Button></div></div>}
  </div>
}

type Common<T> = {
  s: Named
  value: T
  save: (v: T) => Kept | Promise<Kept>
  usual?: T
  /** What has to be confirmed before a dangerous change, or nothing. */
  ask?: (v: T) => string | undefined
  /** It also changes with another setting beside it. */
  follows?: boolean
  children?: ReactNode
}
/** What every row with a value does. `text` says a value in words. */
function useRow<T>({ s, value, save, usual, ask, follows, children }: Common<T>, text: (v: T) => string) {
  const id = useId(), k = useKeeper(`${useContext(Space)}/${s.id}`, value, save, follows)
  // The sentence is made anew each time it shows: a limit of money in it may have changed meanwhile.
  const [asked, setAsked] = useState<{ v: T }>()
  const put = (v: T) => { const why = same(v, k.has) ? undefined : ask?.(v); if (why) setAsked({ v }); else { setAsked(undefined); void k.keep(v) } }
  const below = <>
    {asked && <div className="st-note" data-bad="" role="alert"><p>{ask?.(asked.v)}</p><div className="orders">
      <Button kind="main" size="sm" onClick={() => { setAsked(undefined); void k.keep(asked.v) }}>Yes, change it</Button>
      <Button size="sm" onClick={() => { setAsked(undefined); k.drop() }}>No</Button></div></div>}
    {children}
  </>
  const sure = useRef(ask); sure.current = ask
  // Closing the tab in the middle of writing keeps what was written.
  useEffect(() => () => { if (k.now.state === "typing" && !sure.current?.(k.now.shown)) void k.keep() }, [k])
  return { id, k, put, row: { s, id, k, put, below, usual: usual === undefined ? undefined : { value: usual, label: text(usual) } } }
}

/** Yes or no. */
export function Switch(p: Common<boolean>) {
  const { id, k, put, row } = useRow(p, v => v ? "on" : "off")
  return <Row {...row} side={<span className="st-switch switch"><input id={id} type="checkbox" role="switch" aria-describedby={`${id}-w`} checked={k.now.shown} onChange={e => put(e.target.checked)} /></span>} />
}

export type Option<T extends string> = readonly [value: T, label: string, what?: string]
/** One of a few. They are all seen at once; from nine on it is a list to open. */
export function Choice<T extends string>({ options, ...p }: Common<T> & { options: readonly Option<T>[] }) {
  const { id, k, put, row } = useRow(p, v => options.find(o => o[0] === v)?.[1] ?? v)
  if (options.length > 8) return <Row {...row}><select id={id} aria-describedby={`${id}-w`} value={k.now.shown} onChange={e => put(e.target.value as T)}>{options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Row>
  return <Row {...row} id={undefined}>
    <div className="st-choice" role="radiogroup" aria-label={p.s.name} aria-description={p.s.what} data-tall={options.some(o => o[2]) || undefined}>
      {options.map(([v, l, what]) => <label key={v} data-on={k.now.shown === v || undefined}>
        <input type="radio" name={id} value={v} checked={k.now.shown === v} onChange={() => put(v)} /><b>{l}</b>{what && <small>{what}</small>}
      </label>)}
    </div>
  </Row>
}

/** Several of many. */
export function Several({ options, empty, ...p }: Common<string[]> & { options: readonly { id: string; label: ReactNode }[]; empty: string }) {
  const { id, k, put, row } = useRow(p, v => v.length ? v.join(", ") : "none")
  return <Row {...row} id={undefined}>
    <div className="st-choice" role="group" aria-label={p.s.name} id={id}>
      {options.map(o => { const on = k.now.shown.includes(o.id); return <label key={o.id} data-on={on || undefined}><input type="checkbox" checked={on} onChange={() => put(on ? k.now.shown.filter(x => x !== o.id) : [...k.now.shown, o.id])} /><b>{o.label}</b></label> })}
      {!options.length && <p className="dim">{empty}</p>}
    </div>
  </Row>
}

type TextExtra = { placeholder?: string; lines?: number; max?: number; list?: string; type?: "url" | "text"; need?: string }
/** Words. They are kept when one leaves the field or presses Enter. `need`: what to say when it is empty but may not be. */
export function Text({ placeholder, lines, max = 500, list, type = "text", need, ...p }: Common<string> & TextExtra) {
  const { id, k, put, row } = useRow(p, v => v || "empty"), skip = useRef(false)
  const done = () => {
    if (skip.current) { skip.current = false; return }
    if (k.now.state !== "typing") return
    const v = k.now.shown.trim()
    if (!v && need) return k.drop()
    put(v)
  }
  const field = {
    id, value: k.now.shown, placeholder, maxLength: max, "aria-describedby": `${id}-w`, onBlur: done, spellCheck: !!lines,
    onChange: (e: { target: { value: string } }) => k.type(e.target.value),
    onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
      if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); skip.current = true; k.drop(); e.currentTarget.blur() }
      else if (e.key === "Enter" && (!lines || e.ctrlKey || e.metaKey)) { e.preventDefault(); e.currentTarget.blur() }
    },
  }
  return <Row {...row}>
    {lines ? <textarea {...field} rows={lines} /> : <input {...field} type={type === "url" ? "text" : type} inputMode={type} list={list} autoCapitalize={type === "url" ? "none" : undefined} enterKeyHint="done" />}
  </Row>
}

/** A number, with a button for one less and one more. `say` puts it in words, such as with its unit. */
export function Num({ least, most, step = 1, unit, before, ...p }: Common<number> & { least: number; most: number; step?: number; unit?: string; before?: string }) {
  const { id, k, put, row } = useRow(p, v => `${before ?? ""}${v}${unit ? ` ${unit}` : ""}`)
  const [text, write] = useState<string>(), fit = (n: number) => Math.min(most, Math.max(least, Math.round(n * 100) / 100))
  const done = () => { if (text === undefined) return; const n = Number(text.replace(",", ".")); write(undefined); if (text.trim() && Number.isFinite(n)) put(fit(n)); else k.drop() }
  const go = (d: number) => { write(undefined); put(fit(k.now.shown + d * step)) }
  return <Row {...row}>
    <div className="st-num">
      <button type="button" aria-label={`${p.s.name}: less`} disabled={k.now.shown <= least} onClick={() => go(-1)}><span aria-hidden="true">−</span></button>
      <span className="st-num-in">{before && <small>{before}</small>}<input id={id} inputMode="decimal" aria-describedby={`${id}-w`} value={text ?? String(k.now.shown)} onChange={e => write(e.target.value)} onFocus={e => e.target.select()} onBlur={done}
        onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); else if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); write(undefined) } else if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); go(e.key === "ArrowUp" ? 1 : -1) } }} />{unit && <small>{unit}</small>}</span>
      <button type="button" aria-label={`${p.s.name}: more`} disabled={k.now.shown >= most} onClick={() => go(1)}><span aria-hidden="true">+</span></button>
    </div>
  </Row>
}

/** A time of the day, as HH:MM. */
export function Time(p: Common<string>) {
  const { id, k, put, row } = useRow(p, v => v)
  return <Row {...row}><input id={id} className="st-time" type="time" aria-describedby={`${id}-w`} value={k.now.shown} onChange={e => { if (/^\d\d:\d\d$/.test(e.target.value)) put(e.target.value) }} /></Row>
}

/** From quiet to loud, or the like. It is kept when one lets go. */
export function Slide({ least = 0, most = 100, unit = "%", done, ...p }: Common<number> & { least?: number; most?: number; unit?: string; done?: () => void }) {
  const { id, k, put, row } = useRow(p, v => `${v}${unit}`)
  const end = () => { if (k.now.state === "typing") { put(k.now.shown); done?.() } }
  return <Row {...row} side={<output className="st-out" htmlFor={id}>{k.now.shown}{unit}</output>}>
    <input id={id} type="range" min={least} max={most} aria-describedby={`${id}-w`} value={k.now.shown} onChange={e => k.type(Number(e.target.value))} onPointerUp={end} onKeyUp={end} onBlur={end} />
  </Row>
}

/** A value with a field of its own. `text` says it in words. */
export function Any<T>({ draw, text, ...p }: Common<T> & { draw: (v: T, put: (v: T) => void) => ReactNode; text: (v: T) => string }) {
  const { k, put, row } = useRow(p, text)
  return <Row {...row} id={undefined}>{draw(k.now.shown, put)}</Row>
}

/** Anything else: buttons, lists and forms of their own. */
export function Own({ s, id, children, side, p, role }: { s: Named; id?: string; children?: ReactNode; side?: ReactNode; p?: Pick<Project, "projectOwner">; role?: Role }) {
  return <Row s={s} id={id} side={side} p={p} role={role}>{children}</Row>
}
