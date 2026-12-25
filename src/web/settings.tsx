/** Settings of a workspace, of a room, and of this device and account. */
import { useEffect, useId, useRef, useState, useSyncExternalStore, type ChangeEvent, type FormEvent, type ReactNode } from "react"
import { hide } from "../secret.ts"
import type { LogoFile, Project, Room, Routine, Tier } from "../types.ts"
import { VoiceSettings } from "./dictation.tsx"
import { MOMENTS, noteUserGesture, playPreviewSound, prefs, sampleMoment, savePrefs, subscribePrefs, type Strength } from "./effects.tsx"
import { FreshSection } from "./fresh.tsx"
import { Habits } from "./habits.tsx"
import { forgetInvite, holds, order, useLive } from "./live.ts"
import { Notifications } from "./notify.tsx"
import { Field, go, Icon, Known, Person, short, Sigil, size, span, Sure, Tile, WorkspaceLogo, workspaceSigil } from "./ui.tsx"

const tiers: [Tier, string, string][] = [["god", "God", "Listens and posts quests"], ["leader", "Leader", "Plans and leads"], ["party", "Party", "Builds and tests"], ["judge", "Angel", "Tries to break it"], ["helper", "Helpers", "Small jobs on the side"]]
const Top = ({ title, back, label, icon, always = true }: { title: string; back: string; label: string; icon?: ReactNode; always?: boolean }) =>
  <header className="bar-top"><button className={always ? "icon-button back always" : "icon-button back"} aria-label={label} title={label} onClick={() => go(back)}><Icon name="back" /></button>{icon}<h1>{title}</h1></header>

export function Workspace({ p }: { p: Project }) {
  const live = useLive()
  const [note, setNote] = useState("")
  const set = (x: Partial<Project>) => order("project", { id: p.id, ...x })
  const models = [...new Set(live.project.flatMap(x => [...Object.values(x.models ?? {}), ...Object.values(x.allowed ?? {}).flat()]).filter(Boolean))].sort()
  const routines = live.routine.filter(r => r.project === p.id).sort((a, b) => b.at - a.at).slice(0, 6)
  const openNotes = live.message.filter(m => m.project === p.id && !m.room && m.note === "open")
  const memory = [...(p.memory ?? [])].sort((a, b) => b.at - a.at)
  const addMemory = (e: FormEvent) => {
    e.preventDefault()
    const text = note.trim()
    if (text && order("memory.add", { project: p.id, text })) setNote("")
  }
  return <>
    <Top title={p.name} back={`w/${p.id}`} label="Back to the God" icon={<Tile kind="workspace" id={p.id} size={32} />} />
    <div className="page"><div className="column form">
      <section><h2>Workspace</h2>
        <label>Name<Field value={p.name} save={name => name ? set({ name }) : null} maxLength={60} /></label>
        <label>Address of the repository<Field value={p.url} save={url => url ? set({ url }) : null} /></label>
        <label>Main branch<Field value={p.branch} save={branch => branch ? set({ branch }) : null} /></label>
        <label>When a quest passes<select value={p.push} onChange={e => set({ push: e.target.value as Project["push"] })}><option value="alone">Add to {p.branch} by itself</option><option value="ask">Ask me first</option></select></label>
        <label>Live site health address<Field value={p.live ?? ""} save={live => set({ live })} maxLength={500} placeholder="https://app.example.com/health" /></label>
        <p className="dim">For a project that deploys itself; a quest finishes only when the live site runs the new version.</p>
      </section>
      <LogoSection p={p} />
      <section><h2>Servers</h2>
        <label>Where it may work<select value={p.rule} onChange={e => set({ rule: e.target.value as Project["rule"] })}><option value="any">On any server</option><option value="only">Only on these</option><option value="but">On any but these</option></select></label>
        {p.rule !== "any" && <fieldset><legend>{p.rule === "only" ? "Only these" : "Not these"}</legend>
          {live.server.filter(s => !s.rented).map(s => <label key={s.id} className="check"><input type="checkbox" checked={p.servers.includes(s.id)} onChange={e => set({ servers: e.target.checked ? [...p.servers, s.id] : p.servers.filter(x => x !== s.id) })} />{s.id}</label>)}
        </fieldset>}
      </section>
      <section><h2>Models</h2>
        <p className="dim">Written as provider/model:effort. When the first one has reached its limit, the allowed ones follow. If none is allowed, "Go on with another model" borrows the model of another role, so that the work never stands still.</p>
        <datalist id="models">{models.map(m => <option key={m} value={m} />)}</datalist>
        {tiers.map(([tier, name, what]) => <Models key={tier} name={name} what={what} model={p.models[tier] ?? ""} allowed={p.allowed?.[tier] ?? []}
          setModel={m => set({ models: { [tier]: m } as Project["models"] })} setAllowed={list => set({ allowed: { ...p.allowed, [tier]: list } })} />)}
        <label>Which model for what, in your own words<Field lines={3} value={p.routing ?? ""} save={routing => set({ routing }) ? hide(routing) : undefined} maxLength={1000} placeholder="For example: Opus plans. Haiku writes small tests." /></label>
        <label>When a model has reached its limit<select value={p.fallback ?? "ask"} onChange={e => set({ fallback: e.target.value as Project["fallback"] })}><option value="ask">Ask me</option><option value="auto">Go on with another model</option></select></label>
      </section>
      <section><h2>What the God remembers</h2>
        <p className="dim">These notes also reach the agents of this workspace’s quests, but not those of quests from rooms.</p>
        <Known empty="Nothing remembered yet." items={memory.map(m => ({ id: m.id, text: m.text, note: [m.from, m.at ? short(m.at) : ""].filter(Boolean).join(", ") }))} forget={id => order("memory.forget", { project: p.id, memory: id })} />
        <form className="stack" onSubmit={addMemory}>
          <div className="joined">
            <input value={note} maxLength={300} placeholder="Add a note for the God" aria-label="Add a note for the God" onChange={e => setNote(e.target.value)} />
            <button className="go" disabled={!note.trim()}>Add</button>
          </div>
        </form>
      </section>
      <Habits project={p} />
      <section><h2>Care</h2>
        <p className="dim">Ichor’s own nightly work: tidying memory and improving skills. Each change can be taken back.</p>
        <p className="care-history"><a href={`#w/${p.id}/history`}>See the history</a> of quest times, second tries and what changed.</p>
        <div className="orders"><button disabled={!!p.archived} onClick={() => order("care", { project: p.id, kind: "tidy" })}>Tidy up now</button><button disabled={!!p.archived} onClick={() => order("care", { project: p.id, kind: "improve" })}>Improve now</button></div>
        {!routines.length && <p><small>Nothing has been done yet.</small></p>}
        <ul className="routines">{routines.map(r => <RoutineRow key={r.id} r={r} />)}</ul>
      </section>
      <FreshSection project={p} openNotes={openNotes} />
      <section><h2>Archive</h2>
        {p.archived ? <>
          <p className="dim">This workspace is archived. Nothing runs for it, and everything goes on when it is brought back.</p>
          <button className="go" onClick={() => order("project", { id: p.id, archived: false })}>Bring it back</button>
        </> : <>
          <p className="dim">Nothing runs for an archived workspace. Its agents are stopped, an agent in the middle of a turn ends that turn first, and everything goes on when it is brought back.</p>
          <Sure ask="Archive this workspace?" onYes={() => order("project", { id: p.id, archived: true })}>Archive</Sure>
        </>}
      </section>
    </div></div>
  </>
}

function describeLogoFile(f: LogoFile) {
  return f.w && f.h ? `${f.w} × ${f.h}, ${size(f.size)}` : size(f.size)
}

const MAX_LOGO_BYTES = 1024 * 1024

function LogoSection({ p }: { p: Project }) {
  const groupName = useId()
  const fileRef = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(false)
  const [uploadError, setUploadError] = useState("")

  useEffect(() => {
    if (!uploading) return
    const hold = () => true
    holds.add(hold)
    return () => { holds.delete(hold) }
  }, [uploading])

  const logo = p.logo
  const pick = logo?.pick ?? "auto"
  const show = logo?.show
  const found = logo?.found
  const own = logo?.own
  const looked = logo?.mark !== undefined || logo?.at !== undefined

  const others = (logo?.list ?? []).filter(f => f.id !== found?.id || (pick === "file" && show?.id === f.id))
  if (pick === "file" && show && !others.some(f => f.id === show.id)) {
    others.unshift(show)
  }

  const choose = (nextPick: "auto" | "file" | "own" | "none", file?: string) => {
    setUploadError("")
    order("logo", { project: p.id, pick: nextPick, ...(file && { file }) })
  }

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ""
    if (!file) return
    setUploadError("")
    if (file.size === 0) { setUploadError("That file is empty."); return }
    if (file.size > MAX_LOGO_BYTES) { setUploadError("A logo may be at most 1 MB."); return }
    setUploading(true)
    try {
      const res = await fetch(`/logo/${encodeURIComponent(p.id)}`, { method: "POST", body: file })
      if (!res.ok) {
        const data = await res.json().catch(() => null) as { wrong?: unknown } | null
        setUploadError(typeof data?.wrong === "string" && data.wrong ? data.wrong : "That picture could not be used as a logo.")
      }
    } catch {
      setUploadError("Could not reach Ichor to upload the picture. Try again.")
    } finally {
      setUploading(false)
    }
  }

  const summary = !looked
    ? "Ichor has not looked in this repository for a logo yet. Until then, the sigil stays. A choice of yours stays until you change it."
    : !found
      ? others.length
        ? "Nothing sure was found in the repository, so the sigil stays. You can choose one of the pictures below or upload your own. A choice of yours stays until you change it."
        : "Nothing sure was found in the repository, so the sigil stays. You can upload your own picture. A choice of yours stays until you change it."
      : "Ichor found a logo in the repository. A choice of yours stays until you change it."

  return <section className="logo-section">
    <h2>Logo</h2>
    <p className="dim">{summary}</p>
    <div className="logo-previews" role="group" aria-label="Preview of what is shown now">
      <div className="logo-preview" data-ground="light">
        <WorkspaceLogo projectId={p.id} logoId={show?.id} size={48} surface="light" />
        <div><b>{p.name}</b><small>On light</small></div>
      </div>
      <div className="logo-preview" data-ground="dark">
        <WorkspaceLogo projectId={p.id} logoId={show?.id} size={48} surface="dark" />
        <div><b>{p.name}</b><small>On dark</small></div>
      </div>
    </div>

    <fieldset className="logo-choices">
      <legend>Choose a logo</legend>

      <label className="logo-choice" data-selected={pick === "auto" || undefined}>
        <input type="radio" name={groupName} value="auto" checked={pick === "auto"} onChange={() => choose("auto")} />
        <WorkspaceLogo projectId={p.id} logoId={found?.id} size={36} surface="plate" />
        <span className="logo-choice-text">
          <b>Found by itself</b>
          <small>{found ? `${found.path ?? "Repository picture"} (${describeLogoFile(found)})` : looked ? "Nothing sure found — keeps the sigil" : "Has not looked yet — keeps the sigil"}</small>
        </span>
      </label>

      {others.map(f => <label key={f.id} className="logo-choice" data-selected={(pick === "file" && show?.id === f.id) || undefined}>
        <input type="radio" name={groupName} value={`file:${f.id}`} checked={pick === "file" && show?.id === f.id} onChange={() => choose("file", f.id)} />
        <WorkspaceLogo projectId={p.id} logoId={f.id} size={36} surface="plate" />
        <span className="logo-choice-text">
          <b>{f.path ?? "Repository picture"}</b>
          <small>{describeLogoFile(f)}</small>
        </span>
      </label>)}

      <div className="logo-choice-own" data-selected={pick === "own" || undefined}>
        <label className="logo-choice logo-choice-own-radio" data-disabled={!own || undefined}>
          <input
            type="radio"
            name={groupName}
            value="own"
            checked={pick === "own"}
            disabled={!own}
            aria-label={own ? "Own picture" : "Own picture (upload a picture first)"}
            onChange={() => { if (own) choose("own") }}
          />
          {own
            ? <WorkspaceLogo projectId={p.id} logoId={own.id} size={36} surface="plate" />
            : <span className="logo-placeholder" aria-hidden="true"><Icon name="file" size={18} /></span>}
          <span className="logo-choice-text">
            <b>Own picture</b>
            <small>{own ? `Uploaded picture (${describeLogoFile(own)})` : "PNG, JPEG, WebP, GIF, ICO or SVG, at most 1 MB"}</small>
          </span>
        </label>
        <div className="logo-upload-bar">
          <input
            ref={fileRef}
            className="sr-only"
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif,image/x-icon,image/vnd.microsoft.icon,image/svg+xml,.png,.jpg,.jpeg,.webp,.gif,.ico,.svg"
            aria-label="Upload an own picture"
            onChange={e => void onFile(e)}
          />
          <button type="button" disabled={uploading} onClick={() => fileRef.current?.click()}>
            {uploading ? "Uploading…" : own ? "Replace picture" : "Upload a picture"}
          </button>
        </div>
      </div>

      <label className="logo-choice" data-selected={pick === "none" || undefined}>
        <input type="radio" name={groupName} value="none" checked={pick === "none"} onChange={() => choose("none")} />
        <Sigil kind="workspace" src={workspaceSigil(p.id)} size={36} />
        <span className="logo-choice-text">
          <b>No picture</b>
          <small>Always show the sigil</small>
        </span>
      </label>
    </fieldset>

    {uploadError && <p className="why" role="alert">{uploadError}</p>}
  </section>
}

function Models({ name, what, model, allowed, setModel, setAllowed }: { name: string; what: string; model: string; allowed: string[]; setModel: (m: string) => void; setAllowed: (l: string[]) => void }) {
  const [text, write] = useState("")
  const add = () => { const m = text.trim(); if (m && !allowed.includes(m)) setAllowed([...allowed, m]); write("") }
  return <div className="tier">
    <label><span>{name}<small>{what}</small></span><Field value={model} save={m => m ? setModel(m) : null} list="models" aria-label={`Model of the ${name}`} placeholder="provider/model:effort" /></label>
    <details>
      <summary>{allowed.length ? `${allowed.length} more allowed` : "No other model allowed"}</summary>
      <ul className="chips">{allowed.map(m => <li key={m}>{m}<button type="button" className="icon-button" aria-label={`Do not allow ${m}`} onClick={() => setAllowed(allowed.filter(x => x !== m))}><Icon name="close" size={12} /></button></li>)}</ul>
      <div className="joined"><input value={text} list="models" spellCheck={false} placeholder="provider/model:effort" aria-label={`Allow another model for ${name}`} onChange={e => write(e.target.value)} onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); add() } }} /><button type="button" onClick={add} disabled={!text.trim()}>Allow</button></div>
    </details>
  </div>
}

function RoutineRow({ r }: { r: Routine }) {
  const label = r.kind === "tidy" ? "Tidy up" : r.kind === "fresh" ? "Fresh start" : "Improve"
  return <li data-state={r.state}>
    <div><b>{label}</b><small>{short(r.at)}{r.state === "running" ? ", under way" : r.state === "failed" ? ", failed" : r.state === "undone" ? ", taken back" : r.ended && r.kind !== "fresh" ? `, took ${span(r.ended - r.at)}` : ""}</small>
      {r.state === "done" && !!r.undo?.length && <button className="quiet" onClick={() => order("routine.undo", { id: r.id })}>Undo</button>}</div>
    {r.changes?.length ? <ul>{r.changes.map((c, i) => <li key={i}>{c}</li>)}</ul> : r.state === "done" && <small>Nothing had to change.</small>}
    {r.why && <p className="why">{r.why}</p>}
  </li>
}

export function RoomSettings({ room }: { room: Room }) {
  const live = useLive()
  const owner = live.me?.role !== "guest"
  const invite = live.invite?.room === room.id ? live.invite.url : undefined
  const [copied, setCopied] = useState(false)
  const gods = live.project.filter(p => !p.archived).sort((a, b) => a.name.localeCompare(b.name))
  return <>
    <Top title={room.name} back={`r/${room.id}`} label="Back to the room" />
    <div className="page"><div className="column form">
      {owner && <section><h2>Room</h2>
        <label>Name<Field value={room.name} save={name => name ? order("room", { id: room.id, name }) : null} maxLength={60} /></label>
        <fieldset><legend>Gods in it</legend>{gods.map(p => <label key={p.id} className="check"><input type="checkbox" checked={room.gods.includes(p.id)} onChange={e => order("room", { id: room.id, gods: e.target.checked ? [...room.gods, p.id] : room.gods.filter(x => x !== p.id) })} /><Tile kind="workspace" id={p.id} size={20} /><span>{p.name}</span></label>)}</fieldset>
      </section>}
      <section><h2>People</h2>
        <ul className="people">{[...new Set([room.owner, ...room.members])].map(id => {
          const u = live.user.find(u => u.id === id)
          return <li key={id}><Person id={id} /><span><b>{u?.name ?? "Somebody"}{id === live.me?.id && " (you)"}</b><small>{id === room.owner || u?.role === "owner" ? "Owner" : "Guest"}{live.here[room.id]?.users.includes(id) ? ", here now" : ""}</small></span>
            {owner && id !== room.owner && <Sure className="quiet" ask="Remove from room?" onYes={() => order("room.kick", { id: room.id, user: id })}>Remove</Sure>}</li>
        })}
          {owner && room.expected?.map(email => <li key={email}><Person id={email} /><span><b>{email}</b><small>Can sign in, has not come yet</small></span>
            <Sure className="quiet" ask="Do not let in?" onYes={() => order("room.unadd", { id: room.id, email })}>Remove</Sure></li>)}</ul>
        {owner ? <>
          <form className="joined add-person" onSubmit={e => { e.preventDefault(); const form = e.currentTarget, email = String(new FormData(form).get("email")).trim(); if (email && order("room.add", { id: room.id, email })) form.reset() }}>
            <input name="email" type="email" required maxLength={254} placeholder="name@example.com" aria-label="Email address of the person" autoCapitalize="none" autoComplete="off" spellCheck={false} enterKeyHint="done" /><button className="go">Add</button>
          </form>
          <p className="dim">They sign in with TerraScale and this address, and see only the rooms they are in. Or make a link that lets in whoever has it, for seven days.</p>
          <button onClick={() => { setCopied(false); forgetInvite(); order("room.invite", { id: room.id }) }}><Icon name="plus" size={15} />Make an invitation link</button>
          {invite && <div className="notice"><p>Send this link to the person. It lets them into this room only.</p>
            <div className="joined"><input readOnly value={invite} aria-label="Invitation link" onFocus={e => e.target.select()} /><button onClick={() => void navigator.clipboard.writeText(invite).then(() => setCopied(true), () => setCopied(false))}>{copied ? "Copied" : "Copy"}</button></div></div>}
        </> : <Sure ask="Yes, leave this room" onYes={() => { if (order("room.leave", { id: room.id })) go("menu") }}>Leave the room</Sure>}
      </section>
      {owner && <section><h2>Archive</h2>
        {room.archived ? <>
          <p className="dim">This room is archived. Nobody can write here, and guests do not see it until it is back. Quests that were under way go on.</p>
          <button className="go" onClick={() => order("room", { id: room.id, archived: false })}>Bring it back</button>
        </> : <>
          <p className="dim">Nobody can write in an archived room, and guests do not see it until it is back. Quests that were under way go on.</p>
          <Sure ask="Archive this room?" onYes={() => order("room", { id: room.id, archived: true })}>Archive</Sure>
        </>}
      </section>}
    </div></div>
  </>
}

const STRENGTH_CHOICES: readonly [Strength, string][] = [
  ["none", "None"],
  ["calm", "Calm"],
  ["strong", "Strong"],
  ["wild", "Wild"],
]

export function Device({ section }: { section?: string }) {
  const live = useLive()
  const p = useSyncExternalStore(subscribePrefs, prefs)
  const plateRef = useRef<HTMLDivElement>(null)
  const addSectionRef = useRef<HTMLElement>(null)
  const addUrlRef = useRef<HTMLInputElement>(null)
  const owner = live.me?.role !== "guest"
  const settings = live.settings.find(s => s.id === "main")
  const archivedProjects = owner ? live.project.filter(x => x.archived).sort((a, b) => a.name.localeCompare(b.name)) : []
  const archivedRooms = owner ? live.room.filter(r => r.archived).sort((a, b) => a.name.localeCompare(b.name)) : []

  useEffect(() => {
    if (section !== "add" || !owner) return
    const raf = requestAnimationFrame(() => {
      addSectionRef.current?.scrollIntoView({ block: "start" })
      addUrlRef.current?.focus()
    })
    return () => cancelAnimationFrame(raf)
  }, [section, owner])

  const add = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget, data = new FormData(form)
    if (order("project", { url: String(data.get("url")).trim(), name: String(data.get("name")).trim() || undefined, branch: String(data.get("branch")).trim() || undefined })) form.reset()
  }
  return <>
    <Top title="Settings" back="menu" label="Back to the menu" always={false} />
    <div className="page"><div className="column form">
      <Notifications />
      <VoiceSettings />
      <section><h2>Effects and sound</h2>
        <div className="effects-strength">
          <span>Strength of effects</span>
          <div className="strength-group" role="group" aria-label="Strength of effects">
            {STRENGTH_CHOICES.map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={p.strength === value}
                onClick={() => savePrefs({ strength: value })}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <label className="switch">
          <input
            type="checkbox"
            role="switch"
            checked={p.sound}
            onChange={e => {
              const on = e.target.checked
              noteUserGesture()
              savePrefs({ sound: on })
              if (on) playPreviewSound("taken")
            }}
          />
          Play sounds on this device
        </label>
        {p.sound && (
          <label className="effects-volume">
            <span className="effects-volume-head">
              <span>Loudness</span>
              <output>{p.volume}%</output>
            </span>
            <input
              type="range"
              min={0}
              max={100}
              value={p.volume}
              aria-label="Loudness"
              onChange={e => savePrefs({ volume: Number(e.target.value) })}
              onPointerUp={() => playPreviewSound("task")}
              onKeyUp={() => playPreviewSound("task")}
            />
          </label>
        )}
        <div ref={plateRef} className="sample-plate" aria-label="Sample quest card">
          <div className="sample-plate-head">
            <span className="face" aria-hidden="true">
              <svg viewBox="0 0 64 64" width="32" height="32" xmlns="http://www.w3.org/2000/svg">
                <rect width="64" height="64" rx="14" fill="#14161b" />
                <path d="M32 10L48 32L32 54L16 32Z" fill="#d41328" />
                <path d="M32 17L42 32L32 47L22 32Z" fill="#ff5565" opacity="0.55" />
                <path d="M32 10L48 32L32 54L16 32Z" fill="none" stroke="#dde2eb" strokeWidth="2.5" />
              </svg>
            </span>
            <div className="sample-plate-title">
              <b>Quest 7: Sample card</b>
              <small>Sable, level 4 — try any moment below</small>
            </div>
          </div>
          <div className="sample-plate-way" data-way="" aria-hidden="true">
            <span className="way-start" />
            <span className="way-line filled" />
            <span className="way-node done" data-n="1">1</span>
            <span className="way-line filled" />
            <span className="way-node active" data-n="2">2</span>
            <span className="way-line" />
            <span className="way-node" data-n="3">3</span>
            <span className="way-line" />
            <span className="way-goal" data-goal="" />
          </div>
        </div>
        <div className="moment-grid" role="group" aria-label="Try each moment">
          {MOMENTS.map(m => (
            <button
              key={m.name}
              type="button"
              onClick={() => {
                noteUserGesture()
                sampleMoment(m.name, plateRef.current)
              }}
            >
              {m.label}
            </button>
          ))}
        </div>
      </section>
      {owner && <section><h2>God's folder</h2>
        <p className="dim">Where the God keeps its instructions, skills and delivered quest plans. Leave this empty to turn it off.</p>
        <label>Address of a Git repository<Field value={settings?.home ?? ""} save={url => order("home", { url })} placeholder="git@github.com:you/ichor-home.git" maxLength={500} /></label>
        {live.home?.state === "offline" && <p className="dim">Saved here. It goes to GitHub as soon as it answers.{live.home.pending > 0 ? ` (${live.home.pending} waiting)` : ""}</p>}
        {settings?.home && <div className="orders"><a className="button quiet" href="#folder">Open God's folder</a></div>}
      </section>}
      {owner && <section ref={addSectionRef} id="add-workspace"><h2>Add a workspace</h2>
        <form className="stack" onSubmit={add}>
          <label>Address of the repository<input ref={addUrlRef} name="url" required placeholder="https://github.com/you/app" autoCapitalize="none" spellCheck={false} /></label>
          <div className="two"><label>Name<input name="name" placeholder="From the address" maxLength={60} /></label><label>Main branch<input name="branch" placeholder="main" autoCapitalize="none" spellCheck={false} /></label></div>
          <div className="orders"><button className="go">Add the workspace</button></div>
        </form>
      </section>}
      {owner && (archivedProjects.length > 0 || archivedRooms.length > 0) && <section><h2>Archive</h2>
        <ul className="archive-list">
          {archivedProjects.map(x => <li key={x.id}>
            <Tile kind="workspace" id={x.id} size={32} surface="plate" />
            <span><a href={`#w/${x.id}`}><b>{x.name}</b></a><small>Workspace{x.archived ? `, archived ${short(x.archived)}` : ""}</small></span>
            <div className="orders">
              <a className="button quiet" href={`#w/${x.id}`}>Read</a>
              <button onClick={() => order("project", { id: x.id, archived: false })}>Bring back</button>
            </div>
          </li>)}
          {archivedRooms.map(r => <li key={r.id}>
            <Tile kind="room" id={r.id} size={32} />
            <span><a href={`#r/${r.id}`}><b>{r.name}</b></a><small>Room{r.archived ? `, archived ${short(r.archived)}` : ""}</small></span>
            <div className="orders">
              <a className="button quiet" href={`#r/${r.id}`}>Read</a>
              <button onClick={() => order("room", { id: r.id, archived: false })}>Bring back</button>
            </div>
          </li>)}
        </ul>
      </section>}
      <section><h2>Account</h2>
        {live.me && <ul className="people"><li><Person id={live.me.id} /><span><b>{live.me.name || "The owner"}</b><small>{live.me.email ? `${live.me.email}, ` : ""}{live.me.role === "guest" ? "guest" : "owner"}</small></span></li></ul>}
        <form method="post" action="/auth/logout"><button>Sign out</button></form>
        <p><small>{live.store ? live.store.ok ? live.store.kind === "file" ? "Everything is kept in a file on the server." : "Everything is kept at TerraScale." : "The store does not answer. Changes are kept and sent later." : ""}</small></p>
        <p><small>Version {live.version.slice(0, 9) || "unknown"}</small></p>
      </section>
    </div></div>
  </>
}
