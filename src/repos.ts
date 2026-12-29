import type { Project, ProjectRepo, Quest, Task } from "./types.ts"

export const MAX_EXTRA_REPOS = 12
export const REPO_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

export type WorkspaceRepo = ProjectRepo & { primary: boolean }
export type RepoTarget = {
  id: string
  projectId: string
  url: string
  branch: string
  live?: string
  repo: WorkspaceRepo
}

type ProjectRepoView = Pick<Project, "url" | "branch" | "live" | "name" | "repos">

export function repoNameFromUrl(url: string): string {
  const clean = (url ?? "").trim().replace(/\/+$/, "").replace(/\.git$/i, "")
  const seg = clean.split(/[/:]/).at(-1)?.trim() ?? ""
  return seg.slice(0, 80)
}

export function repoSlug(raw: string): string {
  const s = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "")
    .slice(0, 64)
  return s || "repo"
}

export function normalizeRepoUrl(url: string): string {
  const s = (url ?? "").trim().replace(/\/+$/, "").replace(/\.git$/i, "")
  const scp = /^git@([^:]+):(.+)$/i.exec(s)
  if (scp) return `${scp[1]!.toLowerCase()}/${scp[2]!.replace(/^\/+/, "").toLowerCase()}`
  try {
    const u = new URL(s)
    return `${u.host.toLowerCase()}${u.pathname.toLowerCase()}`
  } catch {
    return s.toLowerCase()
  }
}

export function repoPair(url: string): string | undefined {
  const m = /(?:^https?:\/\/[^/]+\/|^ssh:\/\/[^/]+\/|^git@[^:]+:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec((url ?? "").trim())
  return m?.[1]?.toLowerCase()
}

export function primaryRepo(p: Pick<Project, "url" | "branch" | "live" | "name">): WorkspaceRepo {
  const name = repoNameFromUrl(p.url) || p.name || "main"
  return {
    id: repoSlug(name),
    name,
    url: p.url,
    branch: p.branch,
    ...(p.live ? { live: p.live } : {}),
    primary: true,
  }
}

export function projectRepos(p: ProjectRepoView): WorkspaceRepo[] {
  const main = primaryRepo(p)
  const extra = (p.repos ?? []).map((r): WorkspaceRepo => ({ ...r, primary: false }))
  return [main, ...extra]
}

export const extraRepos = (p: Pick<Project, "repos"> | undefined): ProjectRepo[] => p?.repos ?? []

export const isMultiRepo = (p: Pick<Project, "repos"> | undefined): boolean => (p?.repos?.length ?? 0) > 0

export function findRepo(p: ProjectRepoView, ref?: string): WorkspaceRepo | undefined {
  const all = projectRepos(p)
  const raw = ref?.trim()
  if (!raw) return all[0]
  const lower = raw.toLowerCase()
  const norm = normalizeRepoUrl(raw)
  return (
    all.find(r => r.id.toLowerCase() === lower) ??
    all.find(r => r.name.toLowerCase() === lower) ??
    all.find(r => repoPair(r.url) === lower) ??
    all.find(r => normalizeRepoUrl(r.url) === norm)
  )
}

export function requireRepo(p: ProjectRepoView, ref?: string): WorkspaceRepo {
  return findRepo(p, ref) ?? primaryRepo(p)
}

export function repoGitId(projectId: string, repo: Pick<WorkspaceRepo, "id" | "primary">): string {
  return repo.primary ? projectId : `${projectId}--${repo.id}`
}

export function repoTarget(
  p: Pick<Project, "id" | "url" | "branch" | "live" | "name" | "repos">,
  ref?: string | WorkspaceRepo,
): RepoTarget {
  const repo = typeof ref === "object" && ref ? ref : requireRepo(p, ref)
  return {
    id: repoGitId(p.id, repo),
    projectId: p.id,
    url: repo.url,
    branch: repo.branch,
    live: repo.live,
    repo,
  }
}

export function taskRepo(p: ProjectRepoView, t?: Pick<Task, "repo">): WorkspaceRepo {
  return requireRepo(p, t?.repo)
}

export function questTouchedRepos(
  p: ProjectRepoView,
  tasks: readonly Pick<Task, "repo">[],
  q?: Pick<Quest, "repos">,
): WorkspaceRepo[] {
  const all = projectRepos(p)
  const ids = new Set<string>()
  for (const t of tasks) {
    if (t.repo) {
      const r = findRepo(p, t.repo)
      if (r) ids.add(r.id)
    } else if (tasks.length > 0) {
      ids.add(all[0]!.id)
    }
  }
  if (q?.repos) {
    for (const key of Object.keys(q.repos)) {
      const r = findRepo(p, key)
      if (r) ids.add(r.id)
    }
  }
  if (!ids.size) return [all[0]!]
  return all.filter(r => ids.has(r.id))
}

export function isMultiRepoQuest(
  p: ProjectRepoView,
  tasks: readonly Pick<Task, "repo">[],
  q?: Pick<Quest, "repos">,
): boolean {
  const touched = questTouchedRepos(p, tasks, q)
  return touched.length > 1 || touched.some(r => !r.primary)
}

export function scopedFile(repo: Pick<WorkspaceRepo, "id" | "primary">, file: string, multi: boolean): string {
  return multi ? `${repo.id}:${file}` : file
}

export function projectReposDigest(p: Pick<Project, "url" | "branch" | "live" | "repos">): string {
  return JSON.stringify([
    p.url,
    p.branch,
    p.live ?? "",
    ...(p.repos ?? []).map(r => [r.id, r.name, r.url, r.branch, r.live ?? ""]),
  ])
}

export function formatWorkspaceRepos(p: Pick<Project, "id" | "name" | "url" | "branch" | "live" | "repos">): string {
  return projectRepos(p)
    .map(r => `- ${r.id}${r.primary ? " (primary)" : ""}: ${r.url} (branch: ${r.branch}, local checkout: ~/ichor/projects/${repoGitId(p.id, r)}${r.live ? `, live: ${r.live}` : ""})`)
    .join("\n")
}
