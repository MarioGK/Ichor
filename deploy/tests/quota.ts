/** The quota: what Ichor reads there for itself, who is told what, and that only the owner's page may show the quota page in a frame. */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { buildFakeRawData, FAKE_QUOTA_PASS, FAKE_QUOTA_USER, FAKE_SECRETS, startFakeQuota } from "../quota-fake.ts"
import { startLive } from "../live-kit.ts"
import { accounts, glm, readAccount } from "../../src/quota-parse.ts"
import { memberQuota, runsOut, type Account, type OwnerQuota } from "../../src/quota-member.ts"

const need = (yes: unknown, what: string) => { if (!yes) throw new Error(what) }
const same = (a: unknown, b: unknown, what: string) => need(JSON.stringify(a) === JSON.stringify(b), `${what}\n  got:  ${JSON.stringify(a)}\n  want: ${JSON.stringify(b)}`)
const H = 3_600_000, now = 1_778_414_400_000

// 1. The answers of the providers. The numbers are those that the page itself and the old, large reader made of the same answers.
{
  const raw = buildFakeRawData(now), list = accounts(raw.authFiles)
  need(list.length === 7 && list.filter(a => a.off).length === 1, "Not every account is listed")
  const said: Record<string, unknown> = { "/oauth/usage": raw.claude2Usage, "/wham/usage": raw.codexUsage, loadCodeAssist: raw.agLoadCodeAssist, retrieveUserQuotaSummary: raw.agQuotaSummary, "format=credits": raw.xaiBillingCredits }
  const read = (first: boolean) => async (x: { authIndex: string; url: string }) => JSON.stringify(first && x.authIndex === FAKE_SECRETS.authIndexClaude1 ? raw.claude1Usage : said[Object.keys(said).find(k => x.url.includes(k))!])
  const all: Account[] = await Promise.all(list.map(async a => ({ key: a.key, provider: a.provider, ...(a.off && { off: true }), ...(a.provider === "zai" ? glm(raw.zaiQuota) : await readAccount(a, read(true), now)) })))
  const more = (h: number) => now + h * H
  same(memberQuota(all, now), { at: now, models: [
    { id: "claude", name: "Claude", now: { left: 64, more: more(2.5) }, week: { left: 51, more: more(72) } },
    { id: "codex", name: "Codex", now: { left: 70, more: more(3) }, week: { left: 55, more: more(96) } },
    { id: "antigravity", name: "Antigravity", now: { left: 72, more: more(2) }, week: { left: 64, more: more(110) } },
    { id: "xai", name: "xAI", week: { left: 65, more: more(96) } },
    { id: "zai", name: "GLM", now: { left: 72, more: more(3) }, week: { left: 48, more: more(80) } },
  ] }, "The numbers are read wrongly")
  // The money of the month where there are no credits, and an account of Codex that has only a long time.
  const x = list.find(a => a.provider === "xai")!, c = list.find(a => a.provider === "codex")!
  same(await readAccount(x, async q => q.url.includes("credits") ? {} : raw.xaiBillingMonthly, now), { week: { left: 72, reset: more(480), hours: 720 } }, "The money of the month is read wrongly")
  same(await readAccount(c, async () => ({ rateLimit: { limitReached: true, primaryWindow: { limitWindowSeconds: 604_800, resetAfterSeconds: 3600 } } }), now), { week: { left: 0, reset: more(1), hours: 168 } }, "A limit without a number is read wrongly")
  same(await readAccount(c, async () => "<html>", now), {}, "An answer that is none gives numbers")
}

// 2. What ends before there is more. It says nothing when it cannot know.
{
  const acct = (key: string, left: number, h: number, off = false): Account => ({ key, provider: "claude", ...(off && { off }), now: { left, reset: now + h * H, hours: 5 } })
  same(runsOut([acct("a", 25, 2)], now), { name: "Claude", at: now + H, more: now + 2 * H }, "Three hours for 75 % make one more hour for 25 %")
  same(runsOut([acct("a", 60, 2)], now), undefined, "What lasts is told")
  same(runsOut([acct("a", 10, 4.5)], now), undefined, "It guesses at the very start")
  same(runsOut([acct("a", 25, 2), acct("b", 90, 2)], now), undefined, "Another account lasts")
  same(runsOut([acct("a", 25, 2), acct("b", 99, 2, true)], now)?.at, now + H, "An account that is off counts")
  same(runsOut([acct("a", 0, 2)], now), { name: "Claude", at: now, more: now + 2 * H }, "Nothing left is not told")
  same(runsOut([acct("a", 25, -1)], now), undefined, "Old numbers count")
}

// 3. A running Ichor with a made-up gateway.
const fake = startFakeQuota()
const ichor = await startLive({}, false, { QUOTA_URL: fake.url })
if (!ichor) { console.log("No python3 here: the running part is skipped."); process.exit(0) }
try {
  const as = (user: string, path: string, x: RequestInit = {}) => fetch(ichor.url + path, { redirect: "manual", ...x, headers: { cookie: `ichor=${user}`, origin: ichor.url, ...x.headers } })
  const rules = async (user: string) => (await as(user, "/")).headers.get("content-security-policy") ?? ""
  need((await rules("owner")).endsWith(`; frame-src ${fake.url}`) && (await rules("owner")).includes("frame-ancestors 'none'"), "The owner's page may not show the quota, or more than that")
  for (const who of ["mem", "nobody"]) need(!(await rules(who)).includes("frame-src") && !(await rules(who)).includes(fake.url), `The page of ${who} names the quota page`)

  // The rules of the quota page itself decide whether there is a frame.
  const own = async () => await (await as("owner", "/quota")).json() as OwnerQuota
  need((await own()).why === "refused" && (await own()).url === `${fake.url}/`, "A page that forbids it is shown in a frame")
  fake.setFrame("https://other.example"); need((await own()).why === "refused", "A page that lets in only others is shown")
  fake.setFrame(ichor.url); need((await own()).why === undefined && !(await own()).line.reads, "The page that allows it is not shown")
  same((await own()).line, { reads: false, spent: [] }, "An empty cache gives the owner invented readings")
  same(await (await as("mem", "/quota")).json(), { models: [] }, "An empty cache gives a member invented readings")
  fake.setMode("redirect_other_host"); need((await own()).why === "away", "It follows to another host")
  fake.setMode("ok")

  // Ichor's own login: refused, too often, right.
  const enter = (user: string, password: string, who = "owner", origin = ichor.url) => as(who, "/quota/login", { method: "POST", body: JSON.stringify({ user, password }), headers: { origin } })
  need((await enter(FAKE_QUOTA_USER, "no")).status === 400 && (await enter("", "x")).status === 400, "A wrong login is taken")
  need((await enter(FAKE_QUOTA_USER, FAKE_QUOTA_PASS, "mem")).status === 403 && (await enter(FAKE_QUOTA_USER, FAKE_QUOTA_PASS, "owner", "https://evil.example")).status === 403, "Somebody else can sign Ichor in")
  const good = await enter(FAKE_QUOTA_USER, FAKE_QUOTA_PASS)
  const line = await good.json()
  need(good.status === 200 && line.reads === true && !("last" in line), "The right login is refused or still shows old readings")
  same(await own(), { url: fake.url + "/", line }, "Opening Quota changes the owner's line")
  need((statSync(`${ichor.home}/quota-login.json`).mode & 0o777) === 0o600, "Others on the server can read the login")

  const mem = await as("mem", "/quota"), told = await mem.text()
  need(mem.status === 200 && JSON.parse(told).models.length === 5, `A member does not see what is left: ${told}`)
  const cache = readFileSync(`${ichor.home}/quota-last.json`, "utf8"), saved = JSON.parse(cache)
  same(JSON.parse(told), memberQuota(saved.accounts, saved.at), "A member gets more than the model totals")
  const texts = [told, JSON.stringify(line), cache]
  for (const t of texts) need(!t.includes("@") && !Object.values(FAKE_SECRETS).some(s => t.includes(s)), `An account or a key goes out: ${t}`)
  need(!told.includes(fake.url), "A member gets the address")
} finally { await ichor.close() }

// 4. The reader by itself: old numbers, a session that has ended, a login that is refused.
{
  const dir = mkdtempSync("/tmp/ichor-quota-reader-"), last = `${dir}/quota-last.json`
  // What an Ichor from before has kept holds names. It is not used, and is written over.
  writeFileSync(last, JSON.stringify({ connected: true, at: 5, accounts: [{ key: "a".repeat(24), provider: "claude", name: "ann@example.com", data: { fiveHour: {} } }] }))
  writeFileSync(`${dir}/quota-login.json`, JSON.stringify({ user: FAKE_QUOTA_USER, password: FAKE_QUOTA_PASS }))
  Object.assign(process.env, { ICHOR_HOME: dir, ICHOR_TEST: "1", QUOTA_URL: fake.url }); delete process.env.TS_KEY; delete process.env.TS_KEY_FILE
  const q = await import("../../src/quota.ts")
  need(q.quotaNow().reads && q.quotaNow().at === undefined && !q.quotaNow().accounts.length, "Old numbers are used")
  fake.resetCounts(); await Promise.all([q.readQuota(), q.readQuota()])
  need(fake.counts.login === 1 && fake.counts.authFiles === 1 && q.forMember().models.length === 5 && !readFileSync(last, "utf8").includes("@"), "It does not read once for all")
  fake.expireSession(); fake.resetCounts(); await q.readQuota()
  need(fake.counts.login === 1 && fake.counts.authFiles === 1 && q.quotaNow().reads, "A session that has ended is not made again, once")
  // One account does not answer: its last numbers stay, and so does the time of the last whole reading.
  const at = q.quotaNow().at
  const codex = q.forMember().models.find(m => m.id === "codex")
  fake.setClaude1SevenDayUsed(60)
  fake.setFailAccount({ authIndex: FAKE_SECRETS.authIndexCodex, status: 500 }); await Bun.sleep(5); await q.readQuota()
  need(q.forMember().models.length === 5 && q.quotaNow().at === at, "An account that does not answer loses its numbers")
  const partial = q.forMember(), healthy = q.forOwner()
  same(partial.models.find(m => m.id === "codex"), codex, "The failed account lost its last reading")
  need(at !== undefined && partial.at === at && partial.models[0]?.week?.left === 60 && !("last" in healthy), "The partial read missed new numbers or asked for login")
  fake.setMode("refuse_login"); fake.expireSession(); fake.resetCounts(); await q.readQuota(); await q.readQuota()
  need(!q.forOwner().reads && fake.counts.login === 1 && q.forMember().models.length === 5, "A refused login is tried again, or the numbers are gone")
  same(q.forMember(), partial, "Refusal changes what the member sees")
  same(q.forOwner(), { ...healthy, reads: false, last: partial }, "Refusal loses the last complete time, partial numbers or warnings")
  fake.stop(); rmSync(dir, { recursive: true, force: true })
}
console.log("The quota is read, told to the right people, and framed only for the owner.")
process.exit(0)
