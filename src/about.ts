/** What runs here, which keys are there, and the download of one's own data. */
import { $ } from "bun"
import { belongs } from "./access.ts"
import { session, tooMany, type Me } from "./auth.ts"
import { defaults } from "./elastic.ts"
import { appThere } from "./github.ts"
import { partOf } from "./shared.ts"
import { seen } from "./member.ts"
import { kinds } from "./schema.ts"
import { hide } from "./secret.ts"
import { all, get, save, secret } from "./store.ts"
import type { Docs, Kind } from "./types.ts"

const KEEP = 10
/** Remembers since when this version runs, and what was new in it. It never holds up the start. */
export async function noteVersion(version: string, cwd = `${import.meta.dir}/..`) {
  if (version === "dev" || get("settings", "main")?.versions?.[0]?.version === version) return
  const r = await $`git log -1 --format=%s`.cwd(cwd).nothrow().quiet().catch(() => undefined)
  const said = r?.exitCode === 0 ? hide(r.text().trim()).slice(0, 240) : ""
  const old = get("settings", "main")
  save("settings", { rent: { ...defaults }, ...old, id: "main", versions: [{ version, at: Date.now(), ...(said && !/^Merge /.test(said) && { what: said }) }, ...(old?.versions ?? [])].slice(0, KEEP) })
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
