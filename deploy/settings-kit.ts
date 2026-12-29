/** A throwaway Ichor with everything that the settings can show, an owner and a member of one God. */
import type { FakeTs } from "./fake-ts.ts"
import { startIchor, type Page } from "./page-kit.ts"

const now = Date.now(), H = 3_600_000
const models = { god: "claudeAgent/claude-opus-5-6:medium", leader: "claudeAgent/claude-opus-5-6:high", party: "claudeAgent/claude-sonnet-5-6:medium", judge: "codex/gpt-5.5:high", helper: "claudeAgent/claude-haiku-5-5:low" }
const load = (free: number) => ({ at: now, online: true, cores: 46, load1: 12, freeGb: free, totalGb: 62, diskGb: 300 })
const words = ["We release only on weekdays.", "The owner wants short answers, and a picture of each page before it goes live.", "All money is counted in USD."]
const project = (id: string, name: string, more: object = {}) => ({ id, name, url: `git@github.com:made-up/${id}.git`, branch: "main", rule: "any", servers: [], push: "ask", models, fallback: "ask", ...more })
export const made: Record<string, { id: string }[]> = {
  user: [{ id: "owner", name: "Olive", email: "o@example.invalid", role: "owner", at: 1 }, { id: "mem", name: "Mika", email: "mika@example.invalid", role: "guest", at: 1 }] as never,
  project: [
    project("harbor", "Harbor", { members: ["mem"], expected: ["later@example.invalid"], allowed: { party: ["codex/gpt-5.5:medium"] }, memory: Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, text: words[i % 3], from: "the owner", at: now - i * H })) }),
    project("long", "A workspace with a very long name that somebody gave it one evening", { rule: "only", servers: ["delta"], push: "alone" }),
    project("cinder", "Cinder"), project("rest", "Old lighthouse", { archived: now - 90 * H }),
  ],
  server: [{ id: "delta", ssh: "me@delta", on: true, load: load(40) }, { id: "gamma", ssh: "me@gamma", on: true, load: load(22) }] as never,
  habit: [{ id: "h1", project: "harbor", text: "Tell me what is open", by: "owner", on: true, tz: "America/Sao_Paulo", when: { days: [1, 2, 3, 4, 5], at: "08:00" }, at: now, next: now + 9 * H }] as never,
  routine: [{ id: "r1", project: "harbor", kind: "tidy", state: "done", at: now - 9 * H, ended: now - 9 * H + 60_000, changes: ["Two notes said the same and are one now."], undo: [{ kind: "project", doc: {} }] }] as never,
  settings: [{ id: "main", versions: [{ version: "a1b2c3", at: now - H, news: ["Ichor learned to fly", "And to land"] }, { version: "a1b2c2", at: now - 9 * H }], home: "git@github.com:made-up/home.git", rent: { on: false, most: 2, day_usd: 1, month_usd: 10, cpu: 4, memory_gb: 8, disk_gb: 20, idle_min: 10, delete_days: 3 }, rent_state: { at: now, balance_usd: 29.68, day_usd: 0.03, month_usd: 0.03 } }] as never,
}
const stores = new Map<string, FakeTs>()

/** A session for the member and one for the owner, without a sign-in. */
export const start = async (env: Record<string, string> = {}) => {
  const srv = await startIchor({
    docs: Object.entries(made).flatMap(([kind, l]) => l.map(doc => ({ kind, id: doc.id, doc: doc as never }))),
    env: { ICHOR_TEST: "1", ICHOR_OWNER: "o@example.invalid", SPEECH: JSON.stringify({ url: "http://127.0.0.1:1" }), ...env },
    beforeStart(home, ts) {
      for (const u of made.user as { id: string; email: string }[]) {
        ts.seedSession({ token: u.id, user: u.id, email: u.email, until: now + 10 * H })
      }
    },
  })
  stores.set(srv.home, srv.ts)
  const origClose = srv.close.bind(srv)
  srv.close = async () => {
    stores.delete(srv.home)
    await origClose()
  }
  return srv
}
/** Opens a page as this user at an address. */
export async function enter(page: Page, url: string, user: "owner" | "mem", hash: string) {
  await Promise.all([
    page.cdp("Emulation.setFocusEmulationEnabled", { enabled: true }),
    page.cdp("Network.setCookie", { name: "ichor", value: user, url }),
  ])
  await page.goto(`${url}/#${hash}`)
  await page.waitFor(`!!document.querySelector(".app")`, { label: "the page", timeout: 40_000 })
}
/** What Ichor has stored now. */
export function stored(home: string, kind: string, id: string): any {
  const ts = stores.get(home)
  if (!ts) throw new Error(`No fake TerraScale store registered for ${home}`)
  return ts.get(kind, id)
}

// Only the People flow and its matching screenshots use this roster. Mika stays in Harbor.
export const invitee = { id: "invitee", name: "Ari", email: "ari@example.invalid", role: "guest", at: 1 }
export function populatePeople(forPictures = false) {
  const colleague = { id: "lea", name: "Lea Fernandes de Albuquerque", email: "lea.fernandes.de.albuquerque@example.invalid", role: "guest", at: 1 }
  made.user!.push(invitee, colleague)
  Object.assign(made.project!.find(p => p.id === "cinder")!, {
    members: forPictures ? [invitee.id, colleague.id] : [colleague.id],
    owners: [colleague.id],
    ...(forPictures && { expected: ["jo@example.invalid", "sam@example.invalid"], expectedOwners: ["sam@example.invalid"] }),
  })
}
