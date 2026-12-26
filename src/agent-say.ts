/** What the owner writes to one agent at work: it goes to that thread and no other, and stands with the words of the quest. */
import { openQuestionForThread, secretQuestion, SECRET_NOTICE } from "./ask.ts"
import { beginOwnerSayId, cancelOwnerSayId, hasOwnerSayId, invalidateLive, recordOwnerSay } from "./agents.ts"
import { keepWords, tellRun } from "./quests.ts"
import { hide } from "./secret.ts"
import { all, get, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Quest, Run } from "./types.ts"

/** The agent with this thread, when it works on the quest right now, and how its run is stored. */
function at(q: Quest, thread: string): { run: Run; keep: (r: Run) => void } | undefined {
  const works = (r: Run | undefined): r is Run => !!r && !r.ended && r.thread === thread
  for (const who of ["leader", "judge"] as const) {
    const run = q[who]
    if (works(run)) return { run, keep: r => { const now = get("quest", q.id); if (now?.[who]?.thread === thread) save("quest", { ...now, [who]: r }) } }
  }
  for (const t of all("task")) if (t.quest === q.id && t.state === "running") for (const who of ["run", "check"] as const) {
    const run = t[who]
    if (works(run)) return { run, keep: r => { const now = get("task", t.id); if (now?.state === "running" && now[who]?.thread === thread) save("task", { ...now, [who]: r }) } }
  }
}

/** The same `id` counts once, also after a restart. */
export async function sayToAgent(quest: Quest, thread: string, raw: string, id?: string): Promise<void> {
  const q = get("quest", quest.id), p = q && get("project", q.project)
  if (!q || !p) throw new Error("There is no such quest.")
  if (p.archived) throw new Error("This workspace is archived. Bring it back first.")
  if (id && hasOwnerSayId(q.id, thread, id)) return
  const question = openQuestionForThread(q, thread)
  if (question && secretQuestion(question)) throw new Error(SECRET_NOTICE)
  const text = hide(raw).trim().slice(0, 20_000)
  if (!text) throw new Error("Say something.")
  const to = q.state === "delivered" || q.state === "stopped" ? undefined : at(q, thread)
  if (!to) throw new Error("This agent is not running any more.")
  if (id && !beginOwnerSayId(q.id, thread, id)) return
  try {
    await tellRun(to.run, () => text, r => {
      keepWords(q.id, text)
      if (get("project", p.id)?.archived) return void t3.stop(r).catch(() => {})
      to.keep(r)
    })
    recordOwnerSay(q.id, thread, text, id)
    invalidateLive(to.run.server, thread)
  } catch (e) {
    if (id) cancelOwnerSayId(q.id, thread, id)
    throw e
  }
}
