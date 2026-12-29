/**
 * Remote synchronization, 3-way union merge, and flushing queued pending saves via own servers.
 */
import type { TakenBackCut } from "../cut.ts"
import { homeGit } from "../git.ts"
import { looksSecret } from "../secret.ts"
import { all, save as saveDoc } from "../store.ts"
import { waitUpTo } from "../wait-up-to.ts"
import { hasSecretInSave, mergeSkillFrontMatter, parseSkill, sanitizeWho, sanitizeWhy, validReadPath, validateOps } from "./paths.ts"
import { COMMIT_PUSH_SCRIPT, INSPECT_SCRIPT, MERGE_SCRIPT, skillBadReason, SYNC_SCRIPT } from "./scripts.ts"
import {
  backoffMs,
  notifyHome,
  qBump,
  qById,
  qDelete,
  qLiveForUrl,
  qMarkDead,
  qReadyForUrl,
  queueSave,
  serialized,
  state,
} from "./state.ts"
import {
  FIRST_ID,
  FIRST_INSTRUCTIONS,
  HEX_SHA,
  homeTiming,
  MAX_FILE_BYTES,
  MAX_SAVE_RETRIES,
  MAX_TOTAL_CACHE_BYTES,
  SECRET_REFUSAL,
  SKILL_MD_PATH,
  SLUG,
  type Cache,
  type CachedFile,
  type ChangeOp,
  type CommitEntry,
  type PendingRow,
  type QueuedOp,
  type ReadResult,
} from "./types.ts"

export async function syncNow(url: string): Promise<Cache | undefined> {
  const knownHead = state.cache && state.cache.url === url && !state.cache.empty && state.cache.head ? state.cache.head : ""
  const r = await homeGit(url, SYNC_SCRIPT, { KNOWN_HEAD: knownHead }, { fetch: true, ms: 120_000 })
  if (!r.ready) {
    state.lastOffline = r.offline ?? (r.err || "Could not reach the folder.")
    if (state.cache && state.cache.url === url) state.cache = { ...state.cache, offline: state.lastOffline }
    state.syncFails++
    state.nextSyncAt = Date.now() + backoffMs(state.syncFails)
    state.syncWanted = false
    notifyHome()
    return state.cache
  }
  if (/^@same_head$/m.test(r.out) && state.cache && state.cache.url === url && !state.cache.empty && state.cache.head === r.head) {
    const changed = state.cache.offline !== r.offline || state.cache.branch !== r.branch
    state.cache = { ...state.cache, branch: r.branch, syncedAt: Date.now(), offline: r.offline }
    state.lastOffline = r.offline
    state.syncWanted = false
    if (r.offline) {
      state.syncFails++
      state.nextSyncAt = Date.now() + backoffMs(state.syncFails)
    } else {
      state.syncFails = 0
      state.nextSyncAt = Date.now() + homeTiming.syncMs
    }
    if (changed) notifyHome()
    return state.cache
  }
  const hadInstructions = /^@had_inst 1$/m.test(r.out)
  const hadCut = /^@had_cut 1$/m.test(r.out)
  const takenBackCutList: TakenBackCut[] = []
  const files = new Map<string, CachedFile>()
  const skillBad = new Map<string, string>()
  const metaMap = new Map<string, { at: number; who: string; why: string }>()
  const takeBacks: CommitEntry[] = []
  const skillMeta = new Map<string, { at: number; who: string; why: string }>()
  let curMeta: { at: number; who: string; why: string } | undefined
  let totalBytes = 0
  const markSkillBad = (name: string, reason: string) => {
    if (SLUG.test(name) && !skillBad.has(name)) skillBad.set(name, reason)
  }
  for (const line of r.out.split("\n")) {
    if (line.startsWith("@skill_bad\t")) {
      const [, sname = "", kind = "", rel = ""] = line.split("\t")
      markSkillBad(sname, skillBadReason(kind, rel))
    } else if (line.startsWith("@blob\t")) {
      const [, mode = "100644", sha = "", sizeStr = "0", path = "", b64 = ""] = line.split("\t")
      if (!validReadPath(path)) {
        if (path.startsWith("skills/")) {
          const rest = path.slice("skills/".length)
          const slash = rest.indexOf("/")
          if (slash > 0) markSkillBad(rest.slice(0, slash), skillBadReason("bad_path", rest.slice(slash + 1)))
        }
        continue
      }
      const buf = Buffer.from(b64, "base64")
      if (buf.length > MAX_FILE_BYTES || totalBytes + buf.length > MAX_TOTAL_CACHE_BYTES) {
        if (path.startsWith("skills/")) {
          const rest = path.slice("skills/".length)
          const slash = rest.indexOf("/")
          if (slash > 0) {
            markSkillBad(rest.slice(0, slash), skillBadReason(buf.length > MAX_FILE_BYTES ? "too_big" : "cache_full", rest.slice(slash + 1)))
          }
        }
        continue
      }
      totalBytes += buf.length
      files.set(path, {
        path,
        text: buf.toString("utf8"),
        data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        exec: mode === "100755",
        size: Number(sizeStr) || buf.length,
        sha,
      })
    } else if (line.startsWith("@cut_tb\t")) {
      const [, commit = "", why = "", beforeB64 = "", afterB64 = ""] = line.split("\t")
      if (HEX_SHA.test(commit)) {
        takenBackCutList.push({
          commit,
          why,
          before: beforeB64 ? Buffer.from(beforeB64, "base64").toString("utf8") : "",
          after: afterB64 ? Buffer.from(afterB64, "base64").toString("utf8") : "",
        })
      }
    } else if (line.startsWith("@meta\t")) {
      const [, commit = "", atSec = "0", who = "", why = ""] = line.split("\t")
      const at = Number(atSec) * 1000
      curMeta = { at, who, why }
      if (HEX_SHA.test(commit) && /^take back\b/i.test(why.trim())) {
        takeBacks.push({ commit, why, who, at })
      }
    } else if (line.startsWith("@mpath\t") && curMeta) {
      const path = line.slice("@mpath\t".length)
      if (!metaMap.has(path)) metaMap.set(path, curMeta)
      if (path.startsWith("skills/")) {
        const rest = path.slice("skills/".length)
        const slash = rest.indexOf("/")
        if (slash > 0) {
          const sname = rest.slice(0, slash)
          if (!skillMeta.has(sname)) skillMeta.set(sname, curMeta)
        }
      }
    }
  }
  for (const [path, f] of files) {
    const m = metaMap.get(path)
    if (m) {
      f.at = m.at
      f.who = m.who
      f.why = m.why
    }
  }
  state.cache = {
    url,
    branch: r.branch,
    head: r.head,
    empty: r.empty,
    hadInstructions,
    hadCut,
    takenBackCut: takenBackCutList,
    syncedAt: Date.now(),
    offline: r.offline,
    files,
    takeBacks,
    skillBad,
    skillMeta,
  }
  state.lastOffline = r.offline
  state.syncWanted = false
  if (r.offline) {
    state.syncFails++
    state.nextSyncAt = Date.now() + backoffMs(state.syncFails)
  } else {
    state.syncFails = 0
    state.nextSyncAt = Date.now() + homeTiming.syncMs
    // Create the first instruction once if it has never existed in history.
    if (!hadInstructions && !files.has("god/INSTRUCTIONS.md") && !qById.get(url, FIRST_ID)) {
      const hasPendingInst = qLiveForUrl.all(url).some(row => {
        try { return (JSON.parse(row.ops) as ChangeOp[]).some(o => o.path === "god/INSTRUCTIONS.md") } catch { return false }
      })
      if (!hasPendingInst) {
        queueSave(
          [{ op: "write", path: "god/INSTRUCTIONS.md", text: FIRST_INSTRUCTIONS, base: r.head || "" }],
          "Create first instructions: be visual",
          "Ichor",
          FIRST_ID,
        )
      }
    }
  }
  notifyHome()
  return state.cache
}

export async function ensureLoaded(url: string) {
  if (!state.cache || state.cache.url !== url) {
    await serialized(async () => {
      if (!state.cache || state.cache.url !== url) await syncNow(url)
    })
  }
}

export async function waitInitialLoad(url: string, waitMs: number) {
  if (state.cache && state.cache.url === url) return
  const loading = ensureLoaded(url).catch(() => {})
  if (waitMs > 0) await waitUpTo(loading, waitMs)
}

/** Runs `git merge-file -p --union` on the own server so concurrent edits keep both texts. */
async function unionMerge(url: string, ours: string, base: string, theirs: string): Promise<string> {
  const nl = (s: string) => s.length > 0 && !s.endsWith("\n") ? `${s}\n` : s
  const payload = [
    Buffer.from(nl(ours), "utf8").toString("base64"),
    Buffer.from(nl(base), "utf8").toString("base64"),
    Buffer.from(nl(theirs), "utf8").toString("base64"),
  ].join("\n") + "\n"
  const r = await homeGit(url, MERGE_SCRIPT, {}, { fetch: false, input: payload, ms: 60_000 })
  if (!r.ready || !r.ok) throw new Error(`Could not merge concurrent edits: ${r.err || r.offline || "unknown error"}`)
  const m = /^@merged (.*)$/m.exec(r.out)
  if (!m) throw new Error("Merge produced no output.")
  return Buffer.from(m[1]!.trim(), "base64").toString("utf8")
}

class PermanentError extends Error {}

function notifySavedMessage(saveId: string, update: { pushed?: boolean; error?: string }, onlyPath?: string) {
  for (const m of all("message")) {
    if (!m.saved?.some(s => s.id === saveId && (!onlyPath || s.path === onlyPath))) continue
    let changed = false
    const saved = m.saved.map(s => {
      if (s.id !== saveId || (onlyPath && s.path !== onlyPath)) return s
      const nextPushed = update.pushed ? true : undefined
      const nextError = update.error || undefined
      if (s.pushed === nextPushed && s.error === nextError) return s
      changed = true
      return { path: s.path, id: s.id, ...(nextPushed && { pushed: true }), ...(nextError && { error: nextError }) }
    })
    if (changed) saveDoc("message", { ...m, saved })
  }
}

function notifyRowSavedMessages(rowId: string, ops: QueuedOp[], update: { pushed?: boolean; error?: string }) {
  notifySavedMessage(rowId, update)
  for (const op of ops) {
    for (const sid of op.supersedes ?? []) notifySavedMessage(sid, update, op.path)
  }
}

export async function flushOne(
  url: string,
  row: PendingRow,
  strict = false,
): Promise<{ pushed: boolean; commit?: string; offline?: string; permanent?: string; conflict?: { error: string; latest: ReadResult } }> {
  let ops: QueuedOp[]
  try { ops = JSON.parse(row.ops) as QueuedOp[] } catch {
    qMarkDead.run("Corrupted pending save.", url, row.id)
    notifySavedMessage(row.id, { error: "Corrupted pending save." })
    notifyHome()
    return { pushed: false, permanent: "Corrupted pending save." }
  }
  if (hasSecretInSave(ops, row.why, row.who)) {
    qDelete.run(url, row.id)
    notifyRowSavedMessages(row.id, ops, { error: SECRET_REFUSAL })
    notifyHome()
    return { pushed: false, permanent: SECRET_REFUSAL }
  }
  const opErr = validateOps(ops)
  if (opErr) {
    qMarkDead.run(opErr, url, row.id)
    notifyRowSavedMessages(row.id, ops, { error: opErr })
    notifyHome()
    return { pushed: false, permanent: opErr }
  }

  state.flushingUrl = url
  state.flushingId = row.id
  try {
    for (let attempt = 0; attempt < MAX_SAVE_RETRIES; attempt++) {
      // 1. Fetch newest state, check Ichor-Save trailer, and read affected files + bases.
      const uniqueBases = new Map<string, string>()
      for (const op of ops) {
        if (!uniqueBases.has(op.path)) uniqueBases.set(op.path, op.base ?? "")
      }
      const inspectInput = [...uniqueBases.entries()].map(([p, b]) => `${p}|${b}`).join("\n") + "\n"
      const ins = await homeGit(url, INSPECT_SCRIPT, { SAVE_ID: row.id }, { fetch: true, input: inspectInput, ms: 120_000 })
      if (!ins.ready || ins.offline) {
        const reason = ins.offline ?? (ins.err || "Could not reach the folder.")
        const tries = row.tries + 1
        qBump.run(tries, Date.now() + backoffMs(tries), reason, url, row.id)
        state.lastOffline = reason
        if (state.cache && state.cache.url === url) state.cache = { ...state.cache, offline: reason }
        notifyHome()
        return { pushed: false, offline: reason }
      }
      const already = /^@already ([0-9a-f]{40,64})$/m.exec(ins.out)?.[1]
      if (already) {
        qDelete.run(url, row.id)
        notifyRowSavedMessages(row.id, ops, { pushed: true })
        await syncNow(url)
        return { pushed: true, commit: already }
      }

      const theirsMap = new Map<string, string | null>()
      const baseMap = new Map<string, string | null>()
      const symlinks = new Set<string>()
      for (const line of ins.out.split("\n")) {
        if (line.startsWith("@symlink\t")) symlinks.add(line.slice("@symlink\t".length))
        else if (line.startsWith("@theirs\t")) {
          const [, p = "", b64 = ""] = line.split("\t")
          theirsMap.set(p, Buffer.from(b64, "base64").toString("utf8"))
        } else if (line.startsWith("@theirs_none\t")) {
          theirsMap.set(line.slice("@theirs_none\t".length), null)
        } else if (line.startsWith("@base\t")) {
          const [, p = "", b64 = ""] = line.split("\t")
          baseMap.set(p, Buffer.from(b64, "base64").toString("utf8"))
        } else if (line.startsWith("@base_none\t")) {
          baseMap.set(line.slice("@base_none\t".length), null)
        }
      }

      // In interactive strict mode (UI editor), report a conflict instead of silently merging when someone else changed the file.
      if (strict) {
        for (const op of ops) {
          const hasCommitBase = op.base !== undefined
          if (!hasCommitBase && op.baseText === undefined) continue
          const cur = theirsMap.get(op.path) ?? null
          const commitBaseText = hasCommitBase ? (op.base === "" ? null : (baseMap.get(op.path) ?? null)) : undefined
          const matchesPending = op.baseText !== undefined && cur === op.baseText
          const changed = hasCommitBase
            ? (op.base !== ins.head && cur !== commitBaseText && !matchesPending)
            : !matchesPending
          if (changed) {
            qDelete.run(url, row.id)
            await syncNow(url)
            return {
              pushed: false,
              conflict: {
                error: "Somebody else changed this file while you were editing it.",
                latest: { path: op.path, text: cur ?? "", version: ins.head || undefined },
              },
            }
          }
        }
      }

      // 2. Apply operations and 3-way merge where needed.
      const working = new Map<string, string | null>(theirsMap)
      const touched = new Set<string>()
      try {
        for (const op of ops) {
          if (symlinks.has(op.path)) throw new PermanentError(`Refused: ${op.path} is a symlink.`)
          const cur = working.get(op.path) ?? null
          const hasCommitBase = op.base !== undefined
          const hasAnyBase = hasCommitBase || op.baseText !== undefined
          const commitBaseText = hasCommitBase ? (op.base === "" ? null : (baseMap.get(op.path) ?? null)) : undefined
          const mergeBase = hasCommitBase ? commitBaseText : op.baseText
          const matchesPending = op.baseText !== undefined && cur === op.baseText
          const unchanged = (hasCommitBase && ((op.base !== "" && op.base === ins.head) || cur === commitBaseText)) || matchesPending
          touched.add(op.path)

          if (op.op === "append") {
            const start = cur ?? mergeBase ?? ""
            const sep = start.length > 0 && !start.endsWith("\n") && !op.text.startsWith("\n") ? "\n" : ""
            working.set(op.path, start + sep + op.text)
          } else if (op.op === "replace") {
            if (cur !== null && cur.includes(op.old)) {
              const idx = cur.indexOf(op.old)
              working.set(op.path, cur.slice(0, idx) + op.text + cur.slice(idx + op.old.length))
            } else if (cur === null && mergeBase && mergeBase.includes(op.old)) {
              // Change against a removal keeps the changed text.
              const idx = mergeBase.indexOf(op.old)
              working.set(op.path, mergeBase.slice(0, idx) + op.text + mergeBase.slice(idx + op.old.length))
            } else {
              throw new PermanentError(`Could not find the passage to replace in ${op.path}.`)
            }
          } else if (op.op === "remove") {
            // A change against a removal keeps the changed text.
            if (hasAnyBase && cur !== null && !unchanged) {
              working.set(op.path, cur)
            } else {
              working.set(op.path, null)
            }
          } else if (op.op === "write") {
            if (cur === null) {
              // Brand new file or change against a removal: keep our text.
              working.set(op.path, op.text)
            } else if (!hasAnyBase || unchanged) {
              working.set(op.path, op.text)
            } else if (SKILL_MD_PATH.test(op.path)) {
              const oursParsed = parseSkill(op.path, op.text)
              if (!oursParsed.ok) throw new PermanentError(oursParsed.error)
              const theirsParsed = parseSkill(op.path, cur)
              const baseParsed = mergeBase ? parseSkill(op.path, mergeBase) : undefined
              if (theirsParsed.ok) {
                const mergedFront = mergeSkillFrontMatter(op.path, oursParsed, baseParsed, theirsParsed)
                const mergedBody = await unionMerge(url, oursParsed.body, baseParsed?.ok ? baseParsed.body : "", theirsParsed.body)
                working.set(op.path, mergedFront + mergedBody)
              } else {
                working.set(op.path, op.text)
              }
            } else {
              const merged = await unionMerge(url, op.text, mergeBase ?? "", cur)
              working.set(op.path, merged)
            }
          }
        }

        // Validate all resulting files before committing.
        for (const path of touched) {
          const val = working.get(path)
          if (val === null || val === undefined) continue
          if (Buffer.byteLength(val, "utf8") > MAX_FILE_BYTES) throw new PermanentError(`${path} exceeds the 100 KB limit after merging.`)
          if (looksSecret(val)) throw new PermanentError(SECRET_REFUSAL)
          if (SKILL_MD_PATH.test(path)) {
            const parsed = parseSkill(path, val)
            if (!parsed.ok) throw new PermanentError(parsed.error)
          }
        }
      } catch (e) {
        if (e instanceof PermanentError) {
          if (e.message === SECRET_REFUSAL) qDelete.run(url, row.id)
          else qMarkDead.run(e.message, url, row.id)
          notifyRowSavedMessages(row.id, ops, { error: e.message })
          notifyHome()
          return { pushed: false, permanent: e.message }
        }
        const reason = e instanceof Error ? e.message : String(e)
        const tries = row.tries + 1
        qBump.run(tries, Date.now() + backoffMs(tries), reason, url, row.id)
        notifyHome()
        return { pushed: false, offline: reason }
      }

      // 3. Commit and push atomically without force.
      const manifest: string[] = []
      for (const path of touched) {
        const val = working.get(path)
        if (val === null || val === undefined) manifest.push(`D|${path}|`)
        else manifest.push(`W|${path}|${Buffer.from(val, "utf8").toString("base64")}`)
      }
      const expectHead = ins.empty ? "EMPTY" : ins.head
      const res = await homeGit(
        url,
        COMMIT_PUSH_SCRIPT,
        {
          SAVE_ID: row.id,
          EXPECT_HEAD: expectHead,
          WHY: sanitizeWhy(row.why),
          GIT_AUTHOR_NAME: sanitizeWho(row.who),
          GIT_AUTHOR_EMAIL: "ichor@localhost",
          GIT_COMMITTER_NAME: "Ichor",
          GIT_COMMITTER_EMAIL: "ichor@localhost",
        },
        { fetch: true, input: manifest.join("\n") + "\n", ms: 120_000 },
      )

      if (!res.ready || res.offline) {
        const reason = res.offline ?? (res.err || "Could not reach the folder.")
        const tries = row.tries + 1
        qBump.run(tries, Date.now() + backoffMs(tries), reason, url, row.id)
        state.lastOffline = reason
        if (state.cache && state.cache.url === url) state.cache = { ...state.cache, offline: reason }
        notifyHome()
        return { pushed: false, offline: reason }
      }
      const sym = /^@symlink (.+)$/m.exec(res.out)?.[1]
      if (sym) {
        const err = `Refused: ${sym} is a symlink.`
        qMarkDead.run(err, url, row.id)
        notifyRowSavedMessages(row.id, ops, { error: err })
        notifyHome()
        return { pushed: false, permanent: err }
      }
      const pushed = /^@(?:pushed|already|noop) ([0-9a-f]{40,64})?$/m.exec(res.out)
      if (pushed) {
        qDelete.run(url, row.id)
        notifyRowSavedMessages(row.id, ops, { pushed: true })
        await syncNow(url)
        return { pushed: true, commit: pushed[1] || state.cache?.head || "" }
      }
      if (/^@retry$/m.test(res.out)) continue
      const perr = /^@pusherr (.*)$/m.exec(res.out)?.[1]?.trim() || res.err || "Push failed."
      const tries = row.tries + 1
      qBump.run(tries, Date.now() + backoffMs(tries), perr, url, row.id)
      state.lastOffline = perr
      if (state.cache && state.cache.url === url) state.cache = { ...state.cache, offline: perr }
      return { pushed: false, offline: perr }
    }

    const reason = "Could not push after several tries because the remote kept changing."
    const tries = row.tries + 1
    qBump.run(tries, Date.now() + backoffMs(tries), reason, url, row.id)
    return { pushed: false, offline: reason }
  } finally {
    state.flushingUrl = undefined
    state.flushingId = undefined
  }
}

export async function drainReady(url: string, force = false) {
  for (;;) {
    const row = force ? qLiveForUrl.all(url)[0] : qReadyForUrl.get(url, Date.now())
    if (!row) return
    const res = await flushOne(url, row)
    // On permanent failure, continue immediately so one bad save never blocks later saves.
    if (res.permanent) continue
    // On offline/transient failure, stop draining and wait for backoff.
    if (!res.pushed) return
  }
}
