/**
 * High-level write operations (`save`, `takeBack`, `saveSkill`, `refresh`), quest plan recording, and background tick.
 */
import { CUT_PATH, CUT_SKILL } from "../cut.ts"
import { homeGit } from "../git.ts"
import { hide, looksSecret } from "../secret.ts"
import { newId } from "../store.ts"
import type { Project, Quest, Task } from "../types.ts"
import { parseSkill, planPath, sanitizeWho, sanitizeWhy, truncateUtf8, validReadPath, validWritePath } from "./paths.ts"
import { COMMIT_SKILL_SCRIPT, TAKEBACK_SCRIPT } from "./scripts.ts"
import {
  address,
  qById,
  qLiveForUrl,
  qReadyForUrl,
  queueSave,
  resetIfUrlChanged,
  serialized,
  state,
  status,
} from "./state.ts"
import { drainReady, flushOne, syncNow } from "./sync.ts"
import {
  CUT_ID,
  CUT_WHY,
  HEX_SHA,
  MAX_FILE_BYTES,
  MAX_PLAN_BYTES,
  MAX_SAVE_RETRIES,
  MAX_SKILL_FILES,
  MAX_SKILL_TOTAL_BYTES,
  MAX_TAKEBACK_RETRIES,
  SECRET_REFUSAL,
  SLUG,
  type ChangeOp,
  type HomeStatus,
  type SaveResult,
  type SkillInputFile,
} from "./types.ts"

/**
 * Validates, queues safely in private-store, and immediately attempts to commit and push.
 * When offline, stays queued in private-store and is immediately readable via the cache overlay.
 * Refuses anything matching looksSecret without storing or logging it.
 */
export async function save(
  ops: ChangeOp[],
  why: string,
  who: string,
  id = newId(),
  opts?: { strict?: boolean },
): Promise<SaveResult> {
  const queued = queueSave(ops, why, who, id)
  if (!queued.ok) return queued
  const url = address()
  if (!url) return { ok: false, error: "The God's folder is turned off." }

  return serialized(async (): Promise<SaveResult> => {
    // Ensure older ready saves flush before this one so FIFO order is kept.
    for (;;) {
      const row = qReadyForUrl.get(url, Date.now())
      if (!row) break
      const isMine = row.id === queued.id
      const res = await flushOne(url, row, isMine && !!opts?.strict)
      if (isMine) {
        if (res.conflict) return { ok: false, conflict: true, error: res.conflict.error, latest: res.conflict.latest }
        if (res.permanent) return { ok: false, error: res.permanent, ...(res.permanent === SECRET_REFUSAL && { secret: true }) }
        if (res.pushed) return { ok: true, id: queued.id, pushed: true, commit: res.commit }
        return { ok: true, id: queued.id, pushed: false, queued: true, offline: res.offline }
      }
      if (res.permanent) continue
      if (!res.pushed) return { ok: true, id: queued.id, pushed: false, queued: true, offline: res.offline }
    }
    const still = qById.get(url, queued.id)
    if (!still) return { ok: true, id: queued.id, pushed: true, commit: state.cache?.head }
    if (still.dead) return { ok: false, error: still.error ?? "This save could not be applied." }
    return { ok: true, id: queued.id, pushed: false, queued: true, offline: still.error ?? state.lastOffline }
  })
}

const resOut = (r: { out: string }) => r.out

/**
 * Makes a new commit that undoes exactly one earlier save.
 * When later changes are in the way, changes nothing and returns a plain-English explanation.
 */
export async function takeBack(version: string, who = "the owner"): Promise<{ ok: true; commit: string } | { ok: false; error: string }> {
  const url = resetIfUrlChanged()
  if (!url) return { ok: false, error: "The God's folder is turned off." }
  if (typeof version !== "string" || !HEX_SHA.test(version)) return { ok: false, error: "Give a valid version to take back." }

  return serialized(async () => {
    await drainReady(url)
    if (qLiveForUrl.all(url).length > 0) {
      return { ok: false, error: "Cannot take back a change while there are unsent saves or the folder is offline." }
    }
    const saveId = `takeback-${newId()}`
    for (let attempt = 0; attempt < MAX_TAKEBACK_RETRIES; attempt++) {
      const r = await homeGit(
        url,
        TAKEBACK_SCRIPT,
        {
          VER: version,
          SAVE_ID: saveId,
          GIT_AUTHOR_NAME: sanitizeWho(who),
          GIT_AUTHOR_EMAIL: "ichor@localhost",
          GIT_COMMITTER_NAME: "Ichor",
          GIT_COMMITTER_EMAIL: "ichor@localhost",
        },
        { fetch: true, ms: 120_000 },
      )
      if (!r.ready || r.offline) {
        return { ok: false, error: `Cannot take back while offline: ${r.offline ?? (r.err || "GitHub did not answer.")}` }
      }
      if (/^@empty_repo$/m.test(r.out)) return { ok: false, error: "Nothing to take back yet." }
      if (/^@notfound$/m.test(r.out)) return { ok: false, error: "That version was not found in the folder's history." }
      if (/^@conflict$/m.test(r.out)) {
        return { ok: false, error: "Later changes are in the way, so this save could not be taken back. Nothing was changed." }
      }
      if (/^@noop$/m.test(r.out)) return { ok: false, error: "Nothing changed: this save was already undone." }
      const pushed = /^@pushed ([0-9a-f]{40,64})$/m.exec(r.out)?.[1]
      if (pushed) {
        await syncNow(url)
        return { ok: true, commit: pushed }
      }
      if (/^@retry$/m.test(r.out)) continue
      const perr = /^@pusherr (.*)$/m.exec(resOut(r))?.[1]?.trim() || r.err || "Could not send the take-back right now."
      return { ok: false, error: perr }
    }
    return { ok: false, error: "Could not take back right now because the folder kept changing. Try again." }
  })
}

/**
 * Commits and pushes an entire new skill folder under skills/<name>/ in one commit for "Take into the library".
 * Allows >20 files (up to 200 files, 100 KB each, 2 MB total) and executable bits, checking looksSecret on every file.
 * Does NOT widen validWritePath for God saves.
 */
export async function saveSkill(
  name: string,
  files: readonly SkillInputFile[],
  why: string,
  who = "the owner",
  publication?: { token: string; checkOnly: boolean },
): Promise<{ ok: true; commit: string } | { ok: false; error: string; secret?: boolean; unpublished?: boolean }> {
  const url = resetIfUrlChanged()
  if (!url) return { ok: false, error: "The God's folder is turned off." }
  if (typeof name !== "string" || !SLUG.test(name)) {
    return { ok: false, error: "This skill name is not allowed (use lowercase letters, numbers, and hyphens)." }
  }
  if (!Array.isArray(files) || !files.length) return { ok: false, error: "No skill files were given." }
  if (files.length > MAX_SKILL_FILES) return { ok: false, error: `This skill has too many files (limit is ${MAX_SKILL_FILES}).` }
  if (looksSecret(why) || looksSecret(who) || looksSecret(name)) return { ok: false, secret: true, error: SECRET_REFUSAL }

  const seen = new Set<string>()
  let totalBytes = 0
  let skillMdText: string | undefined
  const prepared: { fullPath: string; data: Uint8Array; exec: boolean }[] = []

  for (const f of files) {
    if (!f || typeof f.path !== "string" || !(f.data instanceof Uint8Array)) return { ok: false, error: "Invalid skill file entry." }
    const fullPath = `skills/${name}/${f.path}`
    if (!validReadPath(fullPath)) return { ok: false, error: `Path "${hide(f.path).slice(0, 80)}" is not allowed in a skill.` }
    if (seen.has(fullPath)) return { ok: false, error: `Duplicate file path "${f.path}".` }
    seen.add(fullPath)
    if (f.data.byteLength > MAX_FILE_BYTES) return { ok: false, error: `${f.path} exceeds the 100 KB file limit.` }
    totalBytes += f.data.byteLength
    if (totalBytes > MAX_SKILL_TOTAL_BYTES) return { ok: false, error: "This skill exceeds the 2 MB total size limit." }
    if (looksSecret(f.path) || looksSecret(Buffer.from(f.data).toString("utf8"))) {
      return { ok: false, secret: true, error: SECRET_REFUSAL }
    }
    if (f.path === "SKILL.md") skillMdText = Buffer.from(f.data).toString("utf8")
    prepared.push({ fullPath, data: f.data, exec: !!f.exec })
  }

  if (skillMdText === undefined) return { ok: false, error: "Skill is missing SKILL.md." }
  const parsed = parseSkill(`skills/${name}/SKILL.md`, skillMdText)
  if (!parsed.ok) return { ok: false, error: parsed.error }

  prepared.sort((a, b) => (a.fullPath < b.fullPath ? -1 : a.fullPath > b.fullPath ? 1 : 0))
  const manifest = prepared.map(f => `${f.exec ? "755" : "644"}|${f.fullPath}|${Buffer.from(f.data).toString("base64")}`).join("\n") + "\n"
  const saveId = `take-skill-${publication?.token ?? newId()}`

  return serialized(async () => {
    for (let attempt = 0; attempt < MAX_SAVE_RETRIES; attempt++) {
      const headProbe = await homeGit(url, `exit 0\n`, {}, { fetch: true, ms: 60_000 })
      if (!headProbe.ready || headProbe.offline) {
        return { ok: false, error: `Cannot save while offline: ${headProbe.offline ?? (headProbe.err || "Could not reach the folder.")}` }
      }
      const expectHead = headProbe.empty ? "EMPTY" : headProbe.head
      const res = await homeGit(
        url,
        COMMIT_SKILL_SCRIPT,
        {
          SAVE_ID: saveId,
          SKILL_NAME: name,
          REVIEWED: publication ? "1" : "0",
          CHECK_ONLY: publication?.checkOnly ? "1" : "0",
          EXPECT_HEAD: expectHead,
          WHY: sanitizeWhy(why),
          GIT_AUTHOR_NAME: sanitizeWho(who),
          GIT_AUTHOR_EMAIL: "ichor@localhost",
          GIT_COMMITTER_NAME: "Ichor",
          GIT_COMMITTER_EMAIL: "ichor@localhost",
        },
        { fetch: false, input: publication?.checkOnly ? "" : manifest, ms: 120_000 },
      )
      if (!res.ready || res.offline) {
        return { ok: false, error: `Cannot save while offline: ${res.offline ?? (res.err || "Could not reach the folder.")}` }
      }
      if (/^@converted$/m.test(res.out)) return { ok: false, unpublished: true, error: "Git changed the reviewed file." }
      if (/^@absent$/m.test(res.out)) return { ok: false, unpublished: true, error: "The skill was not published." }
      if (/^@exists$/m.test(res.out)) return { ok: false, unpublished: true, error: "A skill with this name is already in the library." }
      const sym = /^@symlink (.+)$/m.exec(res.out)?.[1]
      if (sym) return { ok: false, error: `Refused: ${sym} is a symlink.` }
      const pushed = /^@(?:pushed|already|noop) ([0-9a-f]{40,64})?$/m.exec(res.out)
      if (pushed) {
        await syncNow(url)
        return { ok: true, commit: pushed[1] || state.cache?.head || "" }
      }
      if (/^@retry$/m.test(res.out)) continue
      const perr = /^@pusherr (.*)$/m.exec(res.out)?.[1]?.trim() || res.err || "Could not push the skill."
      return { ok: false, error: perr }
    }
    return { ok: false, error: "Could not push right now because the folder kept changing. Try again." }
  })
}

/** Triggers an immediate sync and flushes any waiting pending saves immediately. */
export async function refresh(): Promise<HomeStatus> {
  const url = resetIfUrlChanged()
  if (!url) return status()
  await serialized(async () => {
    await syncNow(url)
    await drainReady(url, true)
  })
  return status()
}

/** The same redacted document for local Git and the optional shared library. */
export function planText(q: Quest, tasks: Task[]): string {
  const date = new Date(q.ended ?? q.at).toISOString().slice(0, 10)
  const sections: string[] = [
    `# Quest ${q.n}: ${q.title.trim()}`,
    "",
    `- Date: ${date}`,
    `- Rounds: ${q.round}`,
    `- Commit: ${q.commit ?? "(none)"}`,
    "",
    "## Goal",
    "",
    q.goal.trim() || "(none)",
    "",
    "## Plan",
    "",
    q.plan?.summary?.trim() || "(no plan summary)",
  ]

  sections.push("", "## Tasks", "")
  if (tasks.length) {
    for (const t of tasks) {
      sections.push(`### ${t.n}. ${t.title.trim()} (${t.role ?? "builder"}, ${t.state})`, "")
      sections.push(`**Brief:** ${t.brief.trim() || "(none)"}`, "")
      const outcome = [t.summary?.trim(), t.checked?.trim(), t.why?.trim()].filter(Boolean).join(" ") || t.state
      sections.push(`**Outcome:** ${outcome}`)
      if (t.commit) sections.push(`**Commit:** ${t.commit}`)
      sections.push("")
    }
  } else {
    sections.push("(no tasks)", "")
  }

  sections.push("## Tests", "")
  if (q.plan?.tests?.length) {
    for (const test of q.plan.tests) sections.push(`- ${test}`)
  } else {
    sections.push("(none)")
  }

  sections.push("", "## What was built", "", q.built?.trim() || "(not stated)")
  if (q.look?.trim()) sections.push("", `**Where to look:** ${q.look.trim()}`)

  sections.push("", "## Angel proof", "")
  if (q.evidence?.length) {
    for (const ev of q.evidence) sections.push(`- ${ev}`)
  } else {
    sections.push("(none)")
  }

  const raw = sections.join("\n").trimEnd() + "\n"
  const hidden = hide(raw)
  const hadSecret = hidden !== raw
  let body = hadSecret
    ? `${hidden.trimEnd()}\n\n> Note: text that looked like a secret was hidden when recording this plan.\n`
    : hidden
  body = truncateUtf8(body, MAX_PLAN_BYTES)
  // Re-run hide after truncation in case a cut changed boundary context.
  return hide(body)
}

// --- Quest delivery plan records ---

/**
 * Formats and queues plans/<workspace>/<n>-<name>.md for a delivered quest with fixed id `plan-<quest id>`.
 * Synchronous and non-blocking: never holds up finish(). Returns the relative path if queued, or undefined if off.
 */
export function recordPlan(project: Project, q: Quest, tasks: Task[]): string | undefined {
  const url = resetIfUrlChanged()
  if (!url) return undefined
  const path = planPath(project, q)
  if (!validWritePath(path)) return undefined

  const body = planText(q, tasks)
  const safeTitle = hide(q.title).replace(/[\r\n]+/g, " ").trim().slice(0, 80)
  const why = `Record plan for quest ${q.n}: ${safeTitle || "delivered quest"}`
  const res = queueSave([{ op: "write", path, text: body }], why, "Ichor", `plan-${q.id}`)
  if (!res.ok) {
    console.error(`Could not queue plan for quest ${q.n}: ${res.error}`)
    return undefined
  }
  return path
}

// --- Background tick (hooked into quests.ts tick()) ---

function needsCutSeed(url: string): boolean {
  if (!state.cache || state.cache.url !== url || state.cache.offline || state.cache.hadCut || state.cache.files.has(CUT_PATH)) return false
  if (qById.get(url, CUT_ID)) return false
  return !qLiveForUrl.all(url).some(row => {
    try { return (JSON.parse(row.ops) as ChangeOp[]).some(o => o.path === CUT_PATH) } catch { return false }
  })
}

function queueCutSeedIfNeeded(url: string) {
  if (!needsCutSeed(url)) return
  queueSave(
    [{ op: "write", path: CUT_PATH, text: CUT_SKILL, base: state.cache!.head || "" }],
    CUT_WHY,
    "Ichor",
    CUT_ID,
  )
}

/**
 * One non-blocking step of the God's folder engine with its own pauses.
 * Returns immediately when the folder is off or idle.
 */
export function homeTick() {
  const url = resetIfUrlChanged()
  if (!url || state.stepping) return
  const now = Date.now()
  const needsSync = !state.cache || state.cache.url !== url || state.syncWanted || now >= state.nextSyncAt
  const hasReady = !!qReadyForUrl.get(url, now)
  if (!needsSync && !hasReady && !needsCutSeed(url)) return

  state.stepping = true
  void serialized(async () => {
    const curUrl = resetIfUrlChanged()
    if (!curUrl) return
    if (!state.cache || state.cache.url !== curUrl || state.syncWanted) {
      await syncNow(curUrl)
    }
    queueCutSeedIfNeeded(curUrl)
    if (qReadyForUrl.get(curUrl, Date.now())) {
      await drainReady(curUrl)
    } else if (Date.now() >= state.nextSyncAt) {
      await syncNow(curUrl)
      queueCutSeedIfNeeded(curUrl)
      if (qReadyForUrl.get(curUrl, Date.now())) {
        await drainReady(curUrl)
      }
    }
  }).catch(e => {
    console.error("homeTick:", e instanceof Error ? e.message : e)
  }).finally(() => {
    state.stepping = false
  })
}
