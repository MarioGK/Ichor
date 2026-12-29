import { isMultiRepo, projectRepos, questTouchedRepos, repoPair, taskRepo, type WorkspaceRepo } from "../../repos.ts"
import type { Project, Quest, Task } from "../../types.ts"

export function shortRepoUrl(url: string): string {
  const raw = (url ?? "").trim()
  const gh = /(?:^https?:\/\/(?:www\.)?github\.com\/|^ssh:\/\/(?:[^@/]+@)?github\.com\/|^git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(raw)
  if (gh) return gh[1]!
  return raw
    .replace(/^(?:https?:\/\/|ssh:\/\/|git@)/i, "")
    .replace(/^[^@/]+@/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
}

export function repoBrowseUrl(url: string): string | undefined {
  const raw = (url ?? "").trim()
  if (!raw) return undefined
  const scp = /^git@([\w.-]+):([\w./-]+?)(?:\.git)?\/?$/i.exec(raw)
  if (scp) {
    const host = scp[1]!.toLowerCase()
    const path = scp[2]!.replace(/^\/+/, "")
    if (!path || /\s/.test(path)) return undefined
    return `https://${host}/${path}`
  }
  try {
    const u = new URL(raw)
    if (u.protocol !== "https:" && u.protocol !== "http:") return undefined
    if (u.username || u.password) return undefined
    const cleanPath = u.pathname.replace(/\/+$/, "").replace(/\.git$/i, "")
    if (!cleanPath || cleanPath === "/") return undefined
    return `https://${u.host}${cleanPath}`
  } catch {
    return undefined
  }
}

export function repoCommitUrl(url: string, sha: string): string | undefined {
  const cleanSha = (sha ?? "").trim()
  if (!/^[0-9a-f]{7,64}$/i.test(cleanSha)) return undefined
  const base = repoBrowseUrl(url)
  if (!base) return undefined
  if (/^https:\/\/(?:www\.)?gitlab\./i.test(base)) return `${base}/-/commit/${cleanSha}`
  return `${base}/commit/${cleanSha}`
}

export function safeLiveUrl(url?: string): string | undefined {
  const raw = (url ?? "").trim()
  if (!raw) return undefined
  try {
    const u = new URL(raw)
    if (u.protocol !== "https:" && u.protocol !== "http:") return undefined
    if (u.username || u.password) return undefined
    return u.href
  } catch {
    return undefined
  }
}

export type QuestRepoEntry = {
  repo: WorkspaceRepo
  primary: boolean
  taskCount: number
  doneCount: number
  branch?: string
  base?: string
  commit?: string
  changesView: string
}

export function questRepoEntries(
  project: Project | undefined,
  q: Quest,
  tasks: readonly Task[],
): QuestRepoEntry[] {
  if (!project) return []
  const touched = questTouchedRepos(project, tasks, q)
  const delivered = q.state === "delivered"
  return touched.map((repo, idx) => {
    const repoTasks = tasks.filter(t => taskRepo(project, t).id === repo.id)
    const state = q.repos?.[repo.id]
    const commit = state?.commit ?? (repo.primary ? q.commit : undefined)
    const base = state?.base ?? (repo.primary ? q.base : undefined)
    const branch = repo.branch
    const changesView = idx === 0 ? "quest" : `repo-${repo.id}`
    return {
      repo,
      primary: repo.primary,
      taskCount: repoTasks.length,
      doneCount: delivered ? repoTasks.length : repoTasks.filter(t => t.state === "done").length,
      branch,
      base,
      commit,
      changesView,
    }
  })
}

export function repoSummaryTip(p: Project | undefined): string {
  if (!p?.url) return ""
  return projectRepos(p).map(r => `${r.name} (${r.branch})`).join(", ")
}

export function multiRepoCountLabel(p: Project | undefined): string {
  if (!p || !isMultiRepo(p)) return ""
  const n = projectRepos(p).length
  return `${n} repos`
}

export function projectMatchesRepoQuery(p: Project | undefined, lowerQuery: string): boolean {
  if (!p?.url || !lowerQuery) return false
  return projectRepos(p).some(r =>
    r.name.toLowerCase().includes(lowerQuery)
    || r.id.toLowerCase().includes(lowerQuery)
    || shortRepoUrl(r.url).toLowerCase().includes(lowerQuery)
    || r.url.toLowerCase().includes(lowerQuery),
  )
}

export async function copyRepoText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {}
  try {
    const ta = document.createElement("textarea")
    ta.value = text
    ta.setAttribute("readonly", "")
    ta.style.position = "fixed"
    ta.style.opacity = "0"
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand("copy")
    ta.remove()
    return ok
  } catch {
    return false
  }
}
