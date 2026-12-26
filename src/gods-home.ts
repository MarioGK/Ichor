/**
 * The home of the Gods: a server that is kept for them ("Gods only" in the settings). All Gods work there, of the owner and of members,
 * so that no quest makes them slow. Only while no home answers or has memory left a God goes to another server, and it comes back
 * with its next turn. A God that moves begins a thread there, with its chat, its memory and what it had not finished.
 */
import { privateTable } from "./private-store.ts"
import * as relay from "./relay.ts"
import { allowed, forGods, place, room, run, takes, tight } from "./servers.ts"
import { all, get, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Project, Server } from "./types.ts"

/** A home that is away for so short, such as after a start of Ichor or of T3 Code, is waited for: a move there and back costs more. */
export const homeTiming = { waitMs: 20_000, lookMs: 30_000, fetchMs: 10 * 60_000, tokenMs: 30 * 86_400_000 }

/** Homes on which the code of a workspace lies already. Persisted in private_kv so restarts never stall or evict Gods. */
const has = new Map<string, number>()
const readyTable = privateTable<{ at: number }>("gods_home_ready")
const key = (s: Server, p: Project) => `${s.id} ${p.id}`
const readyAt = (s: Server, p: Project) => {
  const k = key(s, p)
  const mem = has.get(k)
  if (mem !== undefined) return mem
  const saved = readyTable.get(k)?.at
  if (saved !== undefined) { has.set(k, saved); return saved }
  return undefined
}
const markReady = (s: Server, p: Project, at = Date.now()) => {
  const k = key(s, p)
  has.set(k, at)
  readyTable.set(k, { at })
}
const away = new Map<string, number>()
const answers = (s: Server) => !!s.load?.online && Date.now() - s.load.at < 60_000

/** Whether the God of this workspace may work there. A home takes the God of every workspace, whatever its rule says about other work. */
export const takesGod = (p: Project, s: Server) => forGods(s) ? !p.archived : takes(p, s)

type Can = (s: Server) => boolean
const homes = (can: Can) => all("server").filter(s => s.on && forGods(s) && can(s))
const ready = (p: Project, can: Can) => homes(can).filter(s => answers(s) && readyAt(s, p) !== undefined && room(s) > 0).sort((a, b) => room(b) - room(a))[0]

/** Whether the God goes on where it is. */
export function staysAt(p: Project, s: Server, can: Can): boolean {
  if (!s.on || !s.load?.online || !takesGod(p, s) || !can(s)) return false
  if (!forGods(s)) return !ready(p, can)
  // Without memory it leaves its home, but only when there is a place for it.
  return !tight(s) || "full" in elsewhere(p, undefined, can, true)
}

/** A home that will answer in a moment. */
export function soonHome(p: Project, can: Can, old?: string): boolean {
  if (ready(p, can)) return false
  const now = Date.now()
  let soon = false
  for (const s of homes(can)) {
    // Only for a God that lives there. Another one is quicker where it is.
    if (answers(s) || s.id !== old) { away.delete(s.id); continue }
    const since = away.get(s.id) ?? now
    away.set(s.id, since)
    if (now - since < homeTiming.waitMs) soon = true
  }
  return soon
}

function elsewhere(p: Project, model: string | undefined, can: Can, ask = false) {
  // Its thread goes on for days, so it lives on a rented machine only where no own server is allowed.
  const own = all("server").some(s => s.on && !s.rented && allowed(p, s))
  return place(p, undefined, model, s => can(s) && (!s.rented || !own), ask)
}
/** Where a God begins a new thread. */
export const placeGod = (p: Project, model: string, can: Can) => ready(p, can) ?? elsewhere(p, model, can)

// --- What keeps a home ready ---

const TOKEN = `f=~/.ichor/git-token; [ -e ~/.ichor/wants-git ] || { echo @own; exit 0; }
echo "@near $(head -c 200 ~/.ichor/wants-git)"
[ -s "$f" ] && echo "@has $(tr -d '\\n' < "$f" | sha256sum | cut -d' ' -f1)" || echo "@has none"`
const GIVE = `set -e; umask 077; mkdir -p ~/.ichor; IFS= read -r token; printf %s "$token" > ~/.ichor/git-token.new; mv ~/.ichor/git-token.new ~/.ichor/git-token
git config --global --replace-all "credential.$ORIGIN.helper" '!f() { [ "$1" != get ] || printf "username=ichor\\npassword=%s\\n" "$(cat ~/.ichor/git-token)"; }; f'
git config --global --unset-all "url.$ORIGIN/relay/git/.insteadOf" || true
for u in https://github.com/ git@github.com: ssh://git@github.com/; do git config --global --add "url.$ORIGIN/relay/git/.insteadOf" "$u"; done
git config --global user.name Ichor; git config --global user.email ichor@localhost`

/** What has no login at GitHub has none for models either. So the names of the models there are those of a rented machine. */
function proxied(s: Server, yes: boolean) {
  const now = get("server", s.id)
  if (!now || !!now.proxied === yes) return
  const { proxied: _, ...rest } = now
  save("server", yes ? { ...rest, proxied: true } : rest)
}

/** A home without a login at GitHub gets a token that is worth something only at Ichor, only for repositories, and only while it is a home. */
async function login(s: Server) {
  const r = await run(s, TOKEN, {}, "", 15_000)
  if (/^@own$/m.test(r.out)) return proxied(s, false)
  const hash = r.out.match(/^@has (\S+)$/m)?.[1]
  if (!hash) throw new Error(r.err || "It does not say how it gets repositories.")
  proxied(s, true)
  if (relay.same(relay.homeKey(s), "git", hash, homeTiming.tokenMs)) return
  // A home beside Ichor knows a nearer way to it than the public address.
  const near = r.out.match(/^@near (https?:\/\/[\w.:-]+)$/m)?.[1]
  const origin = (near ?? process.env.ICHOR_ORIGIN ?? "").replace(/\/+$/, "")
  if (!origin) throw new Error("Ichor has no address for it (ICHOR_ORIGIN).")
  // On stdin, so that it stands in no list of processes.
  const given = await run(s, GIVE, { ORIGIN: origin }, `${relay.issue(relay.homeKey(s), "git", homeTiming.tokenMs)}\n`, 15_000)
  if (!given.ok) throw new Error(given.err || "It did not take its token.")
}

/** Says what a home needs, does it, and says what went wrong. */
export async function prepare(s: Server) {
  await login(s)
  const todo = all("project").filter(p => !p.archived && Date.now() - (readyAt(s, p) ?? 0) >= homeTiming.fetchMs)
  for (let i = 0; i < todo.length; i += 4) {
    await Promise.all(todo.slice(i, i + 4).map(async p => {
      try {
        await t3.ready(s, p)
        markReady(s, p)
      } catch (e) { console.error(`The home of the Gods does not have ${p.name}:`, e instanceof Error ? e.message : e) }
    }))
  }
}

export async function homeKeeper(): Promise<never> {
  for (;;) {
    await Promise.all(all("server").filter(s => s.on && forGods(s) && answers(s)).map(s =>
      prepare(get("server", s.id) ?? s).catch(e => console.error(`The home of the Gods ${s.id}:`, e instanceof Error ? e.message : e))))
    await Bun.sleep(has.size ? homeTiming.lookMs : 3_000)
  }
}
