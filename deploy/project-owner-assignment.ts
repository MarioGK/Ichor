/**
 * Release operator only, after the new order is live. Use the service's existing
 * TS configuration for read-only confirmation and ICHOR_URL for the same origin.
 * ICHOR_OWNER_COOKIE_FILE and optional ICHOR_ACCOUNT_COOKIE_FILE point to protected
 * files containing an existing session cookie (name=value only). Never log these.
 *
 * Confirm exact IDs in People / owner state. For Q32 use the approved email,
 * Bryta ID first and Ichor ID second. Run from the released checkout:
 *   bun deploy/project-owner-assignment.ts EMAIL BRYTA_ID ICHOR_ID
 *   bun deploy/project-owner-assignment.ts EMAIL BRYTA_ID ICHOR_ID --apply REV1 REV2
 *   bun deploy/project-owner-assignment.ts EMAIL BRYTA_ID ICHOR_ID
 * Review both revisions before apply. On refusal, timeout or partial progress,
 * inspect again before retrying. Pending needs a verified sign-in. Repeat inspection
 * with the authorized account session for fresh scope and open question evidence.
 * Save only the redacted report. Never send a live answer to test permissions.
 */
import { readFileSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { createClient, type DatabaseClient } from "@terrascale/sdk"
import { collections } from "../src/schema.ts"
import type { Project, Quest, User } from "../src/types.ts"

type Hello = { me: User; docs: { project: Project[]; quest: Quest[]; user: User[] }; store: { ok: boolean; kind: string } }
type Invite = { project: string; email: string; peopleRev: number }
type Context = { origin: string; ownerCookie: string; accountCookie?: string; db: DatabaseClient }
function requireEvidence(ok: unknown): asserts ok {
  if (!ok) throw new Error("Assignment evidence missing or inconsistent. Inspect again.")
}

// One full snapshot per connection. Never replay a write on disconnect.
function live(origin: string, cookie: string, invite?: Invite) {
  const url = new URL(origin)
  requireEvidence(url.origin === origin && (url.protocol === "https:" || url.protocol === "http:" && url.hostname === "127.0.0.1"))
  requireEvidence(/^(?:__Host-)?ichor=[\w-]+$/.test(cookie))
  return new Promise<Hello>((resolve, reject) => {
    const ws = new WebSocket(origin.replace(/^http/, "ws") + "/live", { headers: { origin, cookie } } as never)
    const ack = crypto.randomUUID()
    const fail = () => reject(new Error("Live inspection or invitation refused. Inspect again."))
    const timeout = setTimeout(() => { fail(); ws.close() }, 20_000)
    const close = () => { clearTimeout(timeout); ws.close() }
    let hello: Hello | undefined
    ws.onclose = ws.onerror = () => { clearTimeout(timeout); fail() }
    ws.onmessage = event => {
      try {
        const m = JSON.parse(String(event.data))
        if (m.wrong) throw new Error()
        if (m.docs && !hello) {
          hello = m as Hello
          requireEvidence(hello.store.ok && hello.store.kind === "terrascale")
          if (invite) {
            requireEvidence(hello.me.role === "owner" && hello.me.id !== "ichor-try")
            const p = target(hello.docs.project, invite.project)
            requireEvidence((p.peopleRev ?? 0) === invite.peopleRev)
            ws.send(JSON.stringify({ order: "people.inviteOwner", ack, ...invite }))
            return
          }
        } else if (!hello || !invite || m.ack !== ack) return
        resolve(hello)
        close()
      } catch { fail(); close() }
    }
  })
}

function target(projects: Project[], id: string) {
  const matches = projects.filter(p => p.id === id)
  const p = matches[0]
  requireEvidence(matches.length === 1 && p && !p.archived && Number.isSafeInteger(p.peopleRev ?? 0) && (p.peopleRev ?? 0) >= 0)
  return p
}

async function verified(db: DatabaseClient, email: string) {
  const ids = new Set<string>()
  const sessions = db.collection("private_kv").query().whereEq("ns", "sessions").limit(500).includeTotal(false)
  for await (const row of sessions.streamItems()) {
    requireEvidence(row.ok)
    if (row.data.data.ns !== "sessions") continue
    const s = row.data.data.v as { via: string; email: string; until: number; user: string }
    if (s.via === "ts" && s.email === email && s.until > Date.now()) ids.add(s.user)
  }
  requireEvidence(ids.size <= 1)
  return [...ids][0]
}

function people(p: Project) {
  return {
    members: [...p.members ?? []].sort(), owners: [...p.owners ?? []].sort(),
    expected: [...p.expected ?? []].sort(), pending: [...p.expectedOwners ?? []].sort(),
    rev: p.peopleRev ?? 0, archived: p.archived ?? 0,
  }
}
function snapshot(projects: Project[]) {
  const map = new Map(projects.map(p => [p.id, people(p)]))
  requireEvidence(map.size === projects.length)
  return map
}

async function persisted(db: DatabaseClient) {
  const projects: Project[] = []
  for await (const row of db.collection(collections.project.name).query().limit(500).includeTotal(false).streamItems()) {
    requireEvidence(row.ok)
    projects.push({ ...row.data.data, id: row.data.id } as Project)
  }
  return snapshot(projects)
}

async function inspect(ctx: Context) {
  const hello = await live(ctx.origin, ctx.ownerCookie)
  requireEvidence(hello.me.role === "owner" && hello.me.id !== "ichor-try")
  const current = snapshot(hello.docs.project)
  for (const delay of [0, 200, 800, 2000]) {
    if (delay) await Bun.sleep(delay)
    if (isDeepStrictEqual(current, await persisted(ctx.db))) return hello
  }
  throw new Error("Saved and live roles differ. Inspect again.")
}

function questions(h: Hello, project: string) {
  return h.docs.quest.filter(q => q.project === project)
    .flatMap(q => q.questions?.filter(x => x.state === "open").map(x => [q.id, x.id].join("/")) ?? []).sort()
}

async function scope(ctx: Context, owner: Hello, user: string | undefined, ids: string[]) {
  if (!ctx.accountCookie || !user) return "unavailable"
  const account = await live(ctx.origin, ctx.accountCookie).catch(() => undefined)
  if (!account || account.me.id !== user) return "unavailable"
  if (account.me.role !== "member" || account.docs.project.length !== ids.length) return "mismatch"
  for (const id of ids) {
    const p = account.docs.project.find(p => p.id === id)
    if (!p?.projectOwner || !p.owners?.includes(user) || !isDeepStrictEqual(questions(owner, id), questions(account, id))) return "mismatch"
  }
  return "verified"
}

export async function assignment(ctx: Context, address: string, ids: string[], apply?: number[]) {
  const email = address.trim().toLowerCase()
  requireEvidence(/^[\x21-\x7e]{3,254}$/.test(address) && /^[^\s@<>"',;:]+@[^\s@<>"',;:]+\.[^\s@<>"',;:]+$/.test(email))
  requireEvidence(ids.length === 2 && new Set(ids).size === 2 && ids.every(id => /^[\w.-]{1,80}$/.test(id)))
  let owner = await inspect(ctx)
  const user = await verified(ctx.db, email)
  requireEvidence(!user || user !== "owner" && user !== owner.me.id && owner.docs.user.some(u => u.id === user && u.role !== "owner"))
  const globalOwners = (h: Hello) => h.docs.user.filter(u => u.role === "owner").map(u => u.id).sort()
  const baseline = snapshot(owner.docs.project)
  const revisions = ids.map(id => target(owner.docs.project, id).peopleRev ?? 0)
  if (apply) requireEvidence(isDeepStrictEqual(apply, revisions))
  const status = (p: ReturnType<typeof people>) => user && p.members.includes(user) && p.owners.includes(user) ? "active"
    : p.pending.includes(email) && p.expected.includes(email) ? "pending" : "absent"
  for (const id of ids) {
    const before = baseline.get(id)!
    if (apply && status(before) === "absent") {
      await live(ctx.origin, ctx.ownerCookie, { project: id, email, peopleRev: before.rev })
      const fresh = await inspect(ctx)
      requireEvidence(fresh.me.id === owner.me.id && await verified(ctx.db, email) === user)
      requireEvidence(isDeepStrictEqual(globalOwners(owner), globalOwners(fresh)))
      const expected = structuredClone(before)
      expected.rev++
      if (user) {
        if (!expected.members.includes(user)) expected.members.push(user)
        expected.members.sort()
        expected.owners.push(user)
        expected.owners.sort()
        expected.expected = expected.expected.filter(x => x !== email)
      } else {
        expected.pending.push(email)
        expected.pending.sort()
        if (!expected.expected.includes(email)) expected.expected.push(email)
        expected.expected.sort()
      }
      baseline.set(id, expected)
      requireEvidence(isDeepStrictEqual(baseline, snapshot(fresh.docs.project)))
      owner = fresh
    }
  }
  const reports = ids.map(id => {
    const row = baseline.get(id)!
    return { project: id, peopleRev: row.rev, status: status(row), openQuestions: questions(owner, id).length }
  })
  const unrelated = owner.docs.project.some(p => !ids.includes(p.id) &&
    (user && p.members?.includes(user) || p.expected?.includes(email) || p.expectedOwners?.includes(email)))
  return { projects: reports, verifiedIdentity: !!user, unrelated: unrelated ? "present" : user ? "absent" : "unavailable",
    accountScope: await scope(ctx, owner, user, ids) }
}

if (import.meta.main) {
  try {
    const [email, first, second, ...args] = Bun.argv.slice(2)
    requireEvidence(email && first && second && (!args.length || args.length === 3 && args[0] === "--apply" && args.slice(1).every(x => /^\d+$/.test(x))))
    const file = (path?: string) => path ? readFileSync(path, "utf8").trim() : undefined
    const env = process.env
    const apiKey = env.TS_KEY || file(env.TS_KEY_FILE), ownerCookie = file(env.ICHOR_OWNER_COOKIE_FILE)
    requireEvidence(apiKey && ownerCookie && env.ICHOR_URL)
    const db = createClient({ url: env.TS_URL ?? "https://terrascale.tech", apiKey }).db(env.TS_DATABASE ?? "main")
    const report = await assignment({ origin: env.ICHOR_URL, ownerCookie, accountCookie: file(env.ICHOR_ACCOUNT_COOKIE_FILE), db },
      email, [first, second], args.length ? args.slice(1).map(Number) : undefined)
    console.log(JSON.stringify(report))
    if (report.accountScope === "mismatch" || report.unrelated === "present") process.exitCode = 1
  } catch {
    console.error("Could not confirm assignments. Reinspect both IDs, sessions and revisions before retrying.")
    process.exitCode = 1
  }
}
