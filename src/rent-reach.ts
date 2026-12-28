/**
 * Whether Ichor (its app at GitHub, or the personal key where there is no app) may push to the repository of a workspace. It is asked before a machine is made, the way
 * a push asks first, because a public repository can be read with any key and GitHub's own "permissions" speak of the
 * person and not of the key. Nothing is changed by asking.
 */
import { appChange, known as knownApp, NoToken, repoOf, tokenFor } from "./github.ts"
import { projectRepos } from "./repos.ts"
import { all, secret } from "./store.ts"
import type { Project } from "./types.ts"

const GITHUB = (process.env.ICHOR_GITHUB_URL ?? "https://github.com").replace(/\/+$/, "")
const GOOD_MS = 60 * 60_000, BAD_MS = 10 * 60_000, LOST_MS = 60_000

export type Reach = { ok: boolean; why?: string; /** Nobody answered, so it says nothing about the key. */ lost?: boolean; /** GitHub does not know the key at all, whatever the repository. */ dead?: boolean }
export const DEAD = "GitHub does not know Ichor's key any more (401). It was deleted, replaced or has run out, so no machine can be rented until there is a new one."

export async function tryKey(url: string, key: string, app = false): Promise<Reach> {
  const name = repoOf(url)
  if (!name) return { ok: false, why: "Rented machines only work with repositories at GitHub." }
  try {
    const r = await fetch(`${GITHUB}/${name}.git/info/refs?service=git-receive-pack`, {
      headers: { authorization: `Basic ${Buffer.from(`x-access-token:${key}`).toString("base64")}` },
      redirect: "manual", signal: AbortSignal.timeout(15_000),
    })
    await r.body?.cancel()
    if (r.status === 200) return { ok: true }
    if (r.status === 429 || r.status >= 500) return { ok: false, lost: true, why: `GitHub does not answer right now (${r.status}).` }
    if (r.status === 401) return { ok: false, dead: true, why: DEAD }
    return { ok: false, why: `${app ? "The Ichor app works, but it" : "Ichor's key for GitHub works, but it"} may not write to ${name} (${r.status}), so no machine is rented for this workspace.` }
  } catch {
    // The words of a failed fetch may repeat what was sent.
    return { ok: false, lost: true, why: "GitHub does not answer right now." }
  }
}

/** The way that the relay would take: a token of the Ichor app, or the personal key. */
async function tryWay(url: string): Promise<Reach> {
  const name = repoOf(url)
  if (!name) return { ok: false, why: "Rented machines only work with repositories at GitHub." }
  try {
    const way = await tokenFor(name, "write"), r = await tryKey(url, way.token, way.by === "app")
    // Once there is an app, a dead personal key says something about this repository only, and what the app needs is what counts.
    if (r.dead && knownApp()) return { ok: false, why: way.why ?? "GitHub refused the token of the Ichor app." }
    return r.ok || r.lost || !way.why ? r : { ...r, why: `${r.why} ${way.why}` }
  } catch (e) {
    const no = e instanceof NoToken ? e : undefined
    return { ok: false, lost: !no || no.lack === "quiet", why: no?.message ?? "GitHub does not answer right now." }
  }
}

const known = new Map<string, Reach & { at: number; key: string }>()
const asking = new Set<string>()

function reachUrl(url: string): Reach | undefined {
  const old = known.get(url)
  const mark = `${appChange()} ${Bun.hash(secret("GITHUB_TOKEN") ?? "")}`
  const fresh = old?.key === mark && Date.now() - old.at < (old.ok ? GOOD_MS : old.lost ? LOST_MS : BAD_MS)
  if (!fresh && !asking.has(url)) {
    asking.add(url)
    void tryWay(url).then(r => {
      // A moment without GitHub does not take away what was known.
      known.set(url, { ...(r.lost && old?.ok && old.key === mark ? { ok: true } : r), at: r.lost ? Date.now() - GOOD_MS + LOST_MS : Date.now(), key: mark })
      if (known.size > 200) for (const u of known.keys()) if (!all("project").some(p => projectRepos(p).some(x => x.url === u))) known.delete(u)
    }).finally(() => asking.delete(url))
  }
  return old?.key === mark ? { ok: old.ok, why: old.why, lost: old.lost, dead: old.dead } : undefined
}

/** What is known now. Asks again by itself when that is old; until the first answer it is not known. */
export function reach(p: Pick<Project, "url" | "repos"> & Partial<Pick<Project, "branch" | "live" | "name">>): Reach | undefined {
  const urls = [p.url, ...(p.repos ?? []).map(r => r.url)]
  let unknown = false
  for (const url of urls) {
    const r = reachUrl(url)
    if (!r) { unknown = true; continue }
    if (!r.ok) return r
  }
  return unknown ? undefined : { ok: true }
}
