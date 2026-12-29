/** God threads wait for beta. A worker never substitutes for it. */
import { adoptGodHandoff } from "./god-handoff.ts"
import { GOD_HOME } from "./server-role.ts"
import { privateTable } from "./private-store.ts"
import * as relay from "./relay.ts"
import { projectReposDigest } from "./repos.ts"
import { forGods, room, run } from "./servers.ts"
import { all, get, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Project, Server } from "./types.ts"

export const homeTiming = { lookMs: 30_000, fetchMs: 10 * 60_000, tokenMs: 30 * 86_400_000 }

/** Homes on which the code of a workspace lies already. Persisted in private_kv so restarts never stall or evict Gods. */
const has = new Map<string, { at: number; digest?: string }>()
const checkedHandoffs = new Set<string>()
const readyTable = privateTable<{ at: number; digest?: string }>("gods_home_ready")
const key = (s: Server, p: Project) => `${s.id} ${p.id}`
const readyAt = (s: Server, p: Project) => {
  const k = key(s, p)
  const want = projectReposDigest(p)
  let rec = has.get(k)
  if (!rec) {
    rec = readyTable.get(k)
    if (rec) has.set(k, rec)
  }
  if (!rec) return undefined
  // Legacy entries without digest remain valid for single-repo projects; multi-repo changes trigger a fresh clone.
  if (rec.digest !== undefined ? rec.digest !== want : (p.repos?.length ?? 0) > 0) return undefined
  return rec.at
}
const markReady = (s: Server, p: Project, at = Date.now()) => {
  const k = key(s, p)
  const rec = { at, digest: projectReposDigest(p) }
  has.set(k, rec)
  readyTable.set(k, rec)
}

/** Forces beta-gods to re-prepare a workspace after its repository list changes. */
export function invalidateHome(projectId: string) {
  for (const k of [...has.keys()]) if (k.endsWith(` ${projectId}`)) has.delete(k)
  for (const [k] of readyTable.entries()) if (k.endsWith(` ${projectId}`)) readyTable.del(k)
}

const answers = (s: Server) => !!s.load?.online && Date.now() - s.load.at < 60_000

/** Whether the God of this workspace may work there. A home takes the God of every workspace, whatever its rule says about other work. */
export const takesGod = (p: Project, s: Server) => !p.archived && forGods(s)

type Can = (s: Server) => boolean

export function staysAt(p: Project, s: Server, can: Can): boolean {
  return takesGod(p, s) && s.on && answers(s) && can(s) && room(s) > 0
}

export function placeGod(p: Project, model: string, can: Can, occupancy?: Parameters<typeof room>[2]): Server | { full: string; cause: "owner" | "room" } {
  const s = get("server", GOD_HOME)
  if (!s?.on || !takesGod(p, s)) return { full: "The God needs beta-gods enabled.", cause: "owner" }
  if (!answers(s)) return { full: "The God is waiting for beta to come online.", cause: "room" }
  if (!can(s)) return { full: `Beta cannot run ${model}. Choose another model for the God.`, cause: "owner" }
  if (readyAt(s, p) === undefined) return { full: "Beta is preparing this workspace.", cause: "room" }
  if (!room(s, undefined, occupancy)) return { full: "The God is waiting for room on beta.", cause: "room" }
  return s
}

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
  if (!forGods(s) || !s.on) return
  await login(s)
  const todo = all("project").filter(p => !p.archived && (
    Date.now() - (readyAt(s, p) ?? 0) >= homeTiming.fetchMs ||
    (!checkedHandoffs.has(p.id) && [p.god, p.memberGod].some(r => r?.ended && r.server !== s.id))
  ))
  for (let i = 0; i < todo.length; i += 4) {
    await Promise.all(todo.slice(i, i + 4).map(async p => {
      try {
        await t3.ready(s, p)
        markReady(s, p)
        await adoptGodHandoff(s, p)
        checkedHandoffs.add(p.id)
      } catch (e) { console.error(`The home of the Gods does not have ${p.name}:`, e instanceof Error ? e.message : e) }
    }))
  }
}

export async function homeKeeper(signal?: AbortSignal): Promise<void> {
  while (!signal?.aborted) {
    await Promise.all(all("server").filter(s => s.on && forGods(s) && answers(s)).map(s =>
      prepare(get("server", s.id) ?? s).catch(e => console.error(`The home of the Gods ${s.id}:`, e instanceof Error ? e.message : e))))
    await Bun.sleep(has.size ? homeTiming.lookMs : 3_000)
  }
}
