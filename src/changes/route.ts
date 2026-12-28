/** Main HTTP route handler for `/changes/<questId>/...`. */

import { tooMany, type Me } from "../auth.ts"
import { gitRead } from "../git.ts"
import { compressResponse } from "../http-compress.ts"
import { hide } from "../secret.ts"
import { get } from "../store.ts"
import type { Project, Server } from "../types.ts"
import { cache, isValidRev, signMark, verifyMark } from "./cache.ts"
import { isRunningBuilder, openServerFor, resolveCatalog, tasksOf } from "./catalog.ts"
import { handleFileImage, handleFilePatch, handleFileText, jsonRes, notFound, wrong } from "./files.ts"
import { isSecretPath } from "./scrub.ts"
import { loadGitSummary } from "./summary-git.ts"
import { loadOpenSummary } from "./summary-open.ts"
import {
  EMPTY_TREE,
  IMMUTABLE_PRIVATE,
  NO_STORE,
  QUEST_ID_RE,
  RATE_LIMIT,
  VIEW_COMMIT_RE,
  VIEW_OPEN_RE,
  VIEW_REPO_RE,
  VIEW_TASK_RE,
  type ChangeViewOption,
  type ChangesSummary,
  type ChangesViews,
  type FullSummary,
  type GitMark,
  type MarkData,
  type QuestDoc,
  type TaskDoc,
} from "./types.ts"

// --- Load summary for a verified mark (for /file, /text, /image) ---

async function summaryForMark(
  p: Project,
  q: QuestDoc,
  tasks: TaskDoc[],
  view: string,
  mark: string,
  data: MarkData,
): Promise<FullSummary | undefined> {
  const cached = cache.get<FullSummary>(`sum:${q.id}:${view}:${mark}`)
  if (cached) return cached
  if (data.k === "e") return undefined
  if (data.k === "g") {
    const res = await loadGitSummary(p, q.id, view, view, mark, data)
    return "err" in res ? undefined : res
  }
  const om = VIEW_OPEN_RE.exec(view)
  if (!om) return undefined
  const t = tasks.find(x => x.n === Number(om[1]))
  if (!t || !isRunningBuilder(q, t) || t.run?.server !== data.s || t.run?.branch !== data.br) return undefined
  const server = openServerFor(t)
  if (!server) return undefined
  const res = await loadOpenSummary(p, q.id, view, view, t, server, mark)
  return "err" in res ? undefined : res
}

// --- Main route handler ---

/**
 * Handles `/changes/<questId>/...` requests:
 * - GET only, owner only (guests and wrong ids get the exact same 404, no session gets 401), no-store, per-user rate limit.
 * - Routes:
 *   - `/changes/<questId>/views`
 *   - `/changes/<questId>/<view>`
 *   - `/changes/<questId>/<view>/file?mark=&path=&part=`
 *   - `/changes/<questId>/<view>/text?mark=&path=`
 *   - `/changes/<questId>/<view>/image?mark=&path=&side=old|new`
 */
export async function changesRoute(r: Request, url: URL, me: Me | undefined): Promise<Response> {
  if (!me) return wrong(401, "Sign in first.")
  if (!me.owner) return notFound()
  if (r.method !== "GET") return wrong(405, "Only GET is allowed here.", { allow: "GET" })
  if (tooMany(`changes ${me.id}`, RATE_LIMIT)) return wrong(429, "Too many requests. Wait a moment.", { "retry-after": "60" })

  const parts = url.pathname.split("/")
  if (parts[1] !== "changes" || parts.length < 4 || parts.length > 5) return notFound()
  const questId = parts[2] ?? ""
  const second = parts[3] ?? ""
  const third = parts[4]
  if (!QUEST_ID_RE.test(questId) || !second) return notFound()

  const q = get("quest", questId) as QuestDoc | undefined
  const p = q ? get("project", q.project) : undefined
  if (!q || !p) return notFound()

  if (second === "takeback-preview" && third === undefined) {
    if (me.trying) return notFound()
    const { previewBack } = await import("../engine/takeback-preview.ts")
    const preview = await previewBack(q, me.id)
    return preview ? jsonRes(preview) : notFound()
  }

  const tasks = tasksOf(q)

  // --- 1. GET /changes/<questId>/views ---
  if (second === "views" && third === undefined) {
    const cat = await resolveCatalog(p, q, tasks)
    const repoEntries = cat.repos ? [...cat.repos.values()] : []
    const views: ChangeViewOption[] = repoEntries.length > 1
      ? [
        { id: "quest", title: `Whole quest (${repoEntries[0]!.repo.name})`, ...(cat.quest.note ? { note: cat.quest.note } : {}) },
        ...repoEntries.slice(1).map(({ repo, sides }) => ({
          id: `repo-${repo.id}`,
          title: `Repository: ${repo.name}`,
          ...(sides.note ? { note: sides.note } : {}),
        })),
      ]
      : [
        { id: "quest", title: repoEntries.length === 1 && !repoEntries[0]!.repo.primary ? `Whole quest (${repoEntries[0]!.repo.name})` : "Whole quest", ...(cat.quest.note ? { note: cat.quest.note } : {}) },
      ]
    for (const t of tasks) {
      const taskTitle = hide(t.title).replace(/[\x00-\x1f\x7f]/g, " ").trim()
      const repoLabel = t.repo ? ` [${t.repo}]` : ""
      if (isRunningBuilder(q, t)) {
        views.push({ id: `open-${t.n}`, title: `Task ${t.n}${repoLabel}: ${taskTitle} (not committed yet)` })
      }
      const resolved = cat.tasks.get(t.n)
      if (t.commit || t.run?.branch || resolved?.head) {
        views.push({ id: `task-${t.n}`, title: `Task ${t.n}${repoLabel}: ${taskTitle}` })
      }
    }
    const body: ChangesViews = { views, commits: cat.commits }
    return compressResponse(r, jsonRes(body))
  }

  // Validate `<view>` format before going further.
  const view = second
  const taskMatch = VIEW_TASK_RE.exec(view)
  const openMatch = VIEW_OPEN_RE.exec(view)
  const commitMatch = VIEW_COMMIT_RE.exec(view)
  const repoMatch = VIEW_REPO_RE.exec(view)
  if (view !== "quest" && !taskMatch && !openMatch && !commitMatch && !repoMatch) return notFound()

  // --- 2. GET /changes/<questId>/<view> ---
  if (third === undefined) {
    if (openMatch) {
      const n = Number(openMatch[1])
      const t = tasks.find(x => x.n === n)
      if (!t || !isRunningBuilder(q, t)) return notFound()
      const server = openServerFor(t)
      if (!server) return wrong(503, "The server where this builder works is not reachable.")
      const title = `Task ${t.n}: ${hide(t.title)} (not committed yet)`
      const res = await loadOpenSummary(p, q.id, view, title, t, server)
      if ("err" in res) return wrong(503, res.err)
      const have = url.searchParams.get("have")
      if (have && have === res.summary.mark) {
        return compressResponse(r, jsonRes({ same: true, mark: res.summary.mark }))
      }
      return compressResponse(r, jsonRes(res.summary))
    }

    const cat = await resolveCatalog(p, q, tasks)

    if (view === "quest") {
      const title = `Quest ${q.n}: ${hide(q.title)}`
      if (!cat.quest.base || !cat.quest.head) {
        const mark = signMark(q.id, view, { k: "e" })
        const empty: ChangesSummary = {
          view,
          title,
          mark,
          note: cat.quest.note ?? "No changes yet.",
          files: [],
          total: 0,
          added: 0,
          removed: 0,
        }
        return compressResponse(r, jsonRes(empty))
      }
      const spec: GitMark = { k: "g", b: cat.quest.base, ...(cat.quest.mergeOther ? { m: cat.quest.mergeOther } : {}), h: cat.quest.head, ...(cat.questRepo ? { r: cat.questRepo } : {}) }
      const mark = signMark(q.id, view, spec)
      const res = await loadGitSummary(p, q.id, view, title, mark, spec, cat.quest.note)
      if ("err" in res) return wrong(503, res.err)
      const headers = q.state === "delivered" && !!q.commit && cat.quest.head === q.commit ? IMMUTABLE_PRIVATE : NO_STORE
      return compressResponse(r, jsonRes(res.summary, 200, headers))
    }

    if (repoMatch) {
      const repoId = repoMatch[1]!
      const found = cat.repos?.get(repoId)
      if (!found) return notFound()
      const title = `Quest ${q.n} · ${found.repo.name}`
      if (!found.sides.base || !found.sides.head) {
        const mark = signMark(q.id, view, { k: "e" })
        const empty: ChangesSummary = {
          view,
          title,
          mark,
          note: found.sides.note ?? "No changes yet.",
          files: [],
          total: 0,
          added: 0,
          removed: 0,
        }
        return compressResponse(r, jsonRes(empty))
      }
      const spec: GitMark = { k: "g", b: found.sides.base, ...(found.sides.mergeOther ? { m: found.sides.mergeOther } : {}), h: found.sides.head, ...(found.repo.primary ? {} : { r: found.repo.id }) }
      const mark = signMark(q.id, view, spec)
      const res = await loadGitSummary(p, q.id, view, title, mark, spec, found.sides.note)
      if ("err" in res) return wrong(503, res.err)
      const headers = q.state === "delivered" ? IMMUTABLE_PRIVATE : NO_STORE
      return compressResponse(r, jsonRes(res.summary, 200, headers))
    }

    if (taskMatch) {
      const n = Number(taskMatch[1])
      const t = tasks.find(x => x.n === n)
      if (!t) return notFound()
      const title = `Task ${t.n}: ${hide(t.title)}`
      const sides = cat.tasks.get(n)
      if (!sides?.base || !sides?.head) {
        const mark = signMark(q.id, view, { k: "e" })
        const empty: ChangesSummary = {
          view,
          title,
          mark,
          note: "No pushed commits for this task yet.",
          files: [],
          total: 0,
          added: 0,
          removed: 0,
        }
        return compressResponse(r, jsonRes(empty))
      }
      const taskRepoId = cat.taskRepos?.get(n) ?? t.repo
      const spec: GitMark = { k: "g", b: sides.base, ...(sides.mergeOther ? { m: sides.mergeOther } : {}), h: sides.head, ...(taskRepoId ? { r: taskRepoId } : {}) }
      const mark = signMark(q.id, view, spec)
      const res = await loadGitSummary(p, q.id, view, title, mark, spec)
      if ("err" in res) return wrong(503, res.err)
      const taskImmutable = !!t.commit && sides.head === t.commit && (q.state === "delivered" || t.state === "done")
      return compressResponse(r, jsonRes(res.summary, 200, taskImmutable ? IMMUTABLE_PRIVATE : NO_STORE))
    }

    if (commitMatch) {
      const asked = commitMatch[1]!
      const matched = cat.commits.filter(c => c.sha === asked || c.sha.startsWith(asked))
      if (matched.length !== 1) return notFound()
      const commit = matched[0]!
      // Compare with first parent (or empty tree for root commit).
      const parentRes = await gitRead(
        p,
        `git rev-parse -q --verify "\${SHA}^1" 2>/dev/null || echo "$EMPTY_TREE"`,
        { SHA: commit.sha, EMPTY_TREE },
        { need: [commit.sha], ...(commit.repo ? { repo: commit.repo } : {}) },
      )
      if (!parentRes.ok || !parentRes.ready) return wrong(503, parentRes.err || "Could not read commit parent.")
      const parent = parentRes.out.trim()
      if (!isValidRev(parent)) return wrong(503, "Could not resolve commit parent.")
      const spec: GitMark = { k: "g", b: parent, h: commit.sha, ...(commit.repo ? { r: commit.repo } : {}) }
      const mark = signMark(q.id, view, spec)
      const title = commit.title || commit.sha.slice(0, 9)
      const res = await loadGitSummary(p, q.id, view, title, mark, spec)
      if ("err" in res) return wrong(503, res.err)
      return compressResponse(r, jsonRes(res.summary, 200, IMMUTABLE_PRIVATE))
    }

    return notFound()
  }

  // --- 3. Sub-routes requiring `mark` and `path`: /file, /text, /image ---
  if (third !== "file" && third !== "text" && third !== "image") return notFound()

  const mark = url.searchParams.get("mark") ?? ""
  const askedPath = url.searchParams.get("path") ?? ""
  if (!mark || !askedPath) return notFound()

  const markData = verifyMark(q.id, view, mark)
  if (!markData || markData.k === "e") return notFound()

  // For open-<n>, ensure the builder is still running on the same server & branch.
  let openServer: Server | undefined
  if (markData.k === "o") {
    if (!openMatch) return notFound()
    const t = tasks.find(x => x.n === Number(openMatch[1]))
    if (!t || !isRunningBuilder(q, t) || t.run?.server !== markData.s || t.run?.branch !== markData.br) return notFound()
    openServer = openServerFor(t)
    if (!openServer) return wrong(503, "The server where this builder works is not reachable.")
  }

  const fullSummary = await summaryForMark(p, q, tasks, view, mark, markData)
  if (!fullSummary) return notFound()
  const entry = fullSummary.byShown.get(askedPath)
  if (!entry) return notFound()

  // Hidden files are NEVER sent as patch, text, or image.
  if (entry.file.kind === "hidden" || isSecretPath(entry.rawPath) || (entry.rawOld && isSecretPath(entry.rawOld))) {
    return notFound()
  }

  const ctx = { url, p, questId: q.id, view, mark, markData, openServer, entry }
  // --- 3a. GET /changes/<questId>/<view>/file?mark=&path=&part= ---
  if (third === "file") return compressResponse(r, await handleFilePatch(ctx))
  // --- 3b. GET /changes/<questId>/<view>/text?mark=&path= ---
  if (third === "text") return compressResponse(r, await handleFileText(ctx))
  // --- 3c. GET /changes/<questId>/<view>/image?mark=&path=&side=old|new ---
  if (third === "image") return handleFileImage(ctx)

  return notFound()
}
