import type { Project } from "./types.ts"

/** Normalizes a Git repository address regardless of case, `.git`, trailing slash, or ssh vs https form. */
export function repoKey(url: string): string {
  const s = url.trim().replace(/\/+$/, "").replace(/\.git$/i, "")
  if (!s) return ""
  const scp = /^(?:[^@\s]+@)?([A-Za-z0-9.-]+):(.+)$/.exec(s)
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    return `${scp[1]!.toLowerCase()}/${scp[2]!.replace(/^\/+/, "").toLowerCase()}`
  }
  try {
    const u = new URL(s)
    const path = u.pathname.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "")
    return `${u.hostname.toLowerCase()}/${path.toLowerCase()}`
  } catch {
    return s.toLowerCase()
  }
}

export const ichorRepo = () => process.env.ICHOR_REPO ?? "https://github.com/MarioGK/Ichor"

export function needsIchorTypecheck(p: Project): boolean {
  return !!repoKey(p.url) && repoKey(p.url) === repoKey(ichorRepo())
}
