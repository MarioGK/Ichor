import { Database } from "bun:sqlite"
import { ownerWaitKind, questNeedKind } from "../needs.ts"
import { oneLine } from "../needs-words.ts"
import { shownQuestions, waitsForOwner, whoLabel } from "../status.ts"
import { get, home, newId } from "../store.ts"
import type { Quest } from "../types.ts"
import { reportRequesters } from "./requesters.ts"

// Keep only the active occurrence. A quest can leave and re-enter the same
// state in one millisecond, and older events eventually fall off its history.
// Reserve the id BEFORE sending so reconciliation retries the same message id.
const db = new Database(`${home}/owner-reports.db`, { create: true })
db.run("PRAGMA journal_mode = WAL")
db.run("CREATE TABLE IF NOT EXISTS active (quest TEXT PRIMARY KEY, reason TEXT, episode TEXT)")
const read = db.query<{ reason: string; episode: string }, [string]>("SELECT reason, episode FROM active WHERE quest = ?")
const reserve = db.query("INSERT OR REPLACE INTO active VALUES (?, ?, ?)")
const clear = db.query("DELETE FROM active WHERE quest = ?")

function occurrence(id: string, reason?: string) {
  const current = read.get(id)
  if (!reason) {
    if (current) clear.run(id)
    return
  }
  if (current?.reason === reason) return current.episode
  const episode = newId()
  reserve.run(id, reason, episode)
  return episode
}

function ownerNeed(q: Quest) {
  // Agent questions have their own ids. They can overlap a separate wait.
  const kind = questNeedKind({ ...q, questions: undefined })
  if (kind === "plan") return { reason: kind, action: "review the plan" }
  if (kind === "ready") return { reason: kind, action: "approve the push" }
  if (kind === "question") return { reason: `help-${q.help?.n}`, action: "answer the God's question" }
  if (kind === "model") return { reason: `model-${q.wants?.tier}-${q.wants?.model}`, action: "choose a model" }
  if (kind !== "owner") return
  const reason = ownerWaitKind(q)
  const action = reason.startsWith("behind-stopped/") ? "decide whether to start after a blocking quest stopped"
    : reason.startsWith("no-model") ? "choose a model"
    : reason === "disk" ? "free disk space"
    : reason === "rent-off" ? "check renting settings"
    : reason === "no-server" ? "allow a server"
    : reason === "git-access" ? "restore project access"
    : "check workspace access or settings"
  return { reason, action }
}

export function reportOwnerWait(q: Quest): void {
  if (!q.by && !q.also?.length) return
  if (q.state === "stuck" || q.state === "paused" || q.state === "delivered" || q.state === "stopped") {
    occurrence(q.id)
    return
  }
  const need = waitsForOwner(q) ? ownerNeed(q) : undefined
  const episode = occurrence(q.id, need?.reason)
  const workspace = oneLine(get("project", q.project)?.name || q.project)
  const prefix = `${workspace}, quest #${q.n}`
  if (need && episode) reportRequesters(q, `owner-${episode}`, `${prefix} needs the owner to ${need.action}.`)
  for (const question of shownQuestions(q)) {
    const who = whoLabel(question.who, question.task)
    reportRequesters(q, `question-${question.id}`, `${prefix}. ${who} needs an answer from the owner.`)
  }
}
