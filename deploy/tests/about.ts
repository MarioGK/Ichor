/** The keys, the versions and the download: never the value of a key, and a member gets nothing of others. */
import { startIchor } from "../page-kit.ts"
import { made, stored } from "../settings-kit.ts"
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { join } from "node:path"

import { news } from "../../src/about.ts"

let passed = 0
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what); passed++ }
const docs = { ...made, message: [{ id: "m1", project: "harbor", from: "you", by: "mem", text: "The pier is wet", at: 5 }, { id: "m2", project: "harbor", from: "you", by: "owner", text: "Only the owner said this", at: 6 }, { id: "m3", project: "cinder", from: "you", by: "mem", text: "Written before they left Cinder", at: 7 }] as never }
const ichor = await startIchor({
  docs: Object.entries(docs).flatMap(([kind, l]) => (l as { id: string }[]).map(doc => ({ kind, id: doc.id, doc: doc as never }))),
  env: { ICHOR_TEST: "1", ICHOR_OWNER: "o@example.invalid", ICHOR_VERSION: "f00dcafe", AGENT37_KEY: "made-up-value-7431", SPEECH: "" },
  beforeStart(home) {
    const db = new Database(join(home, "auth.db"), { create: true })
    db.run("CREATE TABLE sessions (hash TEXT PRIMARY KEY, user TEXT, email TEXT, via TEXT, until INTEGER)")
    for (const [u, e] of [["owner", "o@example.invalid"], ["mem", "mika@example.invalid"], ["out", "out@example.invalid"]]) db.run("INSERT INTO sessions VALUES (?, ?, ?, 'ts', ?)", [createHash("sha256").update(u!).digest("hex"), u!, e!, Date.now() + 9e6])
    db.close()
  },
})
const get = (what: string, user?: string, headers: Record<string, string> = {}) => fetch(`${ichor.url}/about/${what}`, { headers: { ...(user && { cookie: `ichor=${user}` }), ...headers } })
try {
  const keys = await get("keys", "owner"), said = await keys.text()
  need(keys.ok && JSON.parse(said).rent === true && JSON.parse(said).speech === false, `The keys are told wrong: ${said}`)
  need(!said.includes("7431") && Object.values(JSON.parse(said)).every(v => typeof v === "boolean"), "More than yes and no is told of a key.")
  need((await get("keys", "mem")).status === 403 && (await get("keys")).status === 401, "Somebody else is told of the keys.")
  need((await get("data", "owner", { "sec-fetch-site": "cross-site" })).status === 403, "Another site may load the data.")
  need((await get("data")).status === 401, "The data goes to nobody.")

  const all = await get("data", "owner"), whole = await all.json() as { docs: { kind: string; doc: { id: string } }[] }
  need(all.headers.get("content-disposition")?.includes("ichor-") && whole.docs.filter(d => d.kind === "project").length === 4 && whole.docs.filter(d => d.kind === "message").length === 3, "The owner does not get everything.")
  const text = await (await get("data", "mem")).text(), mine = JSON.parse(text) as typeof whole
  need(mine.docs.some(d => d.doc.id === "m1") && mine.docs.every(d => ["user", "message"].includes(d.kind)) && mine.docs.filter(d => d.kind === "user").length === 1, `A member gets something else than their own: ${text.slice(0, 300)}`)
  need(!/Only the owner|Cinder|Olive|git@/.test(text), "A member gets what is not theirs.")
  need(!(await (await get("data", "out")).text()).includes("pier"), "Somebody outside gets words of a God.")

  const versions = stored(ichor.home, "settings", "main").versions as { version: string; at: number }[]
  need(versions[0]!.version === "f00dcafe" && versions.length === 3 && versions[0]!.at > versions[1]!.at, `The version is not remembered: ${JSON.stringify(versions)}`)
  need(JSON.stringify(news(["Merge branch x", "Fly\n\nLong words", "wip: y", "Join main: z", "Fly", "Land"])) === '["Fly","Land"]', "Joining branches is told as news.")
  let last = 200
  for (let i = 0; i < 8 && last === 200; i++) { const r = await get("data", "owner"); last = r.status; await r.arrayBuffer() }
  need(last === 429, "The download has no brake.")
} finally { await ichor.close() }
console.log(`About: ${passed} checks.`)
process.exit(0)
