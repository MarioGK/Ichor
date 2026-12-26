/**
 * Isolated test/trial helper that authenticates a real owner session through src/auth.ts
 * (no production test-mode bypass) and executes owner actions through src/owner-action.ts.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { live, openKey, sha, type Me } from "../src/auth.ts"
import { answerQuestion } from "../src/ask.ts"
import { wish } from "../src/god.ts"
import { runWithOwnerSocket } from "../src/owner-action.ts"
import { get, home } from "../src/store.ts"
import type { Message, Project } from "../src/types.ts"

let cachedMe: Me | undefined

/** Opens and caches a genuine owner session in the isolated ICHOR_HOME auth.db. */
export function testOwnerSession(): Me {
  if (cachedMe && live(cachedMe.session)?.owner) return cachedMe
  const key = readFileSync(join(home, "key"), "utf8").trim()
  const cookie = openKey(key)
  if (!cookie) throw new Error("Failed to open isolated owner session.")
  const match = /(?:__Host-)?ichor=([^;]+)/.exec(cookie)
  if (!match) throw new Error("Missing session cookie.")
  const me = live(sha(match[1]!))
  if (!me || !me.owner || me.trying) throw new Error("Opened session is not an authenticated owner.")
  cachedMe = me
  return me
}

/** Runs `answerQuestion` inside a real authenticated owner socket action context. */
export function ownerAnswer(
  questId: string,
  questionId: string,
  text: string,
  by: "owner" | "god" = "owner",
  why?: string,
): { ok: boolean; why?: string } {
  if (by !== "owner") return answerQuestion(questId, questionId, text, by, why)
  const q = get("quest", questId)
  const me = testOwnerSession()
  return runWithOwnerSocket(
    me,
    "answer",
    { ...(q && { project: q.project, quest: q.id }), question: questionId, text },
    () => answerQuestion(questId, questionId, text, "owner", why),
  )
}

/** Sends a chat note via `god.wish` inside a real authenticated owner socket action context. */
export function ownerWish(
  p: Project,
  m: Parameters<typeof wish>[1],
): Message {
  const me = testOwnerSession()
  const actor = m.by ?? me.id
  return runWithOwnerSocket(
    me,
    "say",
    { project: p.id, text: m.text, ...(m.re?.message && { replyTo: m.re.message }) },
    () => wish(p, { ...m, by: actor }),
  )
}
