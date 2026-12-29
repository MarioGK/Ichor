/** One God model in an isolated planning session. No regular chat, notes, pickup or action interpreter. */
import { belongs, myGod, NOT_HERE } from "../access.ts"
import { sha, type Me } from "../auth.ts"
import { canRun } from "../catalog.ts"
import { bringWithSound } from "../engine/threads.ts"
import { placeGod } from "../gods-home.ts"
import { clean, onlyOf, ownerOnlyMedia, safeQuestTitle } from "../member.ts"
import { pickAdaptive } from "../adaptive.ts"
import { recordModelError, recordModelFailure } from "../models.ts"
import type { PlanDraft, PlanReply } from "../plan-draft.ts"
import { isMultiRepo, projectRepos, repoTarget } from "../repos.ts"
import { GOD_HOME, forGods } from "../server-role.ts"
import { reserve, run } from "../servers.ts"
import { all, get } from "../store.ts"
import * as t3 from "../t3.ts"
import type { Project, Server } from "../types.ts"
import { planningPrompt, readPlanReply } from "./brainstorm-turn.ts"
import { protectedTerms, readSearch, searchPublic, type Reading } from "./plan-search.ts"

/** Only messages written here may cross the private planning API on a failed turn. */
export class PlanningIssue extends Error {}

function scope(d: PlanDraft, me: Me) {
  if (me.id !== d.by || !d.projects.length || (!me.owner && d.projects.length > 1)) throw new Error(NOT_HERE)
  return d.projects.map(id => {
    const p = myGod(me, id)
    if (p.archived) throw new Error(NOT_HERE)
    return p
  })
}

// Work from the snapshot already fetched by the Gods' home. No checkout, index update or
// command derived from user input. Never forward repository excerpts to a member's model.
const snapshot = `set -e
cd "$HOME/ichor/projects/$ID"
commit=$(git rev-parse --verify "refs/remotes/origin/$BRANCH^{commit}")
echo "Snapshot $commit"
git show "$commit:README.md" 2>/dev/null | head -c 1000
if [ -n "$TERMS" ]; then
  printf '\\nMatching lines:\\n'
  git grep --no-textconv -I -n -i -F -f - "$commit" -- '*.md' '*.ts' '*.tsx' '*.py' '*.cs' '*.rs' '*.kt' '*.go' '*.swift' '*.js' ':!**/secrets/**' ':!**/credentials/**' <<< "$TERMS" | sed 's/^[0-9a-f]*://' | cut -c 1-189 | head -n 14
fi`

async function evidence(s: Server, p: Project, words: string, owner: boolean, limit: number) {
  const quests = all("quest").filter(q => q.project === p.id).sort((a, b) => b.n - a.n).slice(0, 6)
    .map(q => `Q${q.n} (${q.state}) ${safeQuestTitle(q)}`).join("\n")
  if (!owner || !/^[\w-]+$/.test(p.id)) return { text: clean(quests) }
  const terms = [...new Set(words.toLowerCase().match(/[\p{L}\d_]{5,36}/gu))].slice(0, 10).join("\n")
  const repos = projectRepos(p)
  const multi = isMultiRepo(p)
  const snaps = await Promise.all(repos.map(async r => {
    const t = repoTarget(p, r)
    const res = await run(s, snapshot, { ID: t.id, BRANCH: t.branch, TERMS: terms }, "", 12_000)
    const body = res.ok ? res.out : "Snapshot unavailable."
    return {
      ok: res.ok,
      text: multi ? `[${r.id}]\n${body}` : body,
      digest: res.ok ? res.out.replace(/^Snapshot [a-f0-9]+\n/, "") : undefined,
    }
  }))
  const text = clean([quests, ...snaps.map(x => x.text)].join("\n")).slice(0, limit)
  const ok = snaps.some(x => x.ok)
  // Unrelated commits need not invalidate a review. Compare the actual excerpts used.
  return { text, digest: ok ? sha(snaps.map(x => x.digest ?? "").join("\n---\n")) : undefined }
}

export type PlanningReply = PlanReply & { evidenceKeys?: (string | null)[] }
function readEvidence(d: PlanDraft, projects: Project[], server: Server, owner: boolean) {
  const query = [d.turns.at(-1)!.text, d.turns[0]!.text].join(" ")
  return Promise.all(projects.map(p => evidence(server, p, query, owner, Math.floor(18_000 / projects.length))))
}

export async function checkEvidence(d: PlanDraft, me: Me, keys: (string | null)[]) {
  const projects = scope(d, me)
  const server = get("server", GOD_HOME)
  if (!me.owner || !server?.on || !forGods(server)) throw new PlanningIssue("The God can’t check the project evidence yet. Try Start again later.")
  const now = await readEvidence(d, projects, server, true)
  if (keys.some((key, i) => key && !now[i]?.digest))
    throw new PlanningIssue("A project snapshot is unavailable. Try Start when the God can read it again.")
  if (keys.some((key, i) => key && now[i]?.digest !== key))
    throw new PlanningIssue("Project evidence changed. Ask the God to update the review before starting.")
}

export async function brainstorm(d: PlanDraft, me: Me): Promise<PlanningReply> {
  const projects = scope(d, me), primary = projects[0]!, turn = d.turns.at(-1)
  if (!turn || turn.reply || d.quests || d.starting) throw new PlanningIssue("This planning turn is closed.")
  const chosen = pickAdaptive(primary, "god", { eligible: model => canRun(GOD_HOME, model) })
  if ("wait" in chosen) throw new PlanningIssue("The God’s model is unavailable. Try again later.")
  const server = placeGod(primary, chosen.model, s => canRun(s, chosen.model))
  if ("full" in server) throw new PlanningIssue("The God is unavailable. Your plan is saved. Try again later.")
  const release = reserve(server.id)
  try {
    for (const id of turn.media ?? []) {
      const m = get("media", id)
      if (!m || m.by !== me.id || (m.project ? !d.projects.includes(m.project) : !me.owner) || (!me.owner && ownerOnlyMedia(m)))
        throw new PlanningIssue("One of the attachments is unavailable.")
    }
    const files = turn.media?.length ? await bringWithSound(server, turn.media, {
      project: primary.id, model: chosen.model, noteText: turn.text,
    }) : undefined
    const readings = await readEvidence(d, projects, server, me.owner)
    const deadline = Date.now() + 240_000
    // Both passes use the same model, scope, evidence snapshot, reservation and time limit.
    const ask = async (web?: Reading[]) => {
      let session: Awaited<ReturnType<typeof t3.startPlanning>> | undefined
      let ended = false
      try {
        if (Date.now() >= deadline) throw new PlanningIssue("This turn took too long. Your plan is saved. Try again.")
        scope(d, me)
        const latest = get("server", server.id)
        if (!latest?.on || !forGods(latest) || latest.ssh !== server.ssh || !canRun(latest, chosen.model))
          throw new PlanningIssue("The God moved. Try again.")
        files?.validate()
        const message = planningPrompt(d, projects, me.owner, readings.map(r => r.text), files?.text ?? "", web)
        try {
          session = await t3.startPlanning(latest, {
            title: projects.length > 1 ? "Grand God · Private planning" : "God · Private planning",
            message, model: chosen.model, attachments: files?.attachments ?? [], audioRequired: files?.audioRequired,
          })
        } catch (error) {
          recordModelError(chosen.model, error)
          throw new PlanningIssue("The God could not start a private planning turn. Try again.")
        }

        while (Date.now() < deadline) {
          await Bun.sleep(2_000)
          if (projects.some(p => !belongs(me, p.id) || get("project", p.id)?.archived)) throw new Error(NOT_HERE)
          const seen = await t3.look(session, true)
          if (seen.state === "busy" || seen.state === "unknown") continue
          if (seen.state === "asks") throw new PlanningIssue("The God requested a tool or permission outside planning. Try again.")
          if (seen.state === "done" && !seen.text && Date.now() - session.started < 20_000) continue
          ended = true
          if (seen.state !== "done") {
            recordModelFailure(chosen.model, seen)
            throw new PlanningIssue("The God could not finish this turn. Try again.")
          }
          return seen.text
        }
        throw new PlanningIssue("This turn took too long. Your plan is saved. Try again.")
      } finally {
        if (session) {
          if (ended) void t3.settle(session, server)
          else void t3.retireReview(session)
        }
      }
    }

    let raw = await ask()
    const lookup = readSearch(raw)
    let web: Reading[] | undefined
    if (lookup) {
      scope(d, me)
      const blocked = protectedTerms(d, [...readings.map(r => r.text), files?.text ?? ""].join("\n"))
      web = await searchPublic(lookup, all("project"), { blocked })
      raw = await ask(web)
    }
    const reply = readPlanReply(d, raw, me.owner)
    if (!reply) throw new PlanningIssue("The God returned an incomplete plan. Try again.")
    if (web) reply.sources = reply.sources?.filter(s => !s.url || web.some(r => r.url === s.url))
    scope(d, me)
    if (!me.owner) {
      const safe = onlyOf(primary, reply)
      // A workspace name such as "Ideas" can match a phase or part of a public URL.
      safe.phase = reply.phase
      safe.sources?.forEach((s, i) => { if (s.url !== reply.sources?.[i]?.url) delete s.url })
      return safe
    }
    // Local briefs are visible to the destination's members. Never copy the whole conversation.
    if (reply.briefs) reply.briefs = reply.briefs.map(b => onlyOf(myGod(me, b.project), b))
    if (reply.phase === "review" && readings.some(r => r.digest)) {
      return { ...reply, evidenceKeys: readings.map(r => r.digest ?? null) }
    }
    return reply
  } finally { release() }
}
