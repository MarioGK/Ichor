/** Adding a workspace: list GitHub repositories, look at a repository, inspect its logo and facts, create it and greet. */
import { worker } from "./server-role.ts"
import { session, sha, tooMany } from "./auth.ts"
import {
  BLOB_SCRIPT,
  LIST_SCRIPT,
  MAX_FILE,
  MAX_TEXT_FILE,
  candidates,
  choice,
  loadCandidates,
  parseBlobsOutput,
  parseListOutput,
  repoName,
  type TreeEntry,
} from "./logo.ts"
import { installations, known, reposOf, tokenFor } from "./github.ts"
import { hide, looksSecret } from "./secret.ts"
import { run } from "./servers.ts"
import { shownProjects } from "./project-trash.ts"
import { all, get, newId, save, secret } from "./store.ts"
import { repoKey } from "./suggest.ts"
import type { Project, Server } from "./types.ts"

// --- Exported contract types (imported with `import type` by the page) ---

export type Repo = {
  name: string
  url: string
  private: boolean
  pushed: number
  about?: string
  there?: string
}

export type ReposReply = {
  key: boolean
  repos: Repo[]
  why?: string
  /** The list comes from the Ichor app: only repositories that it may use. */
  app?: true
}

export type FaultKind = "address" | "secret" | "hidden" | "key" | "empty" | "server" | "slow"
export type Fault = { kind: FaultKind; text: string }

export type Look = {
  ok: boolean
  url?: string
  name?: string
  branch?: string
  private?: boolean
  sizeKb?: number
  about?: string
  there?: { id: string; name: string; archived: boolean }
  fault?: Fault
  accessWarning?: string
  notes?: string[]
}

export type SeeReply = {
  logo?: string
  files?: number
}

export type NewReply = {
  id: string
  there?: true
  archived?: boolean
}

export type Facts = {
  files: number
  heading?: string
  about?: string
  languages: string[]
  hasTests: boolean
  hasReadme: boolean
  hasChecks: boolean
  hasWeb: boolean
  hasDeps: boolean
}

export type ParsedAddress =
  | { ok: true; url: string; host: string; github?: { owner: string; repo: string }; name: string }
  | { ok: false; kind: "address" | "secret"; text: string }

// --- Constants and bounded caches ---

const REPOS_CACHE_MS = 60_000
const LOOK_CACHE_MS = 10 * 60_000
const SEE_CACHE_MS = 10 * 60_000
const FACTS_CACHE_MS = 30 * 60_000

const LOOK_TOTAL_MS = 15_000
const API_CALL_MS = 6_000
const LS_REMOTE_MS = 12_000
const SEE_TOTAL_MS = 75_000

const MAX_LOGO_DATA_BYTES = 256 * 1024
const MAX_TEXT_FILES = 12
const MAX_TEXT_TOTAL = 1024 * 1024
const MAX_API_JSON_BYTES = 8 * 1024 * 1024
const MAX_REDIRECTS = 5

const BRANCH_RE = /^(?!-)(?!.*\.\.)[\w./-]{1,200}$/
const GIT_SHA_RE = /^[0-9a-f]{40,64}$/
const EXCLUDED_LOGO_DIRS = new Set([
  "node_modules", "vendor", "third_party", "dist", "build", "coverage",
  "test", "tests", "__tests__", "fixtures", "examples", "demo", "templates", ".git",
])
const EXCLUDED_FACT_DIRS = new Set(["node_modules", "vendor", "third_party", "dist", "build", ".git"])

const ghBase = () => (process.env.ICHOR_GITHUB_API ?? "https://api.github.com").replace(/\/+$/, "")
const rawBase = () => (process.env.ICHOR_GITHUB_RAW ?? "https://raw.githubusercontent.com").replace(/\/+$/, "")

type Timed<T> = { at: number; value: T }
function cacheGet<T>(map: Map<string, Timed<T>>, key: string, ttl: number): T | undefined {
  const hit = map.get(key)
  if (!hit) return
  if (Date.now() - hit.at > ttl) {
    map.delete(key)
    return
  }
  return hit.value
}
function cacheSet<T>(map: Map<string, Timed<T>>, key: string, value: T, max: number, ttl: number) {
  const now = Date.now()
  if (map.size >= max) {
    for (const [k, v] of map) if (now - v.at > ttl) map.delete(k)
    while (map.size >= max) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }
  map.set(key, { at: now, value })
}

type RawRepo = Omit<Repo, "there">
type CachedGhRepo = { status: 200; data: GhRepoData }

const reposCache = new Map<string, Timed<RawRepo[]>>()
const ghRepoCache = new Map<string, Timed<CachedGhRepo>>()
const seeCache = new Map<string, Timed<{ reply: SeeReply; facts: Facts }>>()
// Undefined means still looking, null means the files could not be read.
const factsCache = new Map<string, Timed<Facts | null>>()
const inspectionKey = (url: string, branch: string) => `${repoKey(url)}\0${branch}`
const aboutCache = new Map<string, Timed<string>>()

// --- Address parsing ---

const SECRET_FAULT: ParsedAddress = { ok: false, kind: "secret", text: "Take the key out of the address." }
const BAD_ADDRESS = (text = "That does not look like a repository address. Paste a link or type owner/name."): ParsedAddress => ({
  ok: false,
  kind: "address",
  text,
})

function validSlug(s: string, owner = false): boolean {
  if (!s || s === "." || s === ".." || s.includes("..")) return false
  return owner ? /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(s) : /^[A-Za-z0-9._-]{1,100}$/.test(s)
}

function repoLabel(raw: string): string {
  const name = raw.replace(/\/+$/, "").split(/[/:]/).at(-1)?.replace(/\.git$/i, "").slice(0, 80)
  return name || "Workspace"
}

/** Parses and validates a repository address. Never echoes credentials or tokens. */
export function parseAddress(raw: unknown): ParsedAddress {
  if (typeof raw !== "string") return BAD_ADDRESS("Paste a repository address or type owner/name.")
  const s = raw.trim()
  if (!s) return BAD_ADDRESS("Paste a repository address or type owner/name.")
  if (s.length > 500 || /[\x00-\x1f\x7f\s'"]/.test(s)) {
    if (looksSecret(s)) return SECRET_FAULT
    return BAD_ADDRESS()
  }
  if (s.startsWith("-")) return BAD_ADDRESS()

  // Catch scp-style user:pass@host:path or embedded credentials before anything else.
  const scpCred = /^[^/@:\s]+:[^/@\s]+@[^/\s]+:/.test(s)
  if (scpCred) return SECRET_FAULT

  // 1. Short form: owner/name (optional .git and trailing slash)
  if (!s.includes("://") && !s.includes("@") && !s.includes(":")) {
    const clean = s.replace(/\/+$/, "")
    const parts = clean.split("/")
    if (parts.length === 2 && !parts[0]!.includes(".")) {
      const owner = parts[0]!, repo = parts[1]!.replace(/\.git$/i, "")
      if (looksSecret(s)) return SECRET_FAULT
      if (!validSlug(owner, true) || !validSlug(repo)) return BAD_ADDRESS()
      return { ok: true, url: `https://github.com/${owner}/${repo}`, host: "github.com", github: { owner, repo }, name: repo.slice(0, 80) }
    }
    // Host without scheme, such as github.com/owner/name[/tree/main]
    if (/^(?:www\.)?github\.com\//i.test(s)) {
      return parseAddress(`https://${s}`)
    }
    if (looksSecret(s)) return SECRET_FAULT
    return BAD_ADDRESS()
  }

  // 2. SCP-style SSH: git@host:path
  if (!s.includes("://") && s.includes("@")) {
    const m = /^([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+):([^\s'"]+)$/.exec(s)
    if (!m) return looksSecret(s) ? SECRET_FAULT : BAD_ADDRESS()
    const [, user, hostRaw, pathRaw] = m
    if (!user || !hostRaw || !pathRaw) return BAD_ADDRESS()
    if (looksSecret(user) || looksSecret(pathRaw)) return SECRET_FAULT
    const host = hostRaw.toLowerCase()
    if (host.startsWith("-") || !host.includes(".") || pathRaw.startsWith("-") || pathRaw.includes("..")) return BAD_ADDRESS()
    const trimmed = pathRaw.replace(/^\/+/, "").replace(/\/+$/, "")
    if (!trimmed) return BAD_ADDRESS()
    if (host === "github.com" || host === "www.github.com") {
      const segs = trimmed.split("/")
      if (segs.length < 2) return BAD_ADDRESS()
      const owner = segs[0]!, repo = segs[1]!.replace(/\.git$/i, "")
      if (!validSlug(owner, true) || !validSlug(repo)) return BAD_ADDRESS()
      const url = `${user}@github.com:${owner}/${repo}${/\.git$/i.test(segs[1]!) ? ".git" : ""}`
      return { ok: true, url, host: "github.com", github: { owner, repo }, name: repo.slice(0, 80) }
    }
    const url = `${user}@${host}:${trimmed}`
    return { ok: true, url, host, name: repoLabel(trimmed) }
  }

  // 3. URL form: https://... or ssh://...
  let u: URL
  try {
    u = new URL(s)
  } catch {
    return looksSecret(s) ? SECRET_FAULT : BAD_ADDRESS()
  }
  const proto = u.protocol.toLowerCase()
  if (proto !== "https:" && proto !== "ssh:") {
    if (u.username || u.password || looksSecret(s)) return SECRET_FAULT
    return BAD_ADDRESS("Use an https:// or ssh:// address, or type owner/name.")
  }
  if (proto === "https:" && (u.username || u.password)) return SECRET_FAULT
  if (proto === "ssh:" && (u.password || (u.username && looksSecret(u.username)))) return SECRET_FAULT
  if (looksSecret(u.search) || looksSecret(u.hash) || looksSecret(u.pathname)) return SECRET_FAULT

  const host = u.hostname.toLowerCase()
  if (!host || host.startsWith("-") || (!host.includes(".") && host !== "localhost")) return BAD_ADDRESS()
  const pathParts = u.pathname.replace(/^\/+/, "").replace(/\/+$/, "").split("/").filter(Boolean)
  if (!pathParts.length || pathParts.some(seg => seg === "." || seg === ".." || seg.includes(".."))) return BAD_ADDRESS()

  if (host === "github.com" || host === "www.github.com") {
    if (pathParts.length < 2) return BAD_ADDRESS()
    const owner = pathParts[0]!, repo = pathParts[1]!.replace(/\.git$/i, "")
    if (!validSlug(owner, true) || !validSlug(repo)) return BAD_ADDRESS()
    if (proto === "ssh:") {
      const auth = u.username ? `${u.username}@` : ""
      const port = u.port ? `:${u.port}` : ""
      const suffix = /\.git$/i.test(pathParts[1]!) ? ".git" : ""
      return {
        ok: true,
        url: `ssh://${auth}github.com${port}/${owner}/${repo}${suffix}`,
        host: "github.com",
        github: { owner, repo },
        name: repo.slice(0, 80),
      }
    }
    return { ok: true, url: `https://github.com/${owner}/${repo}`, host: "github.com", github: { owner, repo }, name: repo.slice(0, 80) }
  }

  // Non-GitHub https:// or ssh://
  const cleanPath = pathParts.join("/")
  const auth = proto === "ssh:" && u.username ? `${u.username}@` : ""
  const port = u.port ? `:${u.port}` : ""
  const url = `${proto}//${auth}${host}${port}/${cleanPath}`
  if (url.length > 500) return BAD_ADDRESS()
  return { ok: true, url, host, name: repoLabel(cleanPath) }
}

// --- Untrusted text sanitizing, facts, hello text and wishes (all pure & exported) ---

/** Sanitizes untrusted text from a repository: one line, max 120 chars, secrets hidden, Markdown and @ neutralised. */
export function cleanRepoText(raw: string): string {
  if (!raw || typeof raw !== "string") return ""
  let s = hide(raw)
  // Drop HTML tags and Markdown images/links while keeping readable label text.
  s = s.replace(/<[^>]*>/g, " ")
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, " $1 ")
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, " $1 ")
  // Neutralise Markdown formatting characters and @ mentions.
  s = s.replace(/^[#\s>*-]+/, "")
  s = s.replace(/[`*_~<>[\]|\\]/g, " ")
  s = s.replace(/@+/g, "")
  // Single line, no control chars, collapse whitespace.
  s = s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim()
  s = hide(s)
  return s.slice(0, 120).trim()
}

function firstHeading(readme: string, allowSubheading: boolean): string | undefined {
  // Drop fenced code blocks and HTML comments first.
  const stripped = readme
    .replace(/```[\s\S]*?```/g, "\n")
    .replace(/~~~[\s\S]*?~~~/g, "\n")
    .replace(/<!--[\s\S]*?-->/g, " ")
  let fallback: string | undefined
  for (const rawLine of stripped.split("\n")) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    const h1Md = /^#\s+(.+?)\s*#*$/.exec(trimmed)
    if (h1Md) {
      const clean = cleanRepoText(h1Md[1]!)
      if (clean) return clean
    }
    const h1Html = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(trimmed)
    if (h1Html) {
      const clean = cleanRepoText(h1Html[1]!)
      if (clean) return clean
    }
    if (allowSubheading && !fallback) {
      const sub = /^#{2,3}\s+(.+?)\s*#*$/.exec(trimmed) ?? /<h[23][^>]*>([\s\S]*?)<\/h[23]>/i.exec(trimmed)
      if (sub) {
        const clean = cleanRepoText(sub[1]!)
        if (clean) fallback = clean
      }
    }
  }
  return fallback
}

const LANG_BY_EXT: Record<string, string> = {
  ts: "TypeScript", tsx: "TypeScript", mts: "TypeScript", cts: "TypeScript",
  js: "JavaScript", jsx: "JavaScript", mjs: "JavaScript", cjs: "JavaScript",
  py: "Python", pyw: "Python",
  rs: "Rust",
  go: "Go",
  rb: "Ruby",
  java: "Java",
  kt: "Kotlin", kts: "Kotlin",
  swift: "Swift",
  cs: "C#",
  c: "C", h: "C",
  cpp: "C++", cc: "C++", cxx: "C++", hpp: "C++",
  php: "PHP",
  dart: "Dart",
  ex: "Elixir", exs: "Elixir",
  zig: "Zig",
  blood: "Blood",
  vue: "Vue",
  svelte: "Svelte",
  html: "HTML", htm: "HTML",
  css: "CSS", scss: "CSS", sass: "CSS", less: "CSS",
  sh: "Shell", bash: "Shell", zsh: "Shell",
  sql: "SQL",
  lua: "Lua",
}

const WEB_EXTS = new Set(["html", "htm", "css", "scss", "sass", "less", "tsx", "jsx", "vue", "svelte", "astro"])
const WEB_FILES = new Set(["index.html", "next.config.js", "next.config.mjs", "next.config.ts", "vite.config.js", "vite.config.ts", "astro.config.mjs", "astro.config.ts", "nuxt.config.ts", "svelte.config.js", "tailwind.config.js", "tailwind.config.ts"])
const DEP_FILES = new Set([
  "package.json", "cargo.toml", "go.mod", "pyproject.toml", "requirements.txt", "gemfile",
  "pom.xml", "build.gradle", "build.gradle.kts", "composer.json", "pubspec.yaml", "mix.exs",
  "package.swift", "bun.lock", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "cargo.lock", "poetry.lock", "uv.lock",
])

/** Computes repository facts purely from file paths and optional README/description text. */
export function factsFrom(
  paths: readonly string[],
  opts: { readme?: string; about?: string; totalFiles?: number } = {},
): Facts {
  const counts = new Map<string, number>()
  let hasTests = false
  let hasReadme = false
  let hasChecks = false
  let hasWeb = false
  let hasDeps = false

  for (const p of paths) {
    if (!p) continue
    const parts = p.split("/")
    const lowerParts = parts.map(x => x.toLowerCase())
    const base = lowerParts.at(-1) ?? ""
    if (lowerParts.length === 1 && /^readme(?:\.(?:md|markdown|mdx|txt|rst))?$/.test(base)) {
      hasReadme = true
    }
    if (
      (lowerParts[0] === ".github" && lowerParts[1] === "workflows" && /\.(ya?ml)$/.test(base)) ||
      base === ".gitlab-ci.yml" ||
      base === ".travis.yml" ||
      base === "jenkinsfile" ||
      base === "azure-pipelines.yml" ||
      base === "bitbucket-pipelines.yml" ||
      base === ".woodpecker.yml" ||
      (lowerParts[0] === ".circleci" && base === "config.yml") ||
      lowerParts[0] === ".buildkite"
    ) {
      hasChecks = true
    }

    const excluded = lowerParts.slice(0, -1).some(seg => EXCLUDED_FACT_DIRS.has(seg))
    if (excluded) continue

    if (
      lowerParts.slice(0, -1).some(seg => seg === "test" || seg === "tests" || seg === "__tests__" || seg === "spec" || seg === "specs" || seg === "e2e") ||
      /\.(tests?|specs?)\.[^.]+$/.test(base) ||
      /_(tests?|specs?)\.[^.]+$/.test(base) ||
      /^tests?_[^.]+/.test(base) ||
      /^(?:tests?|specs?)\.(?:[cm]?[jt]sx?|py|rb|go|rs|sh|bash|php|java|kts?|swift|cs|c|cc|cpp|cxx|dart|exs?|zig|blood|lua)$/.test(base)
    ) {
      hasTests = true
    }

    if (DEP_FILES.has(base) || base.endsWith(".csproj")) hasDeps = true
    if (WEB_FILES.has(base)) hasWeb = true

    const dot = base.lastIndexOf(".")
    if (dot > 0) {
      const ext = base.slice(dot + 1)
      if (WEB_EXTS.has(ext)) hasWeb = true
      const lang = LANG_BY_EXT[ext]
      if (lang) counts.set(lang, (counts.get(lang) ?? 0) + 1)
    }
  }

  const languages = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([lang]) => lang)

  const about = opts.about ? cleanRepoText(opts.about) || undefined : undefined
  const heading = opts.readme ? firstHeading(opts.readme, !about) : undefined
  return {
    files: opts.totalFiles ?? paths.length,
    ...(heading && { heading }),
    ...(about && { about }),
    languages,
    hasTests,
    hasReadme,
    hasChecks,
    hasWeb,
    hasDeps,
  }
}

function joinWords(items: readonly string[], conjunction = "and"): string {
  if (items.length <= 1) return items[0] ?? ""
  return `${items.slice(0, -1).join(", ")} ${conjunction} ${items.at(-1)}`
}

/** Builds a 2 to 4 short line God greeting using only what was really seen. */
export function helloText(name: string, facts?: Facts | null): string {
  const cleanName = cleanRepoText(name) || "this workspace"
  const greet = `I am the God of ${cleanName}. Tell me what you want built, and I will turn it into quests.`
  if (facts === null) return `${greet}\nI could not read the repository files. Pick a wish below or write your own.`
  if (!facts) {
    return `${greet}\nI am still looking through the repository; pick a wish below or write your own.`
  }

  const lines: string[] = [greet]
  const pickSummary = facts.heading && facts.heading.toLowerCase() !== cleanName.toLowerCase()
    ? facts.heading
    : facts.about && facts.about.toLowerCase() !== cleanName.toLowerCase()
      ? facts.about
      : facts.heading
  if (pickSummary) {
    const ended = /[.!?]$/.test(pickSummary) ? pickSummary : `${pickSummary}.`
    lines.push(`From the repository: ${ended}`)
  }

  const fileWord = facts.files === 1 ? "file" : "files"
  const langPart = facts.languages.length ? `, mostly ${joinWords(facts.languages)}` : ""
  lines.push(`I see ${facts.files} ${fileWord}${langPart}.`)

  const have: string[] = []
  const missing: string[] = []
  ;(facts.hasTests ? have : missing).push("tests")
  if (facts.hasReadme) have.push("a README")
  else missing.push("README")
  ;(facts.hasChecks ? have : missing).push("automatic checks")
  if (have.length && missing.length) {
    lines.push(`It has ${joinWords(have)}, with no ${joinWords(missing, "or")} yet.`)
  } else if (have.length) {
    lines.push(`It has ${joinWords(have)}.`)
  } else {
    lines.push(`There are no ${joinWords(missing, "or")} yet.`)
  }
  return lines.join("\n")
}

const GENERAL_WISHES: readonly string[] = [
  "Read the repository, explain what it does in plain words, and name the three best improvements.",
  "Check how the project is tested and add tests for the most important part that is not covered yet.",
  "Review the codebase for rough edges, bugs and outdated dependencies, and fix the highest-impact one safely.",
]

/** Chooses exactly 3 complete wishes purely from structural facts (never from untrusted repo text). */
export function helloWishes(facts?: Facts | null): string[] {
  if (!facts) return [...GENERAL_WISHES]
  const out: string[] = []
  const add = (w: string) => { if (out.length < 3 && !out.includes(w)) out.push(w) }

  if (!facts.hasTests) add("Add automated tests for the most important part of this project and verify they pass.")
  if (!facts.hasReadme) add("Write a clear README explaining what this project does, how to run it and how to check it.")
  if (facts.hasWeb) add("Make the web pages work great on the phone (360 px and 390 px, light and dark) with nothing cut off or hard to tap.")
  if (!facts.hasChecks) add("Set up automatic checks so tests and type checks run on every change.")
  if (facts.hasDeps) add("Check the dependencies and bring outdated ones up to date safely, proving everything still works.")

  add("Explain what this project does in plain words and name the three best improvements to make next.")
  add("Find the most fragile or confusing part of the codebase and make it cleaner and safer, with proof.")
  add("Review error handling and edge cases across the main flows and fix any gaps you find.")
  return out.slice(0, 3)
}

// --- Safe HTTP fetch (same-origin redirects only, key never leaves API origin) ---

type FetchResult =
  | { ok: true; status: number; bytes: Uint8Array; contentType: string; rateLimited: boolean }
  | { ok: false; status: number; rateLimited: boolean; timeout?: true; redirectedOut?: true; network?: true }

async function readBytesLimited(res: Response, maxBytes: number): Promise<Uint8Array | undefined> {
  const len = Number(res.headers.get("content-length") ?? 0)
  if (len > maxBytes) {
    res.body?.cancel().catch(() => {})
    return
  }
  if (!res.body) return new Uint8Array(0)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        reader.cancel().catch(() => {})
        return
      }
      chunks.push(value)
    }
  } catch {
    return
  }
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.byteLength
  }
  return out
}

async function safeFetch(
  urlStr: string,
  opts: { token?: string; timeoutMs: number; accept?: string; apiHeaders?: boolean; maxBytes?: number },
): Promise<FetchResult> {
  const deadline = Date.now() + Math.max(200, opts.timeoutMs)
  let cur: URL
  try {
    cur = new URL(urlStr)
  } catch {
    return { ok: false, status: 0, rateLimited: false, network: true }
  }
  const baseOrigin = cur.origin
  const maxBytes = opts.maxBytes ?? MAX_API_JSON_BYTES

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const left = deadline - Date.now()
    if (left <= 0) return { ok: false, status: 0, rateLimited: false, timeout: true }
    const headers: Record<string, string> = {
      "user-agent": "Ichor",
      accept: opts.accept ?? "application/vnd.github+json",
    }
    if (opts.apiHeaders !== false) headers["x-github-api-version"] = "2022-11-28"
    if (opts.token && cur.origin === baseOrigin) headers.authorization = `Bearer ${opts.token}`

    let res: Response
    try {
      res = await fetch(cur.href, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(left),
      })
    } catch (e) {
      const name = e instanceof Error ? e.name : ""
      if (name === "TimeoutError" || name === "AbortError" || Date.now() >= deadline) {
        return { ok: false, status: 0, rateLimited: false, timeout: true }
      }
      return { ok: false, status: 0, rateLimited: false, network: true }
    }

    if (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308) {
      const loc = res.headers.get("location")
      res.body?.cancel().catch(() => {})
      if (!loc) return { ok: false, status: res.status, rateLimited: false, network: true }
      let next: URL
      try {
        next = new URL(loc, cur)
      } catch {
        return { ok: false, status: res.status, rateLimited: false, network: true }
      }
      // Never follow a redirect to another host: the key must never leave GitHub's API origin.
      if (next.origin !== baseOrigin) {
        return { ok: false, status: res.status, rateLimited: false, redirectedOut: true }
      }
      cur = next
      continue
    }

    const rateLimited = res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0")
    if (!res.ok) {
      res.body?.cancel().catch(() => {})
      return { ok: false, status: res.status, rateLimited }
    }
    const bytes = await readBytesLimited(res, maxBytes)
    if (!bytes) return { ok: false, status: res.status, rateLimited: false, network: true }
    return { ok: true, status: res.status, bytes, contentType: res.headers.get("content-type") ?? "", rateLimited }
  }
  return { ok: false, status: 0, rateLimited: false, network: true }
}

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/")

// --- Servers and git ls-remote ---

const ownOnlineServers = (): Server[] =>
  all("server")
    .filter(s => s.on && !s.rented && worker(s) && s.load?.online)
    .sort((a, b) => a.id.localeCompare(b.id))

const LS_REMOTE = `GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND='ssh -o BatchMode=yes -o ConnectTimeout=6' git -c protocol.ext.allow=never ls-remote --symref -- "$URL"`
const LS_REMOTE_SCRIPT = `${LS_REMOTE} HEAD 'refs/heads/*'`

/** Parses `git ls-remote --symref HEAD refs/heads/*` output into emptiness and default branch. */
export function parseLsRemote(out: string): { empty: boolean; branch?: string } {
  let symref: string | undefined
  let headSha: string | undefined
  const branches = new Map<string, string>()

  for (const raw of out.split("\n")) {
    const line = raw.trim()
    if (!line) continue
    const sym = /^ref:\s+refs\/heads\/([^\t\s]+)\tHEAD$/.exec(line)
    if (sym) {
      symref = sym[1]
      continue
    }
    const tab = line.indexOf("\t")
    if (tab < 0) continue
    const hash = line.slice(0, tab).trim()
    const ref = line.slice(tab + 1).trim()
    if (!GIT_SHA_RE.test(hash)) continue
    if (ref === "HEAD") headSha = hash
    else if (ref.startsWith("refs/heads/")) branches.set(ref.slice("refs/heads/".length), hash)
  }

  if (!headSha && !branches.size) return { empty: true }
  if (symref && branches.has(symref)) return { empty: false, branch: symref }
  if (headSha) {
    for (const [name, hash] of branches) if (hash === headSha) return { empty: false, branch: name }
  }
  if (branches.has("main")) return { empty: false, branch: "main" }
  if (branches.has("master")) return { empty: false, branch: "master" }
  const first = branches.keys().next().value
  return { empty: false, branch: first ?? symref ?? "main" }
}

async function lsRemote(server: Server, url: string, timeoutMs: number): Promise<{ ok: true; empty: boolean; branch?: string } | { ok: false; slow: boolean }> {
  const r = await run(server, LS_REMOTE_SCRIPT, { URL: url }, "", Math.max(500, Math.min(timeoutMs, LS_REMOTE_MS))).catch(() => ({
    ok: false,
    out: "",
    err: "",
  }))
  if (!r.ok) return { ok: false, slow: r.err === "It took too long." }
  return { ok: true, ...parseLsRemote(r.out) }
}

// --- Existing workspaces ---

function existingFor(url: string): Project | undefined {
  const key = repoKey(url)
  if (!key) return
  // A deleted one is out of the way: the repository can be added anew.
  const matches = shownProjects().filter(p => repoKey(p.url) === key)
  return matches.find(p => !p.archived) ?? matches[0]
}

const thereInfo = (p?: Project) => (p ? { id: p.id, name: p.name, archived: !!p.archived } : undefined)

// --- 1. GET /add/repos ---

/** The repositories where the Ichor app is installed. Undefined when there is no app. */
async function listOfApp(): Promise<ReposReply | undefined> {
  if (!known()) return
  try {
    const there = (await installations()).filter(i => !i.off)
    const found = (await Promise.all(there.map(reposOf))).flat()
    const repos = found.filter(x => typeof x?.full_name === "string" && !x.archived).map((x): Repo => {
      const url = `https://github.com/${x.full_name}`, about = typeof x.description === "string" ? cleanRepoText(x.description) : "", hit = existingFor(url)
      return { name: x.full_name, url, private: !!x.private, pushed: Date.parse(x.pushed_at ?? "") || 0, ...(about && { about }), ...(hit && { there: hit.id }) }
    })
    return { key: true, app: true, repos: repos.sort((a, b) => b.pushed - a.pushed || a.name.localeCompare(b.name)) }
  } catch { return { key: true, app: true, repos: [], why: "GitHub does not answer right now. Paste a repository address instead, or try again." } }
}
/** What Ichor may use to look at a repository: a token of the app for it alone, the personal key, or nothing. */
const keyFor = (owner: string, repo: string) => tokenFor(`${owner}/${repo}`, "read").then(x => x.token, () => undefined)

async function listRepos(): Promise<ReposReply> {
  const own = await listOfApp()
  if (own) return own
  const token = secret("GITHUB_TOKEN")
  if (!token) return { key: false, repos: [] }

  const base = ghBase()
  const cacheKey = `${sha(token)}\0${base}`
  const cached = cacheGet(reposCache, cacheKey, REPOS_CACHE_MS)
  if (cached) {
    return {
      key: true,
      repos: cached.map(r => {
        const hit = existingFor(r.url)
        return hit ? { ...r, there: hit.id } : { ...r }
      }),
    }
  }

  const collected: RawRepo[] = []
  const seen = new Set<string>()
  const deadline = Date.now() + LOOK_TOTAL_MS

  for (let page = 1; page <= 3; page++) {
    const left = deadline - Date.now()
    if (left <= 0) {
      if (!collected.length) {
        return { key: true, repos: [], why: "GitHub took too long to answer. Paste a repository address instead, or try again." }
      }
      break
    }
    const url = `${base}/user/repos?sort=pushed&per_page=100&affiliation=owner,collaborator,organization_member&page=${page}`
    const res = await safeFetch(url, { token, timeoutMs: Math.min(left, API_CALL_MS) })
    if (!res.ok) {
      if (res.status === 401) {
        return { key: true, repos: [], why: "GitHub does not know Ichor's old key any more. Make the Ichor app in Settings, GitHub." }
      }
      if (res.status === 403 || res.status === 429) {
        return {
          key: true,
          repos: [],
          why: res.rateLimited
            ? "GitHub's request limit was reached. Paste a repository address or try again in a few minutes."
            : "Ichor's GitHub key cannot list repositories. Check its permissions or paste a repository address instead.",
        }
      }
      if (collected.length) break
      return {
        key: true,
        repos: [],
        why: res.timeout
          ? "GitHub took too long to answer. Paste a repository address instead, or try again."
          : "GitHub did not answer right now. Paste a repository address instead, or try again.",
      }
    }
    let items: unknown
    try {
      items = JSON.parse(new TextDecoder().decode(res.bytes))
    } catch {
      return { key: true, repos: [], why: "GitHub sent an unreadable repository list. Paste a repository address instead." }
    }
    if (!Array.isArray(items)) {
      return { key: true, repos: [], why: "GitHub sent an unreadable repository list. Paste a repository address instead." }
    }
    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue
      const item = raw as Record<string, unknown>
      const full = typeof item.full_name === "string" ? item.full_name.trim() : ""
      if (!full || !full.includes("/") || seen.has(full.toLowerCase())) continue
      seen.add(full.toLowerCase())
      const repoUrl = `https://github.com/${full}`
      const pushedRaw = typeof item.pushed_at === "string" ? item.pushed_at : typeof item.updated_at === "string" ? item.updated_at : ""
      const pushed = Date.parse(pushedRaw) || 0
      const about = typeof item.description === "string" ? cleanRepoText(item.description) || undefined : undefined
      collected.push({
        name: full,
        url: repoUrl,
        private: Boolean(item.private),
        pushed,
        ...(about && { about }),
      })
    }
    if (items.length < 100) break
  }

  collected.sort((a, b) => b.pushed - a.pushed || a.name.localeCompare(b.name))
  cacheSet(reposCache, cacheKey, collected, 8, REPOS_CACHE_MS)
  return {
    key: true,
    repos: collected.map(r => {
      const hit = existingFor(r.url)
      return hit ? { ...r, there: hit.id } : { ...r }
    }),
  }
}

// --- 2. POST /add/look ---

type GhRepoData = {
  name?: string
  full_name?: string
  default_branch?: string
  private?: boolean
  size?: number
  description?: string | null
  archived?: boolean
  permissions?: { push?: boolean; pull?: boolean }
}

function hiddenFault(hasKey: boolean): Fault {
  return {
    kind: "hidden",
    text: known() ? "The Ichor app may not use this repository. Check the spelling, or choose the repository in Settings, GitHub." : hasKey
      ? "Ichor could not find this repository or open it with its GitHub key. Check the spelling; if it is private, make sure Ichor's GitHub key or an own server has access to it."
      : "Ichor could not find this repository. Check the spelling; if it is private, let the Ichor app use it (Settings, GitHub), or give an own server access to it.",
  }
}

async function lookRepo(rawText: unknown, opts: { fresh?: boolean } = {}): Promise<Look> {
  const parsed = parseAddress(rawText)
  if (!parsed.ok) return { ok: false, fault: { kind: parsed.kind, text: parsed.text } }

  const deadline = Date.now() + LOOK_TOTAL_MS
  const servers = ownOnlineServers()
  let url = parsed.url
  let there = thereInfo(existingFor(url))

  if (parsed.github) {
    const { owner, repo } = parsed.github
    const token = await keyFor(owner, repo)
    const base = ghBase()
    const repoCacheKey = `${token ? sha(token) : ""}\0${base}\0${owner.toLowerCase()}/${repo.toLowerCase()}`
    const cached = opts.fresh ? undefined : cacheGet(ghRepoCache, repoCacheKey, LOOK_CACHE_MS)

    let apiStatus = 0
    let apiData: GhRepoData | undefined
    let apiEmpty: boolean | undefined
    let apiTimeout = false
    let apiRateLimited = false

    if (cached) {
      apiStatus = cached.status
      apiData = cached.data
    } else {
      const apiUrl = `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
      const res = await safeFetch(apiUrl, { token, timeoutMs: Math.min(deadline - Date.now(), API_CALL_MS) })
      apiStatus = res.status
      apiRateLimited = res.rateLimited
      if (res.ok) {
        try {
          apiData = JSON.parse(new TextDecoder().decode(res.bytes)) as GhRepoData
        } catch {
          apiStatus = 0
        }
        if (apiData) {
          // If GitHub reports size 0 (or no default branch), verify whether any branch/commit exists.
          const maybeEmpty = apiData.size === 0 || !apiData.default_branch
          if (maybeEmpty) {
            const left = deadline - Date.now()
            if (left > 500) {
              const bOwner = apiData.full_name?.split("/")[0] ?? owner
              const bRepo = apiData.full_name?.split("/")[1] ?? repo
              const br = await safeFetch(
                `${base}/repos/${encodeURIComponent(bOwner)}/${encodeURIComponent(bRepo)}/branches?per_page=1`,
                { token, timeoutMs: Math.min(left, API_CALL_MS) },
              )
              if (br.ok) {
                try {
                  const arr = JSON.parse(new TextDecoder().decode(br.bytes))
                  if (Array.isArray(arr)) apiEmpty = arr.length === 0
                } catch {}
              } else if (br.status === 409) {
                apiEmpty = true
              }
            }
          }
          if (apiEmpty === true) {
            ghRepoCache.delete(repoCacheKey)
          } else {
            cacheSet(ghRepoCache, repoCacheKey, { status: 200, data: apiData }, 100, LOOK_CACHE_MS)
          }
        }
      } else {
        apiTimeout = !!res.timeout
        if (res.status === 404) {
          ghRepoCache.delete(repoCacheKey)
        }
      }
    }

    if (apiStatus === 200 && apiData) {
      if (url.startsWith("https://") && typeof apiData.full_name === "string" && /^[^/\s]+\/[^/\s]+$/.test(apiData.full_name)) {
        url = `https://github.com/${apiData.full_name}`
        there = thereInfo(existingFor(url))
      }
      const name = (typeof apiData.name === "string" && cleanRepoText(apiData.name).slice(0, 80)) || parsed.name
      const about = typeof apiData.description === "string" ? cleanRepoText(apiData.description) || undefined : undefined
      if (about) cacheSet(aboutCache, repoKey(url), about, 200, FACTS_CACHE_MS)
      const isPrivate = Boolean(apiData.private)
      const sizeKb = typeof apiData.size === "number" && Number.isFinite(apiData.size) ? apiData.size : undefined
      const branch = typeof apiData.default_branch === "string" && BRANCH_RE.test(apiData.default_branch) ? apiData.default_branch : "main"
      const notes: string[] = []
      if (apiData.archived) notes.push("This repository is archived on GitHub (read-only).")
      if (token && token === secret("GITHUB_TOKEN") && apiData.permissions && apiData.permissions.push === false) {
        notes.push(known() ? "The Ichor app may not use this repository yet: choose it in Settings, GitHub." : "Ichor's GitHub key can only read this repository.")
      }

      if (apiEmpty === true) {
        return {
          ok: false,
          url,
          name,
          private: isPrivate,
          sizeKb: 0,
          ...(about && { about }),
          ...(there && { there }),
          fault: { kind: "empty", text: "This repository has no commits yet. Add a README there and look again." },
          ...(notes.length && { notes }),
        }
      }

      let accessWarning: string | undefined
      if (!servers.length) {
        if (isPrivate) accessWarning = "GitHub shows this private repository, but no own server is online to reach it."
        else notes.push("No own server answers right now.")
      } else if (isPrivate) {
        const left = deadline - Date.now()
        if (left > 500) {
          const checks = await Promise.all(servers.map(async s => ({ id: s.id, res: await lsRemote(s, url, left) })))
          const unreachable = checks.filter(c => !c.res.ok).map(c => c.id)
          if (unreachable.length === servers.length) {
            const who = unreachable.length === 1 ? `server ${unreachable[0]}` : `servers ${joinWords(unreachable)}`
            accessWarning = `GitHub shows this private repository, but ${who} cannot reach it yet.`
          } else if (unreachable.length) {
            const who = unreachable.length === 1 ? `Server ${unreachable[0]}` : `Servers ${joinWords(unreachable)}`
            notes.push(`${who} cannot reach this private repository yet.`)
          }
          const sawEmpty = checks.some(c => c.res.ok && c.res.empty)
          if (sawEmpty) {
            ghRepoCache.delete(repoCacheKey)
            return {
              ok: false,
              url,
              name,
              private: isPrivate,
              sizeKb: 0,
              ...(about && { about }),
              ...(there && { there }),
              fault: { kind: "empty", text: "This repository has no commits yet. Add a README there and look again." },
              ...(notes.length && { notes }),
            }
          }
        }
      }

      return {
        ok: true,
        url,
        name,
        branch,
        private: isPrivate,
        ...(accessWarning && { accessWarning }),
        ...(sizeKb !== undefined && { sizeKb }),
        ...(about && { about }),
        ...(there && { there }),
        ...(notes.length && { notes }),
      }
    }

    // API returned 401/403/404/429 or did not answer: fall back to own servers via git ls-remote.
    let anyServerSlow = false
    for (const s of servers) {
      const left = deadline - Date.now()
      if (left <= 300) {
        anyServerSlow = true
        break
      }
      const r = await lsRemote(s, url, left)
      if (r.ok) {
        if (r.empty) {
          return {
            ok: false,
            url,
            name: parsed.name,
            ...(there && { there }),
            fault: { kind: "empty", text: "This repository has no commits yet. Add a README there and look again." },
          }
        }
        const notes: string[] = []
        if (apiStatus === 401 && !known()) notes.push("GitHub did not accept Ichor's key; checked from an own server instead.")
        else if (apiRateLimited) notes.push("GitHub's request limit was reached; checked from an own server instead.")
        return {
          ok: true,
          url,
          name: parsed.name,
          branch: r.branch ?? "main",
          ...(apiStatus === 404 && { private: true }),
          ...(there && { there }),
          ...(notes.length && { notes }),
        }
      }
      if (r.slow) anyServerSlow = true
    }

    let fault: Fault
    if (apiStatus === 401 && !known()) {
      fault = { kind: "key", text: "GitHub does not know Ichor's old key any more. Make the Ichor app in Settings, GitHub." }
    } else if (apiTimeout || anyServerSlow) {
      fault = { kind: "slow", text: "GitHub took too long to answer. Try again in a moment." }
    } else if (apiStatus === 404 || (apiStatus === 403 && !apiRateLimited)) {
      fault = hiddenFault(!!token)
    } else if (!servers.length) {
      fault = { kind: "server", text: "GitHub did not answer and no own server is online right now. Turn a server on or try again." }
    } else {
      fault = hiddenFault(!!token)
    }
    return { ok: false, url, name: parsed.name, ...(there && { there }), fault }
  }

  // Non-GitHub host: check from own online servers via git ls-remote.
  if (!servers.length) {
    return {
      ok: false,
      url,
      name: parsed.name,
      ...(there && { there }),
      fault: { kind: "server", text: "No own server answers right now, so Ichor could not look at this repository. Turn a server on and try again." },
    }
  }
  let anySlow = false
  for (const s of servers) {
    const left = deadline - Date.now()
    if (left <= 300) {
      anySlow = true
      break
    }
    const r = await lsRemote(s, url, left)
    if (r.ok) {
      if (r.empty) {
        return {
          ok: false,
          url,
          name: parsed.name,
          ...(there && { there }),
          fault: { kind: "empty", text: "This repository has no commits yet. Add a README there and look again." },
        }
      }
      return {
        ok: true,
        url,
        name: parsed.name,
        branch: r.branch ?? "main",
        ...(there && { there }),
      }
    }
    if (r.slow) anySlow = true
  }
  return {
    ok: false,
    url,
    name: parsed.name,
    ...(there && { there }),
    fault: anySlow
      ? { kind: "slow", text: "Looking at this repository took too long. Try again." }
      : { kind: "hidden", text: "Ichor could not reach this repository from your servers. Check the spelling and make sure a server has access to it." },
  }
}

// Only an explicit branch choice needs this extra lookup.
async function checkBranch(rawUrl: unknown, branch: unknown): Promise<Response> {
  const parsed = parseAddress(rawUrl)
  if (!parsed.ok) return wrong(400, parsed.text)
  if (typeof branch !== "string" || !BRANCH_RE.test(branch) ||
      branch.endsWith(".") || branch.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".lock"))) {
    return wrong(400, "That is no branch name.")
  }

  const deadline = Date.now() + LOOK_TOTAL_MS
  if (parsed.github) {
    const { owner, repo } = parsed.github
    const token = await keyFor(owner, repo)
    const base = `${ghBase()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/branches`
    const read = (suffix: string) => safeFetch(base + suffix, {
      token, timeoutMs: Math.min(API_CALL_MS, deadline - Date.now()), maxBytes: 256 * 1024,
    })
    const res = await read(`/${encodeURIComponent(branch)}`)
    if (res.ok) {
      try {
        const data = JSON.parse(new TextDecoder().decode(res.bytes))
        if (data?.name === branch) return Response.json({ exists: true })
      } catch {}
    } else if (res.status === 404) {
      // GitHub hides inaccessible repositories behind the same 404 as missing branches.
      const list = await read("?per_page=1")
      if (list.ok) {
        try {
          const rows = JSON.parse(new TextDecoder().decode(list.bytes))
          if (Array.isArray(rows)) return Response.json({ exists: rows.some(row => row?.name === branch) })
        } catch {}
      }
    }
  }

  const ref = `refs/heads/${branch}`
  for (const server of ownOnlineServers()) {
    const left = deadline - Date.now()
    if (left <= 300) break
    const res = await run(server, `${LS_REMOTE} "$REF"`, { URL: parsed.url, REF: ref }, "", Math.min(left, LS_REMOTE_MS)).catch(() => undefined)
    if (!res?.ok) continue
    const exists = res.out.split("\n").some(line => {
      const [hash, name] = line.split("\t")
      return name === ref && GIT_SHA_RE.test(hash!)
    })
    return Response.json({ exists })
  }
  return wrong(503, "I could not check that branch. Check access to the repository and try again.")
}

// --- 3. POST /add/see ---

async function poolMap<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, worker))
  return out
}

function findRootReadme(texts: Map<string, string>): string | undefined {
  let picked: { path: string; text: string } | undefined
  for (const [path, text] of texts) {
    if (path.includes("/")) continue
    const lower = path.toLowerCase()
    if (/^readme(?:\.(?:md|markdown|mdx|txt|rst))?$/.test(lower)) {
      if (!picked || lower === "readme.md") picked = { path, text }
    }
  }
  return picked?.text
}

function toDataUrl(bytes: Uint8Array, type: string): string | undefined {
  if (bytes.byteLength > MAX_LOGO_DATA_BYTES) return
  return `data:${type};base64,${Buffer.from(bytes).toString("base64")}`
}

function recordInspection(url: string, branch: string, facts: Facts | null) {
  const key = inspectionKey(url, branch)
  // A slower failed attempt must never displace a successful read.
  if (!facts && cacheGet(factsCache, key, FACTS_CACHE_MS)) return
  cacheSet(factsCache, key, facts, 200, FACTS_CACHE_MS)
  const p = existingFor(url)
  if (!p || p.archived || p.branch !== branch) return
  const old = get("message", `hello-${p.id}`)
  if (!old) return
  // A retry can improve a failed greeting, but never replace facts or a conversation.
  if (old.text !== helloText(p.name) && !(facts && old.text === helloText(p.name, null))) return
  if (all("message").some(m => m.project === p.id && m.from === "you")) return
  save("message", { ...old, text: helloText(p.name, facts), wishes: helloWishes(facts) })
}

function isSafeRepoPath(path: string): boolean {
  if (!path || path.startsWith('"') || path.includes("\0") || path.startsWith("/")) return false
  return !path.split("/").some(seg => !seg || seg === "." || seg === "..")
}

function isLogoTextPath(path: string): boolean {
  const lp = path.toLowerCase()
  return /^readme(?:\.(?:md|markdown|mdx|txt|rst))?$/.test(lp) || /(^|\/)(index\.html|manifest\.json|[^/]+\.webmanifest)$/.test(lp)
}

async function fetchGhBlob(
  owner: string,
  repo: string,
  branch: string,
  entry: Pick<TreeEntry, "path" | "sha">,
  token: string | undefined,
  maxBytes: number,
  deadline: number,
): Promise<Uint8Array | undefined> {
  const left = deadline - Date.now()
  if (left <= 300) return
  if (token) {
    const url = `${ghBase()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/blobs/${encodeURIComponent(entry.sha)}`
    const res = await safeFetch(url, { token, timeoutMs: Math.min(left, 15_000), maxBytes: maxBytes * 2 + 4096 })
    if (!res.ok) return
    if (res.contentType.includes("json")) {
      try {
        const j = JSON.parse(new TextDecoder().decode(res.bytes)) as { content?: unknown; encoding?: unknown }
        if (typeof j.content === "string" && j.encoding === "base64") {
          const decoded = new Uint8Array(Buffer.from(j.content.replace(/\s+/g, ""), "base64"))
          return decoded.byteLength <= maxBytes ? decoded : undefined
        }
      } catch {
        return
      }
      return
    }
    return res.bytes.byteLength <= maxBytes ? res.bytes : undefined
  }
  // Without a key: fetch file bytes from the raw host (never counts against the 60/hour API limit).
  const url = `${rawBase()}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodePath(branch)}/${encodePath(entry.path)}`
  const res = await safeFetch(url, { timeoutMs: Math.min(left, 15_000), accept: "*/*", apiHeaders: false, maxBytes })
  return res.ok ? res.bytes : undefined
}

async function seeViaApi(
  owner: string,
  repo: string,
  url: string,
  branch: string,
  token: string | undefined,
  deadline: number,
): Promise<{ reply: SeeReply; facts: Facts } | undefined> {
  const treeUrl = `${ghBase()}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/trees/${encodePath(branch)}?recursive=1`
  const res = await safeFetch(treeUrl, { token, timeoutMs: Math.min(deadline - Date.now(), 20_000) })
  if (!res.ok) return
  let body: { tree?: unknown }
  try {
    body = JSON.parse(new TextDecoder().decode(res.bytes)) as { tree?: unknown }
  } catch {
    return
  }
  if (!Array.isArray(body.tree)) return

  const allPaths: string[] = []
  const treeEntries: TreeEntry[] = []
  for (const raw of body.tree) {
    if (!raw || typeof raw !== "object") continue
    const item = raw as { path?: unknown; mode?: unknown; type?: unknown; sha?: unknown; size?: unknown }
    if (item.type !== "blob" || typeof item.path !== "string" || !isSafeRepoPath(item.path)) continue
    allPaths.push(item.path)
    if (item.mode !== "100644" && item.mode !== "100755") continue
    if (typeof item.sha !== "string" || !GIT_SHA_RE.test(item.sha)) continue
    const size = typeof item.size === "number" && Number.isFinite(item.size) ? item.size : 1
    if (size < 0) continue
    if (item.path.split("/").slice(0, -1).some(seg => EXCLUDED_LOGO_DIRS.has(seg.toLowerCase()))) continue
    treeEntries.push({ mode: item.mode, sha: item.sha, size, path: item.path })
  }

  // Pick up to 12 text files (README, index.html, manifests), shallowest first, within 1 MB total.
  const textCandidates = treeEntries
    .filter(e => e.size > 0 && e.size <= MAX_TEXT_FILE && isLogoTextPath(e.path))
    .sort((a, b) => (a.path.split("/").length - b.path.split("/").length) || a.size - b.size || a.path.localeCompare(b.path))
  const textToFetch: TreeEntry[] = []
  let textTotal = 0
  for (const e of textCandidates) {
    if (textToFetch.length >= MAX_TEXT_FILES || textTotal + e.size > MAX_TEXT_TOTAL) break
    textTotal += e.size
    textToFetch.push(e)
  }

  const texts = new Map<string, string>()
  await poolMap(textToFetch, 4, async entry => {
    const raw = await fetchGhBlob(owner, repo, branch, entry, token, MAX_TEXT_FILE, deadline)
    if (raw) texts.set(entry.path, new TextDecoder().decode(raw))
  })

  const repoSlug = repoName(url)
  const cands = candidates(treeEntries, { repo: repoSlug, texts })
  const loaded = await loadCandidates(cands, async picked => {
    const uniqueBySha = new Map<string, TreeEntry>()
    for (const c of picked) if (!uniqueBySha.has(c.sha)) uniqueBySha.set(c.sha, { mode: "100644", sha: c.sha, size: c.size, path: c.path })
    const blobs = new Map<string, Uint8Array>()
    await poolMap([...uniqueBySha.values()], 4, async entry => {
      const raw = await fetchGhBlob(owner, repo, branch, entry, token, MAX_FILE, deadline)
      if (raw) blobs.set(entry.sha, raw)
    })
    return blobs
  })

  let logo: string | undefined
  if (loaded) {
    const pickedChoice = choice(loaded.valid, { repo: repoSlug })
    const entry = pickedChoice.found ? loaded.bytesById.get(pickedChoice.found.id) : undefined
    if (entry) logo = toDataUrl(entry.bytes, entry.type)
  }

  const about = cacheGet(aboutCache, repoKey(url), FACTS_CACHE_MS)
  const facts = factsFrom(allPaths, { readme: findRootReadme(texts), about, totalFiles: allPaths.length })
  return { reply: { ...(logo && { logo }), files: allPaths.length }, facts }
}

const SHALLOW_LIST_SCRIPT = `
ROOT="$HOME/ichor/look"
mkdir -p "$ROOT"
find "$ROOT" -mindepth 1 -maxdepth 1 -mmin +60 -exec rm -rf -- {} + 2>/dev/null || true
DIR="$ROOT/$LOOK_ID"
rm -rf -- "$DIR"
if ! GIT_TERMINAL_PROMPT=0 GIT_SSH_COMMAND='ssh -o BatchMode=yes -o ConnectTimeout=6' git -c core.hooksPath=/dev/null -c core.fsmonitor=false -c core.autocrlf=false -c protocol.ext.allow=never clone --depth 1 --no-checkout --single-branch --branch "$MAIN" -- "$URL" "$DIR" >/dev/null 2>&1; then
  rm -rf -- "$DIR"
  exit 1
fi
cd "$DIR" || { rm -rf -- "$DIR"; exit 1; }
printf '@paths\\n'
git -c core.quotePath=false ls-tree -r --name-only "origin/$MAIN" | head -n 50000
printf '@endpaths\\n'
${LIST_SCRIPT}
`

const SHALLOW_BLOB_SCRIPT = `
cd "$HOME/ichor/look/$LOOK_ID" || exit 1
${BLOB_SCRIPT}
`

function parsePathsBlock(out: string): string[] {
  const paths: string[] = []
  let inside = false
  for (const line of out.split("\n")) {
    if (line === "@paths") { inside = true; continue }
    if (line === "@endpaths") break
    if (inside && line && isSafeRepoPath(line)) paths.push(line)
  }
  return paths
}

async function seeViaServer(
  server: Server,
  url: string,
  branch: string,
  deadline: number,
): Promise<{ reply: SeeReply; facts: Facts } | undefined> {
  const lookId = newId()
  try {
    const left1 = deadline - Date.now()
    if (left1 <= 1_000) return
    const r1 = await run(server, SHALLOW_LIST_SCRIPT, { LOOK_ID: lookId, URL: url, MAIN: branch }, "", left1)
    if (!r1.ok) return
    const parsed = parseListOutput(r1.out)
    if (!parsed) return
    const allPaths = parsePathsBlock(r1.out)
    const repoSlug = repoName(url)
    const cands = candidates(parsed.tree, { repo: repoSlug, texts: parsed.texts })

    const loaded = await loadCandidates(cands, async picked => {
      const listShas = [...new Set(picked.map(c => c.sha))].filter(s => GIT_SHA_RE.test(s))
      if (!listShas.length) return new Map()
      const left2 = deadline - Date.now()
      if (left2 <= 500) return
      const r2 = await run(server, SHALLOW_BLOB_SCRIPT, { LOOK_ID: lookId, SHAS: listShas.join("\n") }, "", left2)
      if (!r2.ok) return
      return parseBlobsOutput(r2.out)
    })

    let logo: string | undefined
    if (loaded) {
      const pickedChoice = choice(loaded.valid, { repo: repoSlug })
      const entry = pickedChoice.found ? loaded.bytesById.get(pickedChoice.found.id) : undefined
      if (entry) logo = toDataUrl(entry.bytes, entry.type)
    }

    const about = cacheGet(aboutCache, repoKey(url), FACTS_CACHE_MS)
    const facts = factsFrom(allPaths, { readme: findRootReadme(parsed.texts), about, totalFiles: allPaths.length })
    return { reply: { ...(logo && { logo }), files: allPaths.length }, facts }
  } finally {
    await run(server, 'rm -rf -- "$HOME/ichor/look/$LOOK_ID"', { LOOK_ID: lookId }, "", 10_000).catch(() => {})
  }
}

async function seeRepo(rawUrl: unknown, rawBranch: unknown): Promise<SeeReply | { wrong: string; status: number }> {
  const parsed = parseAddress(rawUrl)
  if (!parsed.ok) return { wrong: parsed.text, status: 400 }
  if (typeof rawBranch !== "string" || !BRANCH_RE.test(rawBranch)) {
    return { wrong: "That is no branch name.", status: 400 }
  }
  const branch = rawBranch
  const token = parsed.github && await keyFor(parsed.github.owner, parsed.github.repo)
  const cacheKey = `${token ? sha(token) : ""}\0${ghBase()}\0${rawBase()}\0${parsed.url}\0${branch}`
  const cached = cacheGet(seeCache, cacheKey, SEE_CACHE_MS)
  if (cached) {
    recordInspection(parsed.url, branch, cached.facts)
    return cached.reply
  }

  const deadline = Date.now() + SEE_TOTAL_MS
  let result: { reply: SeeReply; facts: Facts } | undefined

  if (parsed.github) {
    result = await seeViaApi(parsed.github.owner, parsed.github.repo, parsed.url, branch, token, deadline).catch(() => undefined)
  }
  if (!result) {
    for (const s of ownOnlineServers()) {
      if (Date.now() + 1_000 >= deadline) break
      result = await seeViaServer(s, parsed.url, branch, deadline).catch(() => undefined)
      if (result) break
    }
  }
  recordInspection(parsed.url, branch, result?.facts ?? null)
  if (!result) return {}
  cacheSet(seeCache, cacheKey, result, 100, SEE_CACHE_MS)
  return result.reply
}

// --- 4. POST /add/new ---

function createWorkspace(
  x: Record<string, unknown>,
  make: (input: Record<string, unknown>) => Project | undefined,
): NewReply | { wrong: string; status: number } {
  const parsed = parseAddress(x.url)
  if (!parsed.ok) return { wrong: parsed.text, status: 400 }

  const existing = existingFor(parsed.url)
  if (existing) {
    return { id: existing.id, there: true, archived: !!existing.archived }
  }

  const input: Record<string, unknown> = { url: parsed.url }
  for (const field of ["name", "branch", "rule", "servers", "push", "models", "allowed"] as const) {
    if (x[field] !== undefined) input[field] = x[field]
  }
  const project = make(input)
  if (!project) return { wrong: "The workspace could not be created.", status: 500 }

  const facts = cacheGet(factsCache, inspectionKey(project.url, project.branch), FACTS_CACHE_MS)
  save("message", {
    id: `hello-${project.id}`,
    project: project.id,
    from: "god",
    text: helloText(project.name, facts),
    wishes: helloWishes(facts),
    asks: false,
    at: Date.now(),
  })

  return { id: project.id }
}

// --- HTTP route handler under /add/* ---

const wrong = (status: number, why: string) => Response.json({ wrong: why }, { status })

async function readJson(r: Request): Promise<Record<string, unknown>> {
  if (Number(r.headers.get("content-length") ?? 0) > 32_768) throw new Error("That is too much.")
  const x = await r.json().catch(() => { throw new Error("Send JSON.") })
  if (!x || typeof x !== "object" || Array.isArray(x)) throw new Error("Send a JSON object.")
  return x as Record<string, unknown>
}

export async function route(
  r: Request,
  action: string,
  sameOrigin: boolean,
  stopping: boolean,
  make: (x: Record<string, unknown>) => Project | undefined,
): Promise<Response> {
  const me = session(r)
  if (!me) return wrong(401, "Sign in first.")
  if (!me.owner) return wrong(403, "Only the owner can do that.")
  if (r.method === "POST" && !sameOrigin) return wrong(403, "Wrong origin.")
  if (stopping) return wrong(503, "Ichor is restarting.")
  if (tooMany(`add ${me.id}`, 120)) return wrong(429, "That was too much at once. Wait a moment.")

  if (action === "repos" && (r.method === "GET" || r.method === "HEAD")) {
    return Response.json(await listRepos())
  }
  if (r.method !== "POST") return wrong(404, "Nothing here.")

  const x = await readJson(r)
  if (action === "look") {
    return Response.json(await lookRepo(x.text, { fresh: x.fresh === true }))
  }
  if (action === "branch") return checkBranch(x.url, x.branch)
  if (action === "see") {
    const res = await seeRepo(x.url, x.branch)
    if ("wrong" in res) return wrong(res.status, res.wrong)
    return Response.json(res)
  }
  if (action === "new") {
    const res = createWorkspace(x, make)
    if ("wrong" in res) return wrong(res.status, res.wrong)
    return Response.json(res)
  }
  return wrong(404, "Nothing here.")
}
