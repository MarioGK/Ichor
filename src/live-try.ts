/**
 * Right after going live: the live page is opened in a real browser, and compared with the last time that all was well.
 * A page that does not open, or that lets nobody in, is taken back. Anything smaller becomes a repair. Slowness is neither.
 * Only the rules and the words; the engine in `quests.ts` acts on them.
 */
import { endTry, openTry } from "./auth.ts"
import { broken, trying } from "./tryout.ts"
import type { Project, Quest, Tried } from "./types.ts"

export type Finding = { hard: string[]; soft: string[] }

/** A busy server or network can cause these, so they prove nothing about the change. */
const SLOW = /\bin time\b|did not answer|did not finish|timed? ?out|took too long|could not be (?:reached|resolved)|connection/i
/** The page is there, but something in it went wrong. */
const OPENED = /^The page had an error|^A file of the page did not load/

/** What is wrong now and was not before. */
export function judge(now: Tried, before?: Tried): Finding {
  const fresh = new Set(broken(now, before)), hard: string[] = [], soft: string[] = []
  for (const c of now.checks) {
    if (c.ok || !fresh.has(c.saw) || SLOW.test(c.saw)) continue
    if ((c.what === "page" && !OPENED.test(c.saw)) || c.what === "signin") hard.push(c.saw)
    // Without a sign-in there is no chat and no board to see: that says nothing new.
    else if (now.checks.every(o => o.what !== "signin" || o.ok)) soft.push(c.saw)
  }
  return { hard, soft }
}
/** Whether this try can be what the next one is compared with: nothing in it was only slow, and Ichor's own page was seen with eyes, signed in. */
export const clear = (t: Tried, own = false) => t.checks.length > 0 && (!own || t.how === "browser") && t.checks.every(c => c.ok || !SLOW.test(c.saw))

export const tryTiming = { againMs: 20_000, checkMs: 10 * 60_000 }

async function once(p: Project): Promise<Tried> {
  if (!trying.own(p)) return trying.page(p)
  // Ichor itself: with a session that can only look, made for this and ended after it.
  const { cookie } = openTry()
  try { return await trying.page(p, { cookie }) } finally { endTry(cookie) }
}
/** Tries the page, and once more after a while when it looks broken. Only what both saw counts. */
export async function tryLive(p: Project, before?: Tried): Promise<{ tried: Tried } & Finding> {
  const first = await once(p), a = judge(first, before)
  if (!a.hard.length && !a.soft.length) return { tried: first, ...a }
  await Bun.sleep(tryTiming.againMs)
  const second = await once(p), b = judge(second, before), kind = (t: Tried, saw: string) => t.checks.find(c => c.saw === saw)?.what
  const both = (x: string[], y: string[]) => y.filter(s => x.some(o => kind(first, o) === kind(second, s)))
  return { tried: second, hard: both(a.hard, b.hard), soft: both([...a.soft, ...a.hard], b.soft) }
}

// --- Words. Two lines at most, and none of Git. ---

const names = (qs: readonly Pick<Quest, "n">[]) => qs.length === 1 ? `Quest ${qs[0]!.n}` : `Quests ${qs.slice(0, -1).map(q => q.n).join(", ")} and ${qs.at(-1)!.n}`
const seen = (saw: readonly string[]) => saw.slice(0, 2).join(" ").slice(0, 300)

export const askBack = (saw: readonly string[]) => `Since it is live, something is broken: ${seen(saw)} It can be taken back.`
export const takenBack = (qs: readonly Pick<Quest, "n">[], saw: readonly string[], well: boolean | undefined) =>
  `${names(qs)} broke the live page and ${qs.length === 1 ? "is" : "are"} taken back: ${seen(saw)}\n${well === false ? "The version before has the same problem now, so look at the page." : well ? "The version before runs well again." : "The version before comes back now."} ${qs.length === 1 ? "The quest is open again for repair." : "Each of them goes live again alone, so that only the broken one is held back."}`
const AFTER_TAKING = { well: "The version before runs again.", bad: "The live page has a problem now, so look at it.", unseen: "Ichor could not see yet whether the live page runs without it." } as const
/** The owner took it back. Without \`seen\` there is no live page to say anything about. */
export const takenOut = (n: number, seen?: keyof typeof AFTER_TAKING) => `Quest ${n} is taken back.${seen ? ` ${AFTER_TAKING[seen]}` : ""}\nData that was changed stays as it is.`
export const TWO_IN_A_ROW = "Two quests in a row broke the live page and were taken back, so nothing goes live by itself any more. Look at the page, then switch it on again in the settings under \"Going live\"."
export const REPAIR_TITLE = "Repair what broke on the live page"
export const repairGoal = (qs: readonly Pick<Quest, "n" | "title">[], saw: readonly string[]) => `Since ${qs.length ? qs.map(q => q.title ? `quest ${q.n} ("${q.title}")` : `quest ${q.n}`).join(", ") : "the newest version"} is live, the live page shows a fault that was not there before. Repair it with the smallest change.

What was seen, twice:
${saw.map(s => `- ${s}`).join("\n")}

True when done: the live page shows none of it.`
export const mend = (saw: readonly string[]) => `This was live and broke the page, so it was taken back. Seen on the live page, twice: ${saw.join(" ")} Find the cause, repair it, and add a test that fails without the repair.`
