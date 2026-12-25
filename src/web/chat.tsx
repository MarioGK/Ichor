/** The one endless chat with a God, or a room with several people and Gods. */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import type { Media, Message, Project, Quest, Room } from "../types.ts"
import { Composer, Outbox } from "./composer.tsx"
import { order, useLive, type State } from "./live.ts"
import { Markdown } from "./markdown.tsx"
import { QuestCard } from "./quest.tsx"
import { clock, day, go, Icon, mark, needs, Person, safeLink, size, Tile } from "./ui.tsx"

type Item = { at: number; id: string; message?: Message; quest?: Quest }
const turnOf = (p: Project, room?: Room) => room ? p.halls?.[room.id] : p.god

export function Chat({ project, room }: { project?: Project; room?: Room }) {
  const live = useLive()
  const guest = live.me?.role === "guest"
  const archived = !!(room ? room.archived : project?.archived)
  const gods = room ? room.gods.map(id => live.project.find(p => p.id === id && !p.archived)).filter((p): p is Project => !!p) : project ? [project] : []
  const members = room ? [...new Set([room.owner, ...room.members])] : []
  const messages = live.message.filter(m => room ? m.room === room.id : m.project === project!.id && !m.room)
  const quests = live.quest.filter(q => room ? q.room === room.id : q.project === project!.id)
  const projects = room ? room.gods : [project!.id]
  // Older messages exist when the newest 300 are full.
  // Only the owner can ask for them.
  const full = guest ? (room && !live.first[room.id] && live.message.filter(m => m.room === room.id).length >= 300 ? [room.id] : []) : projects.filter(id => !live.first[id] && live.message.filter(m => m.project === id).length >= 300)
  const since = full.length ? Math.min(...messages.map(m => m.at)) : 0
  const items: Item[] = [
    ...messages.map(m => ({ at: m.at, id: m.id, message: m })),
    ...quests.filter(q => (q.at ?? 0) >= since).map(q => ({ at: q.at ?? Number.MAX_SAFE_INTEGER, id: q.id, quest: q })),
  ].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))

  const nameOf = (id?: string) => live.user.find(u => u.id === id)?.name
  const named = room ? [...gods.map(p => p.name), ...members.map(nameOf).filter((n): n is string => !!n)] : []
  // Nobody calls themself.
  const names = named.filter(n => n !== live.me?.name)
  const thinking = gods.flatMap(p => { const run = turnOf(p, room); return run && !run.ended ? [{ p, run }] : [] })
  const here = room ? live.here[room.id] : undefined
  const typing = (here?.typing ?? []).filter(id => id !== live.me?.id).map(id => nameOf(id) ?? "Somebody")
  const waiting = guest || project?.archived ? 0 : quests.filter(q => needs(q) && !live.project.find(p => p.id === q.project)?.archived).length
  // In a room a message is for the God that is named, else for the first one.
  const target = (text: string) => room
    ? { room: room.id, project: (gods.find(p => text.toLowerCase().includes(`@${p.name.toLowerCase()}`)) ?? gods[0])?.id ?? room.gods[0] }
    : { project: project!.id }
  const chat = room ? `r:${room.id}` : project!.id
  const typed = useRef(0)
  const title = room ? room.name : project!.name

  return <main className="chatpane">
    <header className="bar-top">
      <button className="icon-button back" aria-label="All chats" onClick={() => go("menu")}><Icon name="back" /></button>
      <Tile kind={room ? "room" : "workspace"} id={room?.id ?? project!.id} />
      <div className="who">
        <h1>{title}</h1>
        {room
          ? <small className="members">{gods.map(p => <span key={p.id} className="god">{p.name}’s God</span>)}{members.map(id => <span key={id} data-here={here?.users.includes(id) || undefined}>{id === live.me?.id ? "You" : nameOf(id) ?? "Somebody"}</span>)}</small>
          : <small>{project!.url?.replace(/^(https:\/\/|ssh:\/\/|git@)/, "").replace(/\.git$/, "")}</small>}
      </div>
      <button className="to-board" onClick={() => go(`${room ? "r" : "w"}/${room?.id ?? project!.id}/board`)}><Icon name="quests" />Quests{waiting > 0 && <b className="count">{waiting}</b>}</button>
      {(room || !guest) && <button className="icon-button" aria-label={room ? "Settings of the room" : "Settings of the workspace"} title={room ? "Room" : "Workspace settings"} onClick={() => go(`${room ? "r" : "w"}/${room?.id ?? project!.id}/setup`)}><Icon name="tune" /></button>}
    </header>

    <Scroll key={room?.id ?? project!.id} count={items.length} first={items[0]?.id}
      older={full.length ? () => { for (const id of full) order("older", { ...(guest ? { room: id } : { project: id }), before: Math.min(...live.message.filter(m => (guest ? m.room : m.project) === id).map(m => m.at)) }) } : undefined}>
      {!items.length && <div className="hello">
        <img src={mark} alt="" width={88} height={88} />
        <h2>{title}</h2>
        <p>{room ? gods.length > 1 ? "Write to the people here, or name a God with @ to ask it for something." : "Write here. Everybody in the room reads it, and the God listens." : "I am the God of this workspace. Tell me what you need, and I make quests of it."}</p>
      </div>}
      {items.map((it, i) => {
        const before = items[i - 1]
        const newDay = it.at !== Number.MAX_SAFE_INTEGER && (!before || new Date(before.at).toDateString() !== new Date(it.at).toDateString())
        return <div key={it.id} className="item">
          {newDay && <p className="day"><span>{day(it.at)}</span></p>}
          {it.quest ? <QuestCard q={it.quest} /> : <Bubble m={it.message!} live={live} names={named} inRoom={!!room} follows={!newDay && !!before?.message && before.message.from === it.message!.from && before.message.by === it.message!.by && before.message.project === it.message!.project && it.at - before.at < 300_000} />}
        </div>
      })}
      {thinking.map(({ p, run }) => <p key={p.id} className="thinking" role="status"><i /><i /><i />
        <span>{room ? `The God of ${p.name}` : "The God"} is reading{run.server ? `, on ${run.server}` : ""}</span>
        {safeLink(run.link) && <a className="thread" href={safeLink(run.link)} target="_blank" rel="noreferrer">Thread<Icon name="out" size={12} /></a>}
      </p>)}
      {typing.length > 0 && <p className="typing" role="status">{typing.join(", ")} {typing.length === 1 ? "is" : "are"} typing</p>}
    </Scroll>

    {archived ? <>
      <Outbox chat={chat} open={live.state === "open"} />
      <div className="archived-bar" role="status">
        <p>{room ? "This room is archived. Nobody can write here. Quests that were under way go on." : "This workspace is archived. Nothing runs."}</p>
        {!guest && <button className="go" onClick={() => order(room ? "room" : "project", { id: room ? room.id : project!.id, archived: false })}>Bring it back</button>}
      </div>
    </> : <Composer chat={chat} target={target} names={names} speech={live.speech} open={live.state === "open"}
      placeholder={!room ? `Write to ${title}` : gods.length > 1 ? `@${gods[0]!.name} asks its God` : "Write here"}
      onTyping={room ? () => { if (Date.now() - typed.current > 2000 && live.state === "open") { typed.current = Date.now(); order("typing", { room: room.id }) } } : undefined} />}
  </main>
}

/** Stays at the end while somebody follows it, and stays where they are when they read further up. */
function Scroll({ children, count, first, older }: { children: ReactNode; count: number; first?: string; older?: () => void }) {
  const box = useRef<HTMLDivElement>(null), inner = useRef<HTMLDivElement>(null)
  const stuck = useRef(true), height = useRef(0), seen = useRef({ first, count })
  const [fresh, setFresh] = useState(false)
  const down = () => { stuck.current = true; setFresh(false); box.current!.scrollTop = box.current!.scrollHeight }
  useLayoutEffect(() => {
    const b = box.current!
    // Older messages came in above: what was read stays in its place.
    if (seen.current.first !== first && !stuck.current && b.scrollTop < 200) b.scrollTop += b.scrollHeight - height.current
    else if (count > seen.current.count && !stuck.current) setFresh(true)
    seen.current = { first, count }
    height.current = b.scrollHeight
  })
  // Pictures that load and cards that grow must not push the end out of sight.
  useEffect(() => {
    const watch = new ResizeObserver(() => { if (stuck.current) down(); height.current = box.current!.scrollHeight })
    watch.observe(inner.current!); watch.observe(box.current!)
    return () => watch.disconnect()
  }, [])
  return <div className="scroller">
    <div ref={box} className="chat" role="log" aria-label="Messages" tabIndex={0} onScroll={e => {
      const b = e.currentTarget
      stuck.current = b.scrollHeight - b.scrollTop - b.clientHeight < 80
      if (stuck.current) setFresh(false)
    }}>
      <div ref={inner} className="stream">
        {older && <button className="quiet older" onClick={older}>Show earlier messages</button>}
        {children}
      </div>
    </div>
    {fresh && <button className="fresh" onClick={down}>New messages<Icon name="down" size={14} /></button>}
  </div>
}

function Bubble({ m, live, names, inRoom, follows }: { m: Message; live: State; names: string[]; inRoom: boolean; follows: boolean }) {
  const god = m.from === "god"
  const user = god ? undefined : live.user.find(u => u.id === m.by)
  const from = live.project.find(p => p.id === m.by)
  const mine = !god && !from && (!m.by || m.by === live.me?.id)
  const own = live.project.find(p => p.id === m.project)
  const author = from ? `The God of ${from.name}` : god ? (inRoom ? `The God of ${own?.name ?? "a workspace"}` : "God") : user?.name ?? "Somebody"
  const quest = m.quest ? live.quest.find(q => q.id === m.quest) : undefined
  return <div className="msg" data-from={mine ? "me" : god || from ? "god" : "them"} data-follows={follows || undefined}>
    {!mine && !follows && <p className="author">{god || from ? <img className="sigil" src={mark} alt="" width={24} height={24} /> : <Person id={user?.id ?? m.by} size={24} />}<b>{author}</b><time>{clock(m.at)}</time></p>}
    <div className="body">
      {m.text && <Markdown text={m.text} names={names} />}
      {m.media?.map(id => <Attachment key={id} id={id} media={live.media.find(x => x.id === id)} />)}
    </div>
    {mine && <p className="meta"><time>{clock(m.at)}</time><Note m={m} live={live} /></p>}
    {!mine && !god && m.note && <p className="meta"><Note m={m} live={live} /></p>}
    {god && quest && <p className="meta"><QuestLink q={quest}>{`Quest ${quest.n}: ${quest.title}`}</QuestLink></p>}
  </div>
}

function QuestLink({ q, children }: { q: Quest; children: string }) {
  const live = useLive()
  return live.me?.role === "guest" ? <span>{children}</span> : <a href={`#w/${q.project}/board/${q.id}`}>{children}</a>
}

/** What became of a message: still open on the God's board, or a quest, an answer or a reason why not. */
function Note({ m, live }: { m: Message; live: State }) {
  if (m.state === "failed") return <span className="note-failed">Not answered</span>
  const p = live.project.find(p => p.id === m.project)
  const run = m.room ? p?.halls?.[m.room] : p?.god
  if (m.note === "open") return <span className="note-open">{run && m.missed ? "Open, the God is asked again" : "Open"}</span>
  const b = m.became
  if (!b) return null
  const q = b.quest ? live.quest.find(q => q.id === b.quest) : undefined
  // A guest hears of a quest without its number.
  if (q) return <span><QuestLink q={q}>{b.kind === "steer" ? `Added to quest ${q.n ?? "on the board"}` : q.n !== undefined ? `Became quest ${q.n}` : "Became a quest"}</QuestLink></span>
  return <span>{b.kind === "answer" ? "Answered" : b.kind === "dropped" ? `Set aside${b.why ? `: ${b.why}` : ""}` : "On a quest"}</span>
}

function Attachment({ id, media }: { id: string; media?: Media }) {
  const url = `/media/${encodeURIComponent(id)}`, type = media?.type ?? ""
  if (/^image\/(?!svg)/.test(type)) return <a className="shot" href={url} target="_blank" rel="noreferrer"><img src={url} alt={media!.name} loading="lazy" /></a>
  if (type.startsWith("audio/")) return <audio src={url} controls preload="metadata" aria-label={media!.name} />
  if (type.startsWith("video/")) return <video src={url} controls preload="metadata" playsInline aria-label={media!.name} />
  return <a className="attached" href={url} target="_blank" rel="noreferrer"><Icon name="file" /><span><b>{media?.name ?? "Attached file"}</b>{media && <small>{size(media.size)}</small>}</span></a>
}
