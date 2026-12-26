/** What runs here, which keys are there, and the download of one's own data. */
import { $ } from "bun"
import { belongs } from "./access.ts"
import { session, tooMany, type Me } from "./auth.ts"
import { defaults } from "./elastic.ts"
import { appThere, ask, nameOf, tokenFor } from "./github.ts"
import { partOf } from "./shared.ts"
import { seen } from "./member.ts"
import { kinds } from "./schema.ts"
import { hide } from "./secret.ts"
import { all, get, save, secret } from "./store.ts"
import type { Docs, Kind } from "./types.ts"

const KEEP = 10, NEWS = 5
/** The first lines of what came in, the newest first. Joining branches and half-done work is no news. */
export const news = (messages: string[]) => [...new Set(messages.map(m => hide(m.split("\n")[0]!.trim())).filter(m => m && !/^(?:merge|join|wip)\b/i.test(m)).map(m => m.length > 240 ? `${m.slice(0, 239)}…` : m))].slice(0, NEWS)

/** What is between two versions, as GitHub knows it: a release holds only its own last commit, which mostly just joins two branches. */
async function between(before: string | undefined, version: string): Promise<string[]> {
  const repo = nameOf(process.env.ICHOR_REPO ?? "https://github.com/MarioGK/Ichor")
  if (!repo) return []
  const { token } = await tokenFor(repo, "read")
  const r = await ask(before ? `/repos/${repo}/compare/${before}...${version}` : `/repos/${repo}/commits?sha=${version}&per_page=20`, { token })
  const list = (before ? [...(r.data?.commits ?? [])].reverse() : r.data) as { commit?: { message?: string } }[]
  return r.status === 200 && Array.isArray(list) ? news(list.map(c => c.commit?.message ?? "")) : []
}

/** Remembers since when this version runs, and what is new in it. It never holds up the start, and is not told twice. */
export async function noteVersion(version: string, cwd = `${import.meta.dir}/..`, look = between) {
  const settings = get("settings", "main")
  const versions = settings?.versions ?? []
  const current = versions[0]?.version === version ? versions[0] : undefined
  if (version === "dev" || current?.news) return
  const at = current?.at ?? Date.now()
  const older = versions.filter(v => v.version !== version)
  if (!current) save("settings", {
    rent: { ...defaults }, ...settings, id: "main",
    versions: [{ version, at }, ...older].slice(0, KEEP),
  })

  function enrich(list: string[]) {
    if (!list.length) return
    const latest = get("settings", "main")
    const entry = latest?.versions?.find(v => v.version === version && v.at === at)
    if (!latest?.versions || !entry) return
    save("settings", { ...latest, versions: latest.versions.map(v => v === entry ? { ...v, news: list } : v) })
  }
  const own = await $`git log -1 --format=%s`.cwd(cwd).nothrow().quiet().then(r => r.exitCode === 0 ? news([r.text()]) : [], () => [])
  enrich(own)
  enrich(await look(older[0]?.version, version).catch(() => []))
}

/** Only whether each is there: never a value, nor a part of one. */
const keysThere = () => ({
  store: !!secret("TS_KEY"), signin: !!secret("TS_OAUTH"), github: appThere() || !!secret("GITHUB_TOKEN"), models: !!secret("MODEL_URL") && !!secret("MODEL_KEY"), rent: !!secret("AGENT37_KEY"), speech: !!secret("SPEECH"),
})
export type KeysThere = ReturnType<typeof keysThere>

/** The owner gets every document; a member their own words and who they are here. One line for each, so that nothing large is held at once. */
function* lines(me: Me) {
  yield `{"made":${JSON.stringify(new Date().toISOString())},"note":"Pictures and recordings are listed here, but are not inside.","docs":[\n`
  let first = true
  const own = me.owner ? undefined : seen(me)
  for (const kind of kinds) for (const doc of all(kind) as { id: string }[]) {
    let mine: { id: string } | undefined = doc
    if (own) mine = kind === "user" ? doc.id === me.id ? partOf(own, kind, doc as Docs["user"]) : undefined
      : kind === "message" && (doc as Docs["message"]).by === me.id && belongs(me, (doc as Docs["message"]).project) ? { id: doc.id, project: (doc as Docs["message"]).project, text: (doc as Docs["message"]).text, at: (doc as Docs["message"]).at } as { id: string } : undefined
    if (!mine) continue
    yield `${first ? "" : ",\n"}${JSON.stringify({ kind, doc: mine })}`
    first = false
  }
  yield "\n]}\n"
}

/** GET /about/keys for the owner and GET /about/data for everybody who is signed in. Another site may not ask for them. */
export function about(r: Request, what: string): Response | undefined {
  if (r.method !== "GET" || (what !== "keys" && what !== "data")) return
  const from = r.headers.get("sec-fetch-site")
  if (from && from !== "same-origin" && from !== "none") return new Response("Wrong origin.", { status: 403 })
  const me = session(r)
  if (!me) return Response.json({ wrong: "Sign in first." }, { status: 401 })
  if (what === "keys") return me.owner ? Response.json(keysThere()) : Response.json({ wrong: "Only the owner can do that." }, { status: 403 })
  if (tooMany(`data ${me.id}`, 5)) return Response.json({ wrong: "That was too much at once. Wait a moment." }, { status: 429 })
  const it = lines(me), enc = new TextEncoder()
  return new Response(new ReadableStream<Uint8Array>({ pull(c) { let s = ""; while (s.length < 65_536) { const n = it.next(); if (n.done) { if (s) c.enqueue(enc.encode(s)); return c.close() } s += n.value } c.enqueue(enc.encode(s)) } }), {
    headers: { "content-type": "application/json", "content-disposition": `attachment; filename="ichor-${new Date().toISOString().slice(0, 10)}.json"`, "cache-control": "no-store" },
  })
}
