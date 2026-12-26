/** The quota is read once for everybody, by itself, and reaches every open page; a member never gets an account. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { FAKE_QUOTA_PASS, FAKE_QUOTA_USER, FAKE_SECRETS, startFakeQuota } from "../quota-fake.ts"
const fake = startFakeQuota(), dir = mkdtempSync("/tmp/ichor-quota-live-")
process.env.ICHOR_HOME = dir; process.env.ICHOR_TEST = "1"; process.env.QUOTA_URL = fake.url; process.env.QUOTA_EVERY_MS = "1500"; delete process.env.TS_KEY; delete process.env.TS_KEY_FILE
writeFileSync(`${dir}/quota-login.json`, JSON.stringify({ user: FAKE_QUOTA_USER, password: FAKE_QUOTA_PASS }), { mode: 0o600 })
const { hearQuota, quotas } = await import("../../src/quota-live.ts")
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
const all = member.got.join("\n")
ok("and no account, mail, plan or key", !/accounts|@|plan|"key"/.test(all) && !Object.values(FAKE_SECRETS).some(s => all.includes(s)))
ok("the owner's pages get no key either", !Object.values(FAKE_SECRETS).some(s => owners[0]!.got.join("\n").includes(s)))
ok("somebody who belongs to no God gets nothing", other.got.length === 0)
const n = fake.counts.authFiles
spent("claudeAgent/x", "usage limit reached")
ok("a model that reports its limit causes a reading", await until(() => fake.counts.authFiles > n, 6_000))
rmSync(dir, { recursive: true, force: true })
console.log(bad ? `FAIL: ${bad} wrong` : "The quota is live.")
process.exit(bad ? 1 : 0)
