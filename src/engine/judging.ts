/** Step 4: the Angel tries it. */
import { closeQuestions, hear, unheard, wordsTotal } from "../ask.ts"
import { HOUR, replacedWhy } from "../clock.ts"
import { FLASH_BRANCH, FLASH_REVIEW_MINUTES, FLASH_REVIEW_NOW, canResumeReview } from "../angel-review.ts"
import { currentGroup, discoverGroup, prepareEvidence, refreshGroup, type Refresh } from "./review-checkpoint.ts"
import { candidate, currentReview, ichorReviewProof } from "../ichor-review-proof.ts"
import { ICHOR_TSC_ID, needsIchorTypecheck } from "../ichor-typecheck.ts"
import { pendingRefinement } from "../god/pending-refinement.ts"
import { git } from "../git.ts"
import { wakeEngine } from "../hear.ts"
import { known, knows } from "../leaders.ts"
import { isFlash } from "../model-sets.ts"
import { formatProofsList } from "../proof-evidence.ts"
import { limitHit } from "../models.ts"
import { angelRoom, pictures } from "../proof.ts"
import { promiseRanges } from "../promise-verdict.ts"
import * as prompts from "../prompts.ts"
import { collectQuestProofs, formatProofs, mergeQuestProofs } from "../proving.ts"
import { get, save } from "../store.ts"
import { angelHost } from "../server-role.ts"
import { clockMayReplace, stepIsHeld } from "../stuck.ts"
import * as t3 from "../t3.ts"
import { riderFaults } from "../train.ts"
import type { Project, Quest, Shot } from "../types.ts"
import { extractBlock, forbiddenSmall, normalizePath, parseNameStatusZ } from "../small.ts"
import { FINDING_MAX, FINDINGS_MAX, type Kept, message, clean, list, texts, tasksOf, branchOf, fresh, parseFiles, unchanged } from "./kept.ts"
import { builtFrom, LINE_MAX, oneLine, short, fitSentences, about, stuck, mainFrom, numbers } from "./say.ts"
import { type Event, move, record, stepEvent, closeWait, judgeOpen, times, withThread } from "./record.ts"
import { sending, runSince, tellRun, settle, halt, over, limitReason, agent, keepJudge, unusable } from "./threads.ts"
import { wait, gitWait } from "./waits.ts"
import { lastTryBranch, leaveLane } from "./lane.ts"
import { attend, askTurn, car, riding, leaveTrain } from "./turn.ts"
import { isMultiRepoQuest, joinReposForJudging, multiRepoJudgeContext, questTouchedRepos, withRepoState } from "./quest-repos.ts"
import { campaignSiblings } from "./cut.ts"
import { readPair } from "./working.ts"
import { readShots } from "./part.ts"
import { FETCH_COMMIT } from "./part-join.ts"
import { testing } from "./together.ts"
import { readRawFindings, readMissingAsked, readGone, askedUsable, applyFindings } from "./findings.ts"
import { failedFlash, flashStop } from "./flash-recovery.ts"
import { flashEvidence, flashFindings, flashObservation, unansweredBlockers } from "./flash-verdict.ts"
import { openBlockers } from "../angel-blockers.ts"
import { narrowReview, reviewed, reviewScope } from "./review-scope.ts"
import { sendBack } from "./review-back.ts"
import { blockerWaits, divide, laneResults, startLanes } from "./review-lanes.ts"
import { leadText, type Share, together as joined } from "./review-split.ts"
import { scrubEngineText } from "../engine-text.ts"
import { hide } from "../secret.ts"

export function providerFailureDetail(l: Pick<t3.Look, "state" | "diagnostic" | "why">): string | undefined {
  if (l.state !== "failed" || !l.diagnostic) return undefined
  let raw = l.diagnostic
  if (/^\s*\{/.test(raw)) {
    try {
      let cur: unknown = JSON.parse(raw)
      for (let i = 0; i < 6 && cur !== undefined; i++) {
        if (typeof cur === "string") {
          if (/^\s*\{/.test(cur)) { cur = JSON.parse(cur); continue }
          if (cur.trim()) raw = cur
          break
        }
        if (!cur || typeof cur !== "object" || Array.isArray(cur)) break
        const rec = cur as Record<string, unknown>
        if (typeof rec.message === "string" && rec.message.trim()) { raw = rec.message; break }
        cur = rec.error ?? rec.data ?? rec.cause
      }
    } catch {}
  }
  const safe = clean(scrubEngineText(hide(raw)), 300)
  return safe || undefined
}

// Wish 1 is the goal. A verdict about the goal cannot stand in for an
// observation on each of the source excerpts that follow it.
export function groupedEvidence(raw: unknown, count: number) {
  if (!Array.isArray(raw)) return false
  const rows = raw.slice(0, FINDINGS_MAX)
  for (let of = 2; of <= count + 1; of++) {
    const matches = rows.filter(row => row?.of === of)
    if (matches.length !== 1 || matches[0]?.there !== true || !flashObservation(clean(matches[0].saw, 1_000))) return false
  }
  return true
}

export function readAsked(raw: unknown, knownIds: Set<string>, wishes: ReturnType<typeof prompts.wishesOf> = []): Quest["asked"] {
  if (!Array.isArray(raw)) return undefined
  const out: NonNullable<Quest["asked"]> = []
  for (let i = 0; i < Math.min(raw.length, FINDINGS_MAX); i++) {
    const item = raw[i]
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const rec = item as { of?: unknown; what?: unknown; there?: unknown; saw?: unknown; proof?: unknown; proofs?: unknown; promises?: unknown }
    const ofN = typeof rec.of === "number" && Number.isInteger(rec.of) && rec.of > 0 ? rec.of : i + 1
    const what = clean(rec.what, 500)
    const saw = clean(rec.saw, 1_000)
    if (!what && !saw) continue
    const rawIds = rec.proof !== undefined ? rec.proof : rec.proofs
    const ids = [...new Set(
      list(rawIds, 20)
        .filter((x): x is string => typeof x === "string")
        .map(x => x.trim())
        .filter(id => knownIds.has(id)),
    )]
    const source = wishes.find(w => w.n === rec.of)
    const entry = { of: ofN, what, there: rec.there === true, saw, proofs: ids }
    if (source && rec.promises !== undefined) {
      const unique = raw.slice(0, FINDINGS_MAX).filter(row => row?.of === ofN).length === 1
      const links = unique && typeof rec.there === "boolean" ? rec.promises : []
      out.push({ ...entry, promises: promiseRanges(source.text, links, knownIds) })
    } else out.push(entry)
  }
  return out.length ? out : undefined
}

const reviewing = new Set<string>()
/** The Angel of a quest that has answered while others of its review still look. */
const answered = new Map<string, string>()

export async function judging(p: Project, q: Kept) {
  if (reviewing.has(q.id)) return
  reviewing.add(q.id)
  try { return await judgeStep(p, q) }
  finally { reviewing.delete(q.id) }
}

async function judgeStep(p: Project, q: Kept) {
  const project = get("project", p.id)
  if (!project || project.archived) return
  p = project
  const ichor = needsIchorTypecheck(p)
  const current = () => {
    const now = fresh(q)
    return now?.state === "judging" && now.project === p.id && now.reviewTask === q.reviewTask ? now : undefined
  }
  const initial = current()
  if (!initial) return
  q = initial
  // A finished quest that clashes with main is tried on its own version while it waits. When the Angel has passed it, it waits for its turn.
  if (q.unjoin && !testing.has(q.id)) {
    const back = await git(p, `git push -q -f origin "origin/$B:refs/heads/$B-was"
git cat-file -e "$BEFORE^{commit}" 2>/dev/null || git fetch -q origin "$BEFORE"
git push -q -f origin "$BEFORE:refs/heads/$B"`, { B: branchOf(q), BEFORE: q.unjoin })
    if (!current()) return
    if (!back.ready) return wait(q, gitWait(back.err))
    if (!back.ok) throw new Error(`The branch could not go back to before the join: ${back.err}`)
    return void move(q, { unjoin: undefined, commit: undefined })
  }
  const early = !!q.clash
  if (testing.has(q.id) || (early && q.passed)) return
  let prepared: Refresh | undefined
  let intact = () => true
  const protectedReview = () => !prepared || (intact() && !!currentGroup(prepared, true) &&
    ![...prepared.inside, ...prepared.riders].some(o => testing.has(o.id)))
  let invalid = false
  if (ichor && q.reviewCheckpoint && !q.short && (q.judge || q.provedCommit !== undefined)) {
    const batch = discoverGroup(q, true)
    if (batch) {
      if ([...batch.inside, ...batch.riders].some(o => testing.has(o.id))) return
      const result = await prepareEvidence(batch)
      const latest = current()
      if (!latest || latest.resuming || !currentGroup(batch, true, true) ||
          [...batch.inside, ...batch.riders].some(o => testing.has(o.id))) return
      if (result.status === "ready") {
        prepared = batch
        intact = result.intact
        if (!protectedReview()) return
      } else if (result.status === "invalid" && result.intact()) invalid = true
      else return
      q = latest
    } else invalid = true
  }
  if (ichor && (invalid || q.short || (q.judge ? !currentReview(q) : q.provedCommit !== undefined && !candidate(q)))) {
    const why = "The Angel needs current TypeScript proof and a fresh review."
    const keep = !invalid && !q.short && refreshGroup(q)
    if (keep && !q.judge) return // testTick refreshes only the compiler, retaining the Angel wait.
    const reset = keep ? move(q, { judge: undefined, passed: undefined }) :
      move(q, { judge: undefined, short: undefined, passed: undefined, why,
        provedCommit: undefined, tested: undefined, reviewCheckpoint: undefined,
      }, ...closeWait(q))
    if (reset) for (const old of new Set([q.judge, q.short?.by])) {
      if (!old || old.ended) continue
      closeQuestions(q, why, item => item.thread === old.thread)
      void t3.retireReview(old)
    }
    return
  }
  // The Angel had passed it before the short helper check went away. The test before going live takes its place.
  if (q.short && pendingRefinement(p, q)) return
  if (q.short && q.short.by && q.judge && !q.judge.ended && q.judge.thread !== q.short.by.thread) void halt(q.judge)
  if (q.short) return void move(q, { state: "pushing", judge: q.short.by ?? q.judge, short: undefined, why: undefined }, ...closeWait(q), { what: "pushing" })
  const judgeServer = q.judge ? get("server", q.judge.server) : undefined
  if (q.judge && !q.judge.ended && (!judgeServer || !canResumeReview(q.judge, judgeServer) || !angelHost(p, judgeServer))) {
    const old = q.judge
    const why = "The Angel needs a new review thread on an eligible server."
    const replaced = move(q, { judge: undefined, why }, ...closeWait(q))
    if (replaced) {
      closeQuestions(q, why, item => item.thread === old.thread)
      void t3.retireReview(old)
    }
    return
  }
  const B = branchOf(q)
  if (!q.judge) {
    const stopped = flashStop(q)
    if (stopped && q.provedCommit === q.commit) return stuck(q, stopped, "answer")
    if (stepIsHeld(q, "judge")) return
    let cur = q
    let smallRawDiff: string | undefined
    const multiRepo = isMultiRepoQuest(p, tasksOf(cur), cur)
    if (multiRepo) {
      if (!cur.commit) {
        stepEvent(cur, "join")
        const joined = await joinReposForJudging(p, cur, tasksOf(cur), true)
        if (get("project", p.id)?.archived || !current()) return
        if (!joined.ok) {
          if ("wait" in joined) return wait(cur, joined.wait)
          const latest = fresh(cur) ?? cur
          const other = latest.moved?.by ?? (joined.conflict.subj ? `${joined.conflict.repo.id}/main: ${clean(joined.conflict.subj, 180)}` : undefined)
          return askTurn(p, latest, { files: joined.conflict.files, other, from: mainFrom(latest) }, joined.conflict.repo.id)
        }
        const latest = fresh(cur)
        if (!latest || latest.state !== "judging" || latest.judge) return
        const stored = move(latest, {
          commit: joined.primaryCommit,
          repos: joined.repos,
          provedCommit: latest.commit === joined.primaryCommit ? latest.provedCommit : undefined,
        })
        if (!stored) return
        cur = stored
      }
    } else if (!cur.commit) {
      // One quest = one branch: test and review the quest's own branch directly without re-joining main.
      // Main movement is reconciled at landing (land.ts) after the Angel passes.
      const cars = early ? [] : riding(cur)
      if (!cars.length) {
        const own = await git(p, `head=$(git rev-parse "origin/$B")
onto=$(git merge-base "origin/$MAIN" "$head" 2>/dev/null || git rev-parse "origin/$MAIN")
printf '@onto %s\\n@head %s\\n' "$onto" "$head"
if [ "\${SMALL:-0}" = "1" ]; then
  printf '@diff-start\\0'
  git diff --name-status -z --no-renames "$onto...$head"
  printf '@diff-end\\n'
fi`, { B, ...(cur.small && { SMALL: "1" }) })
        if (get("project", p.id)?.archived || !current()) return
        if (!own.ready) return wait(cur, gitWait(own.err))
        const commit = /^@head ([0-9a-f]{40}|[0-9a-f]{64})$/m.exec(own.out)?.[1]
        const onto = /^@onto ([0-9a-f]{40}|[0-9a-f]{64})$/m.exec(own.out)?.[1]
        if (!own.ok || !commit) throw new Error(`The branch of the quest is gone: ${own.err}`)
        if (cur.small) smallRawDiff = extractBlock(own.out, "@diff-start", "@diff-end")
        const latest = fresh(cur)
        if (!latest || latest.state !== "judging" || latest.judge) return
        const stored = move(latest, {
          commit,
          ...(latest.small && onto && { onto }),
          smallChecked: latest.commit === commit ? latest.smallChecked : undefined,
          provedCommit: latest.commit === commit ? latest.provedCommit : undefined,
        })
        if (!stored) return
        cur = stored
      } else {
        // Explicit conflict-resolution train: join riders onto the lead branch once.
        stepEvent(cur, "join")
        const m = await git(p, `git checkout -q -B judge "origin/$B"
onto=$(git rev-parse "origin/$MAIN")
echo "@own $(git rev-parse HEAD)"
git merge-base --is-ancestor "$onto" HEAD || echo @newer
ok=1
for r in "origin/$MAIN" $CARS; do git merge -q --no-edit "$r" >/dev/null 2>&1 || { ok=0; break; }; done
if [ "$ok" -eq 0 ]; then
  git diff --name-only --diff-filter=U | sed 's/^/@file /'
  git merge --abort 2>/dev/null || true
  printf '@subj %s\\n' "$(git log -1 --format='%s' "origin/$MAIN" 2>/dev/null | head -n 1)"
  echo @conflict
  exit 9
fi
git push -q origin "HEAD:refs/heads/$B"
printf '@onto %s\\n@head %s\\n' "$onto" "$(git rev-parse HEAD)"`, { B, CARS: cars.map(o => `origin/${branchOf(o)}`).join(" ") })
        if (get("project", p.id)?.archived || !current()) return
        if (!m.ready) return wait(cur, gitWait(m.err))
        const own = /^@own ([0-9a-f]{40}|[0-9a-f]{64})$/m.exec(m.out)?.[1], turn = fresh(cur)?.turn
        if (own && turn?.with?.length && !turn.before) save("quest", { ...fresh(cur)!, turn: { ...turn, before: own } } as Kept)
        if (/^@conflict$/m.test(m.out)) {
          const latest = fresh(cur) ?? cur
          const files = parseFiles(m.out)
          const subj = /^@subj (.*)$/m.exec(m.out)?.[1]?.trim() ?? ""
          const other = latest.moved?.by ?? (subj ? `main: ${clean(subj, 180)}` : undefined)
          return askTurn(p, latest, { files, other, from: mainFrom(latest) })
        }
        const commit = /^@head ([0-9a-f]{40}|[0-9a-f]{64})$/m.exec(m.out)?.[1]
        if (!m.ok || !commit) throw new Error(`The quest could not be put together with ${p.branch}: ${m.err}`)
        const latest = fresh(cur)
        if (!latest || latest.state !== "judging" || latest.judge) return
        const stored = move(latest, {
          commit,
          ...(/^@newer$/m.test(m.out) && { joinedMain: true }),
          smallChecked: latest.commit === commit ? latest.smallChecked : undefined,
          provedCommit: latest.commit === commit ? latest.provedCommit : undefined,
        })
        if (!stored) return
        cur = stored
      }
    }
    if (cur.small && cur.smallChecked !== cur.commit) {
      if (smallRawDiff === undefined) {
        const g = await git(p, `${FETCH_COMMIT}
git checkout -q --detach "$COMMIT"
printf '@diff-start\\0'
git diff --name-status -z --no-renames "origin/$MAIN...HEAD"
printf '@diff-end\\n'`, { COMMIT: cur.commit! })
        if (get("project", p.id)?.archived) return
        if (!current()) return
        if (!g.ready) return wait(cur, gitWait(g.err))
        if (g.ok) smallRawDiff = extractBlock(g.out, "@diff-start", "@diff-end")
        if (smallRawDiff === undefined) return wait(cur, gitWait(g.err || "Could not read changed files."))
      }
      const entries = parseNameStatusZ(smallRawDiff)
      const bad = forbiddenSmall(entries)
      if (bad) return void leaveLane(cur, bad, lastTryBranch(cur))
      const checked = move(cur, { smallChecked: cur.commit, files: entries.map(e => normalizePath(e.path)) })
      if (!checked) return
      cur = checked
    }
    if (cur.provedCommit !== cur.commit) {
      if (ichor) return // Even an empty plan waits for the workshop.
      const plan = collectQuestProofs(tasksOf(cur), cur.proofs, cur.scope)
      // The next free workshop takes it, together with other quests that are ready.
      if (plan.runWants.length) return
      const proven = move(cur, { ...(plan.entries.length && { proofs: mergeQuestProofs(plan) }), provedCommit: cur.commit, tested: undefined })
      if (!proven) return
      cur = proven
    }
    const beforeJudge = current()
    if (get("project", p.id)?.archived || !beforeJudge || beforeJudge.state !== "judging" || beforeJudge.judge) return
    const stop = flashStop(beforeJudge)
    if (stop) return stuck(beforeJudge, stop, "answer")
    const checked = ichor ? candidate(beforeJudge) : undefined
    if (ichor && (!checked || !protectedReview())) return
    const starts = (beforeJudge.starts ?? 0) + 1
    const proofText = (flash: boolean) => Promise.all((beforeJudge.proofs ?? []).map(pr =>
      ichor && pr.id === ICHOR_TSC_ID
        ? ichorReviewProof(pr, beforeJudge.findings)
        : flash && pr.state === "ok"
        ? formatProofsList([pr], 360, undefined, true)
        : pr.state === "ok" && pr.now?.last && !pr.before && !pr.what.before
        ? formatProofsList([pr], Math.max(240, (pr.what.run?.length ?? 0) + 135))
        : formatProofs([pr], 600))).then(all => all.join("\n") || undefined)
    const reviewBase = ichor ? beforeJudge.tested!.commit : `origin/${beforeJudge.tested?.commit !== beforeJudge.commit && beforeJudge.tested?.ref ? beforeJudge.tested.ref : B}`
    const known_ = reviewScope(beforeJudge, prompts.wishesOf(beforeJudge), multiRepo)
    const promptOf = (model: string, files: string, proofs: string | undefined, scope: string | undefined, quick: boolean) => prompts.judge(p, beforeJudge, {
      model, files, proofs, scope, quick, godNote: beforeJudge.godNote?.step === "judge" ? beforeJudge.godNote.text : undefined,
      multiRepo: multiRepoJudgeContext(p, beforeJudge, tasksOf(beforeJudge)), tasks: isFlash(model) ? [] : tasksOf(beforeJudge),
      ...(!isFlash(model) && { known: known(p, beforeJudge, { noLeaderNotes: true }), knows: knows(beforeJudge) }),
      siblings: campaignSiblings(beforeJudge), with: beforeJudge.tested?.ref ? beforeJudge.tested.with.filter(n => n !== beforeJudge.n) : undefined,
      passed: beforeJudge.passed, early: !!beforeJudge.clash, cars: riding(beforeJudge).map(car), righted: beforeJudge.testsRighted,
    })
    if (blockerWaits(p, beforeJudge)) return // laneTick sends it to repair.
    const [, ...rest] = divide(p, beforeJudge)
    const beside: Share[] = await startLanes(p, beforeJudge, rest, (_, n, text) => agent(p, "judge", q.id, {
      title: t3.titles.judge(beforeJudge),
      reviewGuard: ichor ? () => { const now = current(); return !!now && !now.judge && protectedReview() && candidate(now) === checked } : undefined,
      base: reviewBase, media: beforeJudge.media, noteText: (beforeJudge.words ?? []).join("\n"), forceWords: true,
      review: async model => {
        const flash = isFlash(model), proofs = await proofText(flash)
        // Its own numbers, so that the Angel of the quest keeps the next one.
        return { branch: `${B}${flash ? FLASH_BRANCH : "-judge-"}${starts * 100 + n}`, message: files => promptOf(model, files, proofs, [text, known_].filter(Boolean).join("\n"), false) }
      },
    }))
    if (rest.length && (!current() || current()!.judge || !protectedReview())) return
    const shared = leadText(prompts.wishesOf(beforeJudge).map(w => w.n), beside)
    let reserved = false
    const canStart = () => {
      const cur = current()
      return reserved && protectedReview() && cur?.state === "judging" && cur.project === p.id && !cur.judge && cur.starts === starts && candidate(cur) === checked
    }
    const r = await agent(p, "judge", q.id, {
      title: t3.titles.judge(beforeJudge),
      reviewGuard: ichor ? canStart : undefined,
      base: reviewBase,
      media: beforeJudge.media, noteText: (beforeJudge.words ?? []).join("\n"), forceWords: !!beforeJudge.soundFailed?.judge,
      // Build the prompt after placement so quest choices and stand-ins get their own review format.
      review: async model => {
        const flash = isFlash(model)
        const proofs = await proofText(flash)
        // Reserve the branch before submission. After a crash T3 can otherwise
        // rediscover an earlier thread by title and branch alone.
        const cur = current()
        if (ichor && flash && cur?.state === "judging" && !cur.judge && cur.starts === beforeJudge.starts &&
            candidate(cur) === checked && protectedReview()) {
          const next = move(cur, { starts })
          reserved = !!next
          if (prepared && next) {
            const updated = discoverGroup(next, true)
            if (!updated) reserved = false
            else prepared = updated
          }
        }
        const scope = [shared, known_].filter(Boolean).join("\n") || undefined
        return {
          branch: `${B}${flash ? FLASH_BRANCH : "-judge-"}${starts}`,
          message: files => beforeJudge.small
            ? prompts.look(p, beforeJudge, { model, files, proofs, scope })
            : promptOf(model, files, proofs, scope, narrowReview(beforeJudge, prompts.wishesOf(beforeJudge), multiRepo)),
        }
      },
    })
    const now = current()
    if ("wait" in r) return now && !now.judge && protectedReview() &&
      (!ichor || (now.starts === (reserved ? starts : beforeJudge.starts) && candidate(now) === checked)) ? wait(now, r) : undefined
    if (!now || now.judge || now.commit !== beforeJudge.commit) return t3.retireReview(r)
    const startedServer = get("server", r.server)
    if (ichor && (!canStart() || !isFlash(r.model) || !startedServer || !canResumeReview(r, startedServer) || !angelHost(p, startedServer))) return t3.retireReview(r)
    const judge = ichor ? { ...r, candidate: checked, reviewedThread: r.thread } : r
    const ev: Event[] = now && !judgeOpen(now, now.round) ? [{ what: "judge", n: now.round, server: r.server, model: r.model, why: limitReason(p, now, "judge", r.model) }] : []
    if (get("project", p.id)?.archived || !move(beforeJudge, { judge: hear(judge, r.heard ?? wordsTotal(beforeJudge)), commit: beforeJudge.commit, starts, threads: withThread(now ?? beforeJudge, r.thread), why: undefined,
      ...(isFlash(r.model) && now?.slow?.told && { slow: { ...now.slow, told: undefined } }),
    }, ...closeWait(now ?? beforeJudge), ...ev)) return halt(r)
    return
  }
  // It has passed its part. Until the others have answered there is nothing to read again.
  if (answered.get(q.id) === `${q.judge.thread} ${q.judge.started}` && laneResults(p, q).busy && !unheard(q, q.judge).length) return
  const att = await attend(p, { who: "judge", questId: q.id })
  if (att.handled) return
  const { q: now, run: r, look: l } = att
  const stillCurrent = () => {
    const cur = current()
    return !!cur && protectedReview() && unchanged(cur.judge, r) && (!ichor || currentReview(cur, r))
  }
  if (!stillCurrent()) return
  const flash = isFlash(r.model)
  if (l.state === "busy") {
    const cur = l.link && l.link !== r.link ? save("quest", { ...now, judge: { ...r, link: l.link } }) as Kept : now
    // Its time begins anew once the question has arrived.
    if (sending.has(r.thread)) return
    const finalLook = cur.small || (flash && (!!cur.passed || narrowReview(cur, prompts.wishesOf(cur), isMultiRepoQuest(p, tasksOf(cur), cur))))
    const nudgeAt = finalLook ? HOUR.look : flash ? FLASH_REVIEW_MINUTES * 60_000 : undefined
    const elapsed = Date.now() - runSince(r)
    if (nudgeAt && !cur.slow?.told && elapsed > nudgeAt) {
      save("quest", { ...cur, slow: { ...cur.slow, told: true } } as Kept)
      tellRun(r, () => flash ? FLASH_REVIEW_NOW : prompts.LOOK_NOW, keepJudge(cur), { guardAsk: "judge", guard: stillCurrent })
        .catch(e => console.error(`Quest ${cur.n}: the Angel was not asked for its answer:`, message(e)))
      return
    }
    const replaceAt = nudgeAt ? 2 * nudgeAt : HOUR.angel
    // Sending the nudge starts a fresh interval for the same thread.
    const overMs = elapsed - (nudgeAt ?? HOUR.angel)
    // A Flash review has a short, known budget, so each one that hangs counts as an attempt on this commit. Any other Angel is replaced once.
    if ((flash || !cur.slow?.judge) && overMs > 0 && clockMayReplace(cur, "judge", r, overMs)) {
      const why = replacedWhy("judge", replaceAt)
      if (flash) {
        failedFlash(cur, over(r, l.link), false, why)
        const left = fresh(cur)
        if (!left?.judge || left.judge.ended) void halt(r)
        return
      }
      if (move(cur, { judge: undefined, slow: { ...cur.slow, judge: true, told: undefined }, why }, { what: "lost", who: "judge", server: r.server, model: r.model, cause: "answer", why })) void halt(r)
    }
    return
  }
  let a = l.state === "done" && !limitHit(l)
    ? t3.answer<{ passed?: unknown; small?: unknown; built?: unknown; customers?: unknown; look?: unknown; evidence?: unknown; asked?: unknown; findings?: unknown; problems?: unknown; notes?: unknown; gone?: unknown; shots?: unknown; pair?: unknown; learned?: { memory?: unknown; skills?: unknown } }>(l.text)
    : undefined
  if (a && now.small && a.small === false) {
    void settle(over(r, l.link))
    const reasons = [...readRawFindings(a).map(f => f.text), ...texts(a.evidence, 5, 300)].filter(Boolean)
    return void leaveLane(now, reasons.join("; ") || "The Angel found this is not a small change.", lastTryBranch(now))
  }
  const evidence = flash ? flashEvidence(a?.evidence) : texts(a?.evidence, 20, 500)
  if (!a || typeof a.passed !== "boolean") {
    const missing = !a || (a.passed === undefined && !readRawFindings(a).length && !readMissingAsked(a.asked).length)
    const detail = !l.gone && !l.lost && l.why === "The agent failed." ? providerFailureDetail(l) : undefined
    const seen = detail ? { ...l, why: detail } : l
    const what = flash && detail
      ? `The Angel gave no verdict with proof: ${detail}`
      : "The Angel gave no verdict with proof"
    return unusable(now, "judge", r, seen, what, missing ? now.commit : undefined)
  }
  const beside = laneResults(p, now)
  const alone = flash ? flashFindings(a) : [...readRawFindings(a), ...readMissingAsked(a.asked)]
  if (alone?.some(f => f.weight === "must") || !beside.busy) answered.delete(now.id)
  // A blocker is repaired at once. A pass needs the word of every Angel.
  else if (alone && a.passed) return void answered.set(now.id, `${r.thread} ${r.started}`)
  a = joined(a, beside.answers)
  const gone = readGone(a.gone)
  let rawFindings = flash ? flashFindings(a) : [...readRawFindings(a), ...readMissingAsked(a.asked)]
  if (!rawFindings) return unusable(now, "judge", r, l, "The Angel gave an incomplete wish or a blocker without an observed failure")
  let applied = applyFindings(now.findings, rawFindings, now.round, gone, true)
  if (!applied.musts.length && !a.passed && !rawFindings.length) {
    if (flash) return unusable(now, "judge", r, l, "The Angel rejected the change without identifying a material failure")
    // Some say why only in their notes: that is what has to be repaired.
    const why = clean(texts(a.notes, FINDINGS_MAX, FINDING_MAX).join("\n"), FINDING_MAX)
    rawFindings = [{ text: why || "The Angel did not say why.", weight: "must" }]
    applied = applyFindings(now.findings, rawFindings, now.round, gone, true)
  }
  const hasLater = applied.hasLaterGiven || applied.findings.some(f => f.weight === "later" && f.open)
  const wishes = prompts.wishesOf(now)
  const asked = readAsked(a.asked, new Set((now.proofs ?? []).map(pr => pr.id)), wishes)
  if (!applied.musts.length) {
    const observed = flash ? flashObservation : Boolean
    if (!evidence.some(observed) && !asked?.some(x => observed(x.saw))) return unusable(now, "judge", r, l, "The Angel gave no verdict with proof")
    if (now.sourceItems && now.sourceItems.length > 1 && !groupedEvidence(a.asked, now.sourceItems.length)) {
      return unusable(now, "judge", r, l, "The Angel must give an observation for each grouped outcome")
    }
    if (flash && unansweredBlockers(a, openBlockers(now)).length) {
      return unusable(now, "judge", r, l, "The Angel passed without saying whether the earlier blockers are repaired")
    }
    // Flash can provide useful proof in evidence without filling out every optional field.
    if (!flash && hasLater && !askedUsable(a.asked, wishes)) return unusable(now, "judge", r, l, "The Angel gave no usable check of what was asked")
  }
  const judge = over(r, l.link)
  const guilty = [...riderFaults(applied.musts.map(m => m.text), now.turn?.with ?? []).keys()]
  if (guilty.length) {
    void settle(judge)
    record(now, { what: "back", n: now.round, server: judge.server, model: judge.model, cause: "merge", repairSource: "merge", why: applied.musts.map(m => m.text).join(" ") })
    return leaveTrain(now, guilty, `The Angel found that ${numbers(guilty)} did not come through the join, so it left the train.`)
  }
  if (applied.musts.length) {
    void settle(judge)
    if (now.small && now.round >= 2) {
      return void leaveLane(now, `Second quick look still found problems: ${applied.musts.map(m => m.text).join("; ")}`, lastTryBranch(now))
    }
    // An earlier blocker that nobody spoke of stays open for the next Angel.
    if (flash) for (const f of unansweredBlockers(a, openBlockers(now))) for (const x of applied.findings) if (x.n === f.n) x.open = true
    await sendBack(p, now, applied, judge, asked, after => ({
      reviewed: reviewed(after, wishes, asked),
      ...(after.lanes && { lanes: after.lanes.map(x => beside.used.has(x.run.thread) ? { ...x, taken: true } : x) }),
    }), () => {
      const after = current()
      return !protectedReview() || get("project", q.project)?.archived || after?.state !== "judging" || !after.judge || !unchanged(after.judge, r) || (ichor && !currentReview(after, r)) ? undefined : after
    })
    return
  }
  if (beside.lost) {
    void settle(judge)
    // What was seen stays. One Angel looks at the rest of the same version, and nothing is divided again.
    return void move(now, { judge: undefined, reviewed: reviewed(now, wishes, asked), lanesOff: now.commit, why: "One of the parallel checks gave no answer, so another Angel checks what is left." })
  }
  if ((a.pair || a.shots) && pendingRefinement(p, now)) return
  const deadline = Date.now() + 25_000
  const fetchBounded = <T>(work: Promise<T>, fallback: T) => {
    const ms = deadline - Date.now()
    if (ms <= 0) return Promise.resolve(fallback)
    return Promise.race([
      work.catch(e => { console.warn("Proof skipped:", message(e)); return fallback }),
      Bun.sleep(ms).then(() => fallback),
    ])
  }
  const baseShots = (fresh(now)?.shots ?? []).filter(s => !s.pair)
  const room = angelRoom(baseShots)
  const judgePair = readPair(a.pair)
  let takenPair: Shot[] = []
  if (judgePair && room >= 2) {
    const [beforeRes, afterRes] = await Promise.all([
      fetchBounded(pictures(judge, p.id, [{ file: judgePair.before, what: "Before" }], 1), []),
      fetchBounded(pictures(judge, p.id, [{ file: judgePair.after, what: "After" }], 1), []),
    ])
    if (beforeRes.length === 1 && afterRes.length === 1) {
      takenPair = [
        { id: beforeRes[0]!.id, what: beforeRes[0]!.what, by: "judge", pair: "before" },
        { id: afterRes[0]!.id, what: afterRes[0]!.what, by: "judge", pair: "after" },
      ]
    }
  }
  const judgeShots = readShots(a.shots)
  let takenShots: { id: string; what: string }[] = []
  const shotsRoom = room - takenPair.length
  if (judgeShots?.length && shotsRoom > 0) {
    takenShots = await fetchBounded(pictures(judge, p.id, judgeShots, shotsRoom), [])
  }
  const after = current()
  // A report can arrive while pictures are fetched. Keep this Angel available to read it.
  if (after?.state === "judging" && unchanged(after.judge, r) && (unheard(after, after.judge).length || pendingRefinement(p, after))) return
  if (!protectedReview() || get("project", q.project)?.archived || after?.state !== "judging" || !after.judge || !unchanged(after.judge, r) || (ichor && !currentReview(after, r))) return
  void settle(judge)
  const oldPair = (after.shots ?? []).filter(s => !!s.pair)
  const existingShots = (after.shots ?? []).filter(s => !s.pair)
  const left = angelRoom(existingShots)
  // Passed before and only joined since: what was seen then still holds, also when this short look says nothing new about it.
  const pair = takenPair.length === 2 ? takenPair : after.passed ? oldPair : []
  const keptPair = left >= 2 ? pair : []
  const addedShots = left - keptPair.length > 0
    ? takenShots.slice(0, left - keptPair.length).map(s => ({ id: s.id, what: s.what, by: "judge" as const }))
    : []
  const mergedShots = [...existingShots, ...addedShots, ...keptPair]
  const shotsUpdate = keptPair.length || addedShots.length || oldPair.length
    ? { shots: mergedShots.length ? mergedShots : undefined }
    : {}
  const free = [...addedShots, ...keptPair.filter(s => s.pair === "after" && !oldPair.includes(s))].map(s => s.id)
  const proofs = free.length && after.proofs?.some(pr => pr.what.picture && !pr.shot)
    ? after.proofs.map(pr => pr.what.picture && !pr.shot && free.length ? { ...pr, shot: free.shift(), why: undefined } : pr)
    : undefined
  const built = clean(a.built, 600) || builtFrom(tasksOf(after))
  const customers = fitSentences(clean(a.customers, 600), 160) || (after.passed ? after.customers : undefined)
  const look = oneLine(clean(a.look, 600)) || undefined
  const learned = { memory: texts(a.learned?.memory, 8, 300), skills: list(a.learned?.skills, 4).map(s => ({ name: clean(s?.name, 60), text: clean(s?.text, 1_500) })).filter(s => s.name && s.text) }
  let passedRepos = after.repos
  if (passedRepos) {
    for (const r of questTouchedRepos(p, tasksOf(after), after)) {
      const c = passedRepos[r.id]?.commit
      if (c) passedRepos = withRepoState(passedRepos, r, { passed: c })
    }
  }
  const ev: Event[] = [{ what: "passed", n: after.round, server: judge.server, model: judge.model }, ...(after.clash ? [] : p.push === "alone" ? [{ what: "pushing" as const }] : [])]
  const next = move(after, { built, customers, look, evidence, ...(asked && { asked }), ...shotsUpdate, ...(proofs && { proofs }), ...(applied.findings.length && { findings: applied.findings }), left: undefined, learned, ...(after.godNote?.step === "judge" && { godNote: undefined }), passed: after.commit, reviewed: reviewed(after, wishes, asked), ...(passedRepos && { repos: passedRepos }), tries: 0, why: undefined,
    // Passed on its own version: now it waits for its turn, is joined once, and the Angel looks only at the join.
    ...(after.clash ? { state: "judging" as const, judge: undefined, commit: undefined, provedCommit: undefined, tested: undefined, trying: undefined } : { judge, state: p.push === "alone" ? "pushing" as const : "push?" as const }) }, ...ev)
  if (next) wakeEngine()
  if (next?.state === "push?") {
    const pushLine = next.built ? fitSentences(next.built, LINE_MAX) : ""
    about(next, "push", `${short(next)}${pushLine ? `\n${pushLine}` : ""}`, next.commit ?? "", times(next, "passed"))
  }
}
