/** Multi-repository helpers for workspaces and quests. Pure, safe for both server and browser. */
import type { Project, ProjectRepo, Quest, Task } from "./types.ts"

export const MAX_EXTRA_REPOS = 12
export const REPO_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/

export type WorkspaceRepo = ProjectRepo & { primary: boolean }
export type RepoTarget = {
  /** Directory/lock/queue key: `project.id` for primary, `${project.id}--${repo.id}` for additional repos. */
  id: string
  /** Real workspace `Project.id` for store lookups and server authorization. */
  projectId: string
  url: string
  branch: string
  live?: string
  repo: WorkspaceRepo
}

type ProjectRepoView = Pick<Project, "url" | "branch" | "live" | "name" | "repos">

/** Extracts the trailing repository segment from a Git URL (without `.git`). */
export function repoNameFromUrl(url: string): string {
  const clean = (url ?? "").trim().replace(/\/+$/, "").replace(/\.git$/i, "")
  const seg = clean.split(/[/:]/).at(-1)?.trim() ?? ""
  return seg.slice(0, 80)
}

/** Deterministic slug suitable for repo IDs and filesystem directory suffixes. */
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

/** Normalized lowercase repository identity for duplicate checks across HTTPS/SSH forms. */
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

/** `owner/name` slug when the URL looks like a GitHub/host repo path. */
export function repoPair(url: string): string | undefined {
  const m = /(?:^https?:\/\/[^/]+\/|^ssh:\/\/[^/]+\/|^git@[^:]+:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec((url ?? "").trim())
  return m?.[1]?.toLowerCase()
}

/** Primary repository of a workspace, derived from `Project.url` and `Project.branch`. */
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

/** All repositories configured for a workspace, primary first. */
export function projectRepos(p: ProjectRepoView): WorkspaceRepo[] {
  const main = primaryRepo(p)
  const extra = (p.repos ?? []).map((r): WorkspaceRepo => ({ ...r, primary: false }))
  return [main, ...extra]
}

export const extraRepos = (p: Pick<Project, "repos"> | undefined): ProjectRepo[] => p?.repos ?? []

export const isMultiRepo = (p: Pick<Project, "repos"> | undefined): boolean => (p?.repos?.length ?? 0) > 0

/** Resolves a repository reference (id, name, owner/repo, or URL) within a workspace. Empty ref returns primary. */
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

/** Resolves a repository reference, falling back to the primary repository. */
export function requireRepo(p: ProjectRepoView, ref?: string): WorkspaceRepo {
  return findRepo(p, ref) ?? primaryRepo(p)
}

/** Stable directory/lock/queue key on servers: `projectId` for primary, `${projectId}--${repo.id}` for extra repos. */
export function repoGitId(projectId: string, repo: Pick<WorkspaceRepo, "id" | "primary">): string {
  return repo.primary ? projectId : `${projectId}--${repo.id}`
}

/** Builds a server-side target for Git, T3, and Proving operations while preserving real `projectId`. */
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

/** Repository that a task operates on (defaults to workspace primary). */
export function taskRepo(p: ProjectRepoView, t?: Pick<Task, "repo">): WorkspaceRepo {
  return requireRepo(p, t?.repo)
}

/** All distinct repositories touched by a quest's tasks and/or per-repo quest state, in workspace repo order. */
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

/** Whether a quest involves any non-primary repo or more than one repo. */
export function isMultiRepoQuest(
  p: ProjectRepoView,
  tasks: readonly Pick<Task, "repo">[],
  q?: Pick<Quest, "repos">,
): boolean {
  const touched = questTouchedRepos(p, tasks, q)
  return touched.length > 1 || touched.some(r => !r.primary)
}

/** Scopes a relative file path with its repository id on multi-repo workspaces so identical filenames never collide. */
export function scopedFile(repo: Pick<WorkspaceRepo, "id" | "primary">, file: string, multi: boolean): string {
  return multi ? `${repo.id}:${file}` : file
}

/** Stable string digest of all repository definitions on a project for readiness and staleness checks. */
export function projectReposDigest(p: Pick<Project, "url" | "branch" | "live" | "repos">): string {
  return JSON.stringify([
    p.url,
    p.branch,
    p.live ?? "",
    ...(p.repos ?? []).map(r => [r.id, r.name, r.url, r.branch, r.live ?? ""]),
  ])
}

/** Formats all repositories of a workspace (including server checkout paths) for God and agent prompts. */
export function formatWorkspaceRepos(p: Pick<Project, "id" | "name" | "url" | "branch" | "live" | "repos">): string {
  return projectRepos(p)
    .map(r => `- ${r.id}${r.primary ? " (primary)" : ""}: ${r.url} (branch: ${r.branch}, local checkout: ~/ichor/projects/${repoGitId(p.id, r)}${r.live ? `, live: ${r.live}` : ""})`)
    .join("\n")
}
