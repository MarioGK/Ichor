/**
 * Whether Ichor's key for GitHub may push to the repository of a workspace. It is asked before a machine is made, the way
 * a push asks first, because a public repository can be read with any key and GitHub's own "permissions" speak of the
 * person and not of the key. Nothing is changed by asking.
 */
import { appChange, NoToken, repoOf, tokenFor } from "./github.ts"
import { all, secret } from "./store.ts"
import type { Project } from "./types.ts"

const GITHUB = (process.env.ICHOR_GITHUB_URL ?? "https://github.com").replace(/\/+$/, "")
const GOOD_MS = 60 * 60_000, BAD_MS = 10 * 60_000, LOST_MS = 60_000

export type Reach = { ok: boolean; why?: string; /** Nobody answered, so it says nothing about the key. */ lost?: boolean }

export async function tryKey(url: string, key: string): Promise<Reach> {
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
    return { ok: false, why: `The key for GitHub may not write to ${name} (${r.status}), so no machine is rented for this workspace.` }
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
    const way = await tokenFor(name, "write"), r = await tryKey(url, way.token)
    return r.ok || r.lost || !way.why ? r : { ...r, why: `${way.why} ${r.why}` }
  } catch (e) {
    const no = e instanceof NoToken ? e : undefined
    return { ok: false, lost: !no || no.lack === "quiet", why: no?.message ?? "GitHub does not answer right now." }
  }
}

const known = new Map<string, Reach & { at: number; key: string }>()
const asking = new Set<string>()

/** What is known now. Asks again by itself when that is old; until the first answer it is not known. */
export function reach(p: Pick<Project, "url">): Reach | undefined {
  const old = known.get(p.url)
  const mark = `${appChange()} ${Bun.hash(secret("GITHUB_TOKEN") ?? "")}`
  const fresh = old?.key === mark && Date.now() - old.at < (old.ok ? GOOD_MS : old.lost ? LOST_MS : BAD_MS)
  if (!fresh && !asking.has(p.url)) {
    asking.add(p.url)
    void tryWay(p.url).then(r => {
      // A moment without GitHub does not take away what was known.
      known.set(p.url, { ...(r.lost && old?.ok && old.key === mark ? { ok: true } : r), at: r.lost ? Date.now() - GOOD_MS + LOST_MS : Date.now(), key: mark })
      if (known.size > 200) for (const url of known.keys()) if (!all("project").some(p => p.url === url)) known.delete(url)
    }).finally(() => asking.delete(p.url))
  }
  return old?.key === mark ? { ok: old.ok, why: old.why, lost: old.lost } : undefined
}
