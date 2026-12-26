/** The quota is read once for everybody, by itself, and reaches every open page; a member never gets an account. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { FAKE_QUOTA_PASS, FAKE_QUOTA_USER, FAKE_SECRETS, startFakeQuota } from "../quota-fake.ts"
const fake = startFakeQuota(), dir = mkdtempSync("/tmp/ichor-quota-live-")
process.env.ICHOR_HOME = dir; process.env.ICHOR_TEST = "1"; process.env.QUOTA_URL = fake.url; process.env.QUOTA_EVERY_MS = "1500"; delete process.env.TS_KEY; delete process.env.TS_KEY_FILE
writeFileSync(`${dir}/quota-login.json`, JSON.stringify({ user: FAKE_QUOTA_USER, password: FAKE_QUOTA_PASS }), { mode: 0o600 })
process.env.ICHOR_OWNER = "owner@example.invalid"
process.env.ICHOR_ORIGIN = "http://localhost"
const { hearQuota, quotas } = await import("../../src/quota-live.ts")
const { sha } = await import("../../src/auth.ts")
const { privateTable } = await import("../../src/private-store.ts")
const { forMember, forOwner, quotaNow, readQuota, route } = await import("../../src/quota.ts")
const { save } = await import("../../src/store.ts")
const { spent } = await import("../../src/models.ts")
let bad = 0
const ok = (what: string, yes: unknown, more: unknown = "") => { console.log(`${yes ? "ok  " : "FAIL"} ${what}${more === "" ? "" : `: ${more}`}`); if (!yes) bad++ }
const until = async (f: () => unknown, ms = 15_000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) return false; await Bun.sleep(10) } return true }
save("user", { id: "in", name: "in", email: "", at: 1, role: "guest" } as never)
save("project", { id: "p", name: "P", url: "u", branch: "main", rule: "any", servers: [], push: "ask", models: {}, memory: [], at: 1, members: ["in"] } as never)
const join = (id: string, owner = false) => { const got: string[] = []; return { got, off: hearQuota({ id, owner, session: "" } as never, t => got.push(t)) } }
const owners = Array.from({ length: 20 }, () => join("o", true)), member = join("in"), other = join("out")
void quotas()
ok("it is read without anybody asking", await until(() => owners[0]!.got.some(t => JSON.parse(t).quota?.reads)) && await until(() => member.got.some(t => JSON.parse(t).left?.at)))
ok("all pages of the owner get the same", owners.every(p => p.got.at(-1) === owners[0]!.got.at(-1)))
const before = fake.counts.authFiles, began = Date.now()
await Bun.sleep(5_000)
const reads = fake.counts.authFiles - before, most = Math.ceil((Date.now() - began) / 1_500) + 1
ok("22 open pages cause no more readings than one", reads >= 1 && reads <= most, `${reads} in 5 s, at most ${most}`)
ok("a member gets how much is left", member.got.some(t => JSON.parse(t).left?.models?.length > 0))
// The same sessions ask over HTTP while their pages listen for changes.
const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
for (const id of ["o", "in", "out"]) {
  const email = id === "o" ? process.env.ICHOR_OWNER! : id + "@example.invalid"
  const hash = sha(id)
  sessions.set(hash, { hash, user: id, email, via: "ts", until: Date.now() + 60_000 })
}
const ask = (id: string, action = "") => route(new Request("http://localhost/quota" + (action && "/" + action), {
  headers: { cookie: "ichor=" + id },
  ...(action && { method: "POST", body: JSON.stringify({ user: FAKE_QUOTA_USER, password: FAKE_QUOTA_PASS }) }),
}), action, true, false, "http://localhost")
fake.setFrame("http://localhost")
await readQuota()
const left = forMember(), line = forOwner(), sent = member.got.length
ok("the member got exactly the reading", !!left.at && member.got.at(-1) === JSON.stringify({ left }))
fake.expireSession()
fake.setMode("refuse_login")
fake.resetCounts()
await readQuota()
await readQuota()
const stale = { ...line, reads: false, last: left }
ok("every owner gets the original reading alongside login recovery", owners.every(p => p.got.at(-1) === JSON.stringify({ quota: stale })))
ok("refusal sends no login state to the member", member.got.length === sent)
const owner = await (await ask("o")).text(), memberText = await (await ask("in")).text()
ok("opening Quota during refusal gives the owner the same line and the frame", owner === JSON.stringify({ url: fake.url + "/", line: stale }))
ok("the member still gets only model totals", memberText === JSON.stringify(left))
const outsider = await ask("out")
ok("an outsider cannot read Quota", outsider.status === 403 && await outsider.text() === JSON.stringify({ wrong: "Only the owner can do that." }))
ok("the refused login is tried only once", fake.counts.login === 1)

fake.setMode("ok")
fake.setClaude1SevenDayUsed(60)
const recovery = await ask("o", "login"), recovered = await recovery.text()
ok("signing in clears the fallback on every page", recovery.ok && forOwner().reads && !("last" in forOwner()) &&
  recovered === JSON.stringify(forOwner()) && owners.every(p => p.got.at(-1) === JSON.stringify({ quota: forOwner() })))
ok("the member gets the new reading alone", forMember().models[0]?.week?.left === 60 && member.got.at(-1) === JSON.stringify({ left: forMember() }))
const live = [...member.got, ...owners.flatMap(p => p.got)].join("\n")
const all = [live, owner, memberText, recovered].join("\n")
const privateValues = [FAKE_QUOTA_USER, "acct-cora-001", ...Object.values(FAKE_SECRETS), ...quotaNow().accounts.map(a => a.key)]
ok("no account, mail, plan or key goes out", !/accounts|@|plan|"key"/.test(all) && !privateValues.some(s => all.includes(s)))
ok("the frame address stays out of live messages", !live.includes(fake.url))
ok("somebody who belongs to no God gets nothing", other.got.length === 0)
const n = fake.counts.authFiles
spent("claudeAgent/x", "usage limit reached")
ok("a model that reports its limit causes a reading", await until(() => fake.counts.authFiles > n, 6_000))
rmSync(dir, { recursive: true, force: true })
console.log(bad ? `FAIL: ${bad} wrong` : "The quota is live.")
process.exit(bad ? 1 : 0)
