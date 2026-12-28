/**
 * The owner's view of the God's own folder: instructions, skills and delivered quest plans.
 * Supports listing, reading, editing, creating skills and workspace instructions, viewing history
 * with line changes, taking a save back, offline state, conflict notices, and live updates.
 * Presentational views are kept pure so they also render with react-dom/server in checks.
 */
import { Button, Tabs } from "./game/kit.tsx"
import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react"
import type { CommitEntry, HomeFile, HomeStatus, ReadResult } from "../home.ts"
import type { Project } from "../types.ts"
import folderCss from "./folder.css" with { type: "text" }
import { holds, onFolder, order, useLiveSlice } from "./live.ts"
import { GodFiles } from "./god-files.tsx"
import { Markdown } from "./markdown.tsx"
import { folderWorkspace, settingsReturn } from "./settings/origin.ts"
import { where } from "./where.ts"
import { clock, day, folderHref, go, Icon, parseRoute, short, Sure } from "./ui.tsx"

export const INSTRUCTIONS_LIMIT = 1_500
export const SEARCH_THRESHOLD = 6
export const PLANS_FOLD_PER_WORKSPACE = 5
export const PLANS_FOLD_TOTAL = 8

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const WS_INST_PATH = /^god\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/INSTRUCTIONS\.md$/
const SKILL_MD_PATH = /^skills\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/SKILL\.md$/
const PLAN_PATH = /^plans\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/([0-9]+)-([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\.md$/

// --- Pure helpers (safe for browser and SSR) ---

export function slugifyName(text: string, max = 48, fallback = ""): string {
  const s = text
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/g, "")
  return s || fallback
}

export function workspaceSlug(p: Project): string {
  return p.folder && SLUG.test(p.folder) ? p.folder : slugifyName(p.name, 48, "workspace")
}

export function workspaceLabel(slug: string, projects: Project[]): string {
  const hit = projects.find(p => p.folder === slug) ?? projects.find(p => slugifyName(p.name, 48, "workspace") === slug)
  return hit ? hit.name : slug
}

export function isInstructionsPath(path: string): boolean {
  return path === "god/INSTRUCTIONS.md" || WS_INST_PATH.test(path)
}

export function isSkillPath(path: string): boolean {
  return SKILL_MD_PATH.test(path)
}

export function isWritablePath(path: string): boolean {
  return path === "god/INSTRUCTIONS.md" || WS_INST_PATH.test(path) || SKILL_MD_PATH.test(path) || PLAN_PATH.test(path)
}

function unquoteYaml(raw: string): string {
  const s = raw.trim()
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(["\\ntr])/g, (_, c) => c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "\r" : c)
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replaceAll("''", "'")
  }
  return s
}

/** Parses SKILL.md front matter so readers see name and description instead of raw YAML lines. */
export function parseSkillDoc(text: string): { name: string; description: string; body: string } | undefined {
  const norm = text.replace(/\r\n/g, "\n")
  if (!norm.startsWith("---\n")) return undefined
  const rest = norm.slice(4)
  const endIdx = rest.search(/^---[ \t]*(?:\n|$)/m)
  if (endIdx < 0) return undefined
  const front = rest.slice(0, endIdx).replace(/\n$/, "")
  const body = rest.slice(endIdx).replace(/^---[ \t]*\n?/, "")
  const lines = front ? front.split("\n") : []
  let name = ""
  let description = ""
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.trim() || /^\s*#/.test(line)) continue
    const km = /^([A-Za-z0-9_-]+):(.*)$/.exec(line)
    if (!km) continue
    const key = km[1]!, valRaw = km[2]!.trim()
    let val = ""
    if (valRaw === "|" || valRaw === "|-" || valRaw === ">" || valRaw === ">-") {
      const valLines: string[] = []
      while (i + 1 < lines.length && (/^[ \t]+/.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) {
        i++
        valLines.push(lines[i]!.replace(/^[ \t]{1,4}/, ""))
      }
      val = valRaw.startsWith(">") ? valLines.join(" ").replace(/\s+/g, " ").trim() : valLines.join("\n").trim()
    } else if (valRaw === "") {
      while (i + 1 < lines.length && (/^[ \t]+/.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) i++
    } else {
      val = unquoteYaml(valRaw)
    }
    if (key === "name") name = val.trim()
    else if (key === "description") description = val.trim()
  }
  if (!name && !description) return undefined
  return { name, description, body }
}

function yamlScalar(value: string): string {
  const clean = value.replace(/\r\n/g, "\n").trim()
  if (!clean) return '""'
  if (/[\n:#"'{}[\],&*!?|>%@`]|^\s|\s$/.test(clean)) {
    return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`
  }
  return clean
}

/** Builds a valid SKILL.md document with front matter from name, description and body text. */
export function formatSkillDoc(name: string, description: string, body: string): string {
  const slug = slugifyName(name, 64)
  const trimmedBody = body.replace(/\r\n/g, "\n").replace(/^\n+/, "").trimEnd()
  return `---\nname: ${slug}\ndescription: ${yamlScalar(description)}\n---\n\n${trimmedBody ? `${trimmedBody}\n` : ""}`
}

export function parsePlanPath(path: string): { workspace: string; n: number; title: string } | undefined {
  const m = PLAN_PATH.exec(path)
  if (!m) return undefined
  const n = Number(m[2])
  const words = m[3]!.replace(/-/g, " ")
  const title = words ? words[0]!.toUpperCase() + words.slice(1) : `Quest ${n}`
  return { workspace: m[1]!, n, title }
}

export type FileMeta = {
  title: string
  subtitle: string
  defaultWhy: string
  workspace?: string
}

export function describeFile(path: string, projects: Project[], info?: Pick<HomeFile, "name" | "description">): FileMeta {
  if (path === "god/INSTRUCTIONS.md") {
    return { title: "For all Gods", subtitle: "Instructions", defaultWhy: "Update instructions for all Gods" }
  }
  const wsMatch = WS_INST_PATH.exec(path)
  if (wsMatch) {
    const label = workspaceLabel(wsMatch[1]!, projects)
    return { title: label, subtitle: "Workspace instructions", defaultWhy: `Update instructions for ${label}`, workspace: label }
  }
  const skMatch = SKILL_MD_PATH.exec(path)
  if (skMatch) {
    const name = info?.name || skMatch[1]!
    return { title: name, subtitle: "Skill", defaultWhy: `Update skill ${name}` }
  }
  const plan = parsePlanPath(path)
  if (plan) {
    const ws = workspaceLabel(plan.workspace, projects)
    return { title: `Quest ${plan.n}: ${plan.title}`, subtitle: `Plan · ${ws}`, defaultWhy: `Update plan for quest ${plan.n}`, workspace: ws }
  }
  const parts = path.split("/")
  if (parts[0] === "skills" && parts.length >= 3) {
    return { title: parts.slice(2).join("/"), subtitle: `Skill file · ${parts[1]}`, defaultWhy: "Update skill file" }
  }
  return { title: path, subtitle: "File", defaultWhy: "Update file" }
}

export type DiffLine = { kind: "same" | "add" | "del"; line: string }

/** Computes line-by-line additions and removals between two versions of a text file. */
export function diffLines(before: string, after: string): { lines: DiffLine[]; added: number; removed: number } {
  const a = before === "" ? [] : before.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")
  const b = after === "" ? [] : after.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")

  if (!a.length && !b.length) return { lines: [], added: 0, removed: 0 }
  if (!a.length) return { lines: b.map(line => ({ kind: "add", line })), added: b.length, removed: 0 }
  if (!b.length) return { lines: a.map(line => ({ kind: "del", line })), added: 0, removed: a.length }

  // Strip common prefix and suffix to keep the DP small and fast.
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let endA = a.length - 1
  let endB = b.length - 1
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB-- }

  const midA = a.slice(start, endA + 1)
  const midB = b.slice(start, endB + 1)

  const lines: DiffLine[] = []
  for (let i = 0; i < start; i++) lines.push({ kind: "same", line: a[i]! })

  if (midA.length * midB.length <= 200_000) {
    const m = midA.length, n = midB.length
    const dp = new Uint32Array((m + 1) * (n + 1))
    const idx = (i: number, j: number) => i * (n + 1) + j
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) dp[idx(i, j)] = dp[idx(i + 1, j + 1)]! + 1
        else dp[idx(i, j)] = Math.max(dp[idx(i + 1, j)]!, dp[idx(i, j + 1)]!)
      }
    }
    let i = 0, j = 0
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        lines.push({ kind: "same", line: midA[i]! })
        i++; j++
      } else if (dp[idx(i + 1, j)]! >= dp[idx(i, j + 1)]!) {
        lines.push({ kind: "del", line: midA[i]! })
        i++
      } else {
        lines.push({ kind: "add", line: midB[j]! })
        j++
      }
    }
    while (i < m) lines.push({ kind: "del", line: midA[i++]! })
    while (j < n) lines.push({ kind: "add", line: midB[j++]! })
  } else {
    for (const line of midA) lines.push({ kind: "del", line })
    for (const line of midB) lines.push({ kind: "add", line })
  }

  for (let i = endA + 1; i < a.length; i++) lines.push({ kind: "same", line: a[i]! })
  let added = 0, removed = 0
  for (const x of lines) {
    if (x.kind === "add") added++
    else if (x.kind === "del") removed++
  }
  return { lines, added, removed }
}

export type PlanGroup = {
  slug: string
  workspace: string
  files: HomeFile[]
  folded: boolean
}

export type GroupedFiles = {
  instructions: HomeFile[]
  skills: HomeFile[]
  skillExtras: Map<string, HomeFile[]>
  plans: PlanGroup[]
  totalShown: number
}

/** Groups folder files into Instructions, Skills, and Plans (by workspace, newest first, folded when many). */
export function groupFiles(files: HomeFile[], projects: Project[], filter: string): GroupedFiles {
  const q = filter.trim().toLowerCase()
  const matches = (f: HomeFile) => {
    if (!q) return true
    const meta = describeFile(f.path, projects, f)
    return meta.title.toLowerCase().includes(q)
      || (meta.workspace?.toLowerCase().includes(q) ?? false)
      || (f.name?.toLowerCase().includes(q) ?? false)
      || f.path.toLowerCase().includes(q)
  }

  const instructions: HomeFile[] = []
  const skills: HomeFile[] = []
  const skillExtras = new Map<string, HomeFile[]>()
  const plansByWs = new Map<string, HomeFile[]>()

  for (const f of files) {
    if (!matches(f)) continue
    if (f.kind === "instructions") {
      instructions.push(f)
    } else if (f.kind === "skill") {
      skills.push(f)
    } else if (f.kind === "skill-file") {
      const slug = f.path.split("/")[1] ?? ""
      const list = skillExtras.get(slug) ?? []
      list.push(f)
      skillExtras.set(slug, list)
    } else if (f.kind === "plan") {
      const parsed = parsePlanPath(f.path)
      const slug = parsed?.workspace ?? (f.path.split("/")[1] ?? "other")
      const list = plansByWs.get(slug) ?? []
      list.push(f)
      plansByWs.set(slug, list)
    }
  }

  // Instructions: For all Gods first, then each workspace by its display name.
  instructions.sort((a, b) => {
    if (a.path === "god/INSTRUCTIONS.md") return -1
    if (b.path === "god/INSTRUCTIONS.md") return 1
    const la = describeFile(a.path, projects).title
    const lb = describeFile(b.path, projects).title
    return la.localeCompare(lb) || a.path.localeCompare(b.path)
  })

  // Skills: alphabetical by name.
  skills.sort((a, b) => {
    const na = a.name || describeFile(a.path, projects).title
    const nb = b.name || describeFile(b.path, projects).title
    return na.localeCompare(nb) || a.path.localeCompare(b.path)
  })

  // Plans: grouped by workspace display name, newest first inside each workspace.
  const totalPlans = [...plansByWs.values()].reduce((s, list) => s + list.length, 0)
  const plans: PlanGroup[] = [...plansByWs.entries()]
    .map(([slug, list]) => {
      const sorted = [...list].sort((a, b) => {
        const atDiff = (b.at ?? 0) - (a.at ?? 0)
        if (atDiff !== 0) return atDiff
        const na = parsePlanPath(a.path)?.n ?? 0
        const nb = parsePlanPath(b.path)?.n ?? 0
        if (nb !== na) return nb - na
        return b.path.localeCompare(a.path)
      })
      const folded = !q && (sorted.length > PLANS_FOLD_PER_WORKSPACE || totalPlans > PLANS_FOLD_TOTAL)
      return { slug, workspace: workspaceLabel(slug, projects), files: sorted, folded }
    })
    .sort((a, b) => a.workspace.localeCompare(b.workspace) || a.slug.localeCompare(b.slug))

  const totalShown = instructions.length + skills.length + totalPlans
  return { instructions, skills, skillExtras, plans, totalShown }
}

function fmtWhen(at: number): string {
  return `${day(at)}, ${clock(at)}`
}

/** Strips internal short hashes from take-back commit subjects so no hash appears in visible text. */
export function displayWhy(why: string): string {
  return why.replace(/^Take back [0-9a-f]{7,40}:\s*/i, "Take back: ")
}

// --- Draft persistence in localStorage ---

type SavedDraft = { text: string; why: string; base?: string; baseText?: string; at: number }
type NewSkillDraft = { name: string; description: string; body: string; why: string; at: number }
type NewWsDraft = { workspace: string; text: string; why: string; at: number }

const draftKey = (path: string) => `ichor.folder.draft:${path}`

function readStorage<T>(key: string): T | undefined {
  try {
    if (typeof localStorage === "undefined") return undefined
    const raw = localStorage.getItem(key)
    return raw ? JSON.parse(raw) as T : undefined
  } catch {
    return undefined
  }
}

function writeStorage(key: string, val: unknown) {
  try {
    if (typeof localStorage === "undefined") return
    localStorage.setItem(key, JSON.stringify(val))
  } catch {}
}

function clearStorage(key: string) {
  try {
    if (typeof localStorage === "undefined") return
    localStorage.removeItem(key)
  } catch {}
}

// --- Presentational SSR-safe components ---

export function FolderStatusBanner({ status, loading, onRetry }: {
  status?: HomeStatus
  loading?: boolean
  onRetry?: () => void
}) {
  const waiting = status?.pending ?? 0
  const offlineLine = status?.state === "offline"
    ? waiting > 0
      ? `Saved here. It goes to GitHub as soon as it answers. ${waiting} ${waiting === 1 ? "change" : "changes"} waiting.`
      : "Saved here. It goes to GitHub as soon as it answers."
    : undefined

  return <>
    {offlineLine && <div className="folder-banner folder-banner-offline" role="status">
      <p>{offlineLine}</p>
      {onRetry && <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={onRetry}>Try now</Button>}
    </div>}
    {status?.state === "ok" && waiting > 0 && <div className="folder-banner" role="status">
      <p>Sending {waiting} waiting {waiting === 1 ? "change" : "changes"} to GitHub…</p>
    </div>}
    {!!status?.failed?.length && <div className="folder-banner folder-banner-alert" role="alert">
      <p>Some earlier changes could not be saved:</p>
      <ul className="folder-failed-list">
        {status.failed.slice(0, 3).map(f => <li key={f.id}><b>{f.why}</b> — {f.error}</li>)}
      </ul>
    </div>}
    {loading && <p className="folder-loading" role="status">Loading the folder…</p>}
  </>
}

export function InstructionsBudget({ length, combinedLength, otherLabel }: {
  length: number
  combinedLength?: number
  otherLabel?: string
}) {
  const over = length > INSTRUCTIONS_LIMIT
  const combinedOver = combinedLength !== undefined && combinedLength > INSTRUCTIONS_LIMIT
  const ratio = Math.min(1, length / INSTRUCTIONS_LIMIT)
  return <div className="folder-budget" data-over={(over || combinedOver) || undefined}>
    <div className="folder-budget-head">
      <span>{length.toLocaleString("en-US")} of {INSTRUCTIONS_LIMIT.toLocaleString("en-US")} characters read in one turn</span>
      {over && <span className="folder-budget-warn">Over the one-turn limit</span>}
    </div>
    <div
      className="folder-meter"
      role="meter"
      aria-label="Characters read in one turn"
      aria-valuenow={length}
      aria-valuemin={0}
      aria-valuemax={INSTRUCTIONS_LIMIT}
    >
      <i style={{ width: `${Math.round(ratio * 100)}%` }} data-over={over || undefined} />
    </div>
    {combinedLength !== undefined && otherLabel && <p className="folder-budget-note">
      Together with {otherLabel}: {combinedLength.toLocaleString("en-US")} of {INSTRUCTIONS_LIMIT.toLocaleString("en-US")} characters.
    </p>}
  </div>
}

function FileRow({ file, projects, showDescription }: {
  file: HomeFile
  projects: Project[]
  showDescription?: boolean
}) {
  const meta = describeFile(file.path, projects, file)
  const parts: string[] = []
  if (file.at) parts.push(short(file.at))
  if (file.who) parts.push(file.who)
  return <li>
    <a className="folder-row" href={folderHref(file.path)}>
      <div className="folder-row-head">
        <Icon name="file" size={16} />
        <b>{meta.title}</b>
        {file.pending && <span className="folder-pill">Waiting</span>}
        {file.at ? <time dateTime={new Date(file.at).toISOString()}>{short(file.at)}</time> : null}
      </div>
      {showDescription && file.description && <p className="folder-row-desc">{file.description}</p>}
      {(file.who || file.why) && <p className="folder-row-meta">
        {file.who && <span>{file.who}</span>}
        {file.who && file.why && <span aria-hidden="true">·</span>}
        {file.why && <span className="folder-row-why">{displayWhy(file.why)}</span>}
      </p>}
      {!file.who && !file.why && parts.length > 0 && <p className="folder-row-meta">{parts.join(" · ")}</p>}
    </a>
  </li>
}

export function FolderListView({
  status,
  files,
  projects,
  filter = "",
  onFilter,
  loading,
  onNewSkill,
  onNewWorkspaceInstructions,
  onRetry,
  canAddWorkspaceInstructions = true,
}: {
  status?: HomeStatus
  files: HomeFile[]
  projects: Project[]
  filter?: string
  onFilter?: (value: string) => void
  loading?: boolean
  onNewSkill?: () => void
  onNewWorkspaceInstructions?: () => void
  onRetry?: () => void
  canAddWorkspaceInstructions?: boolean
}) {
  const searchId = useId()
  const grouped = useMemo(() => groupFiles(files, projects, filter), [files, projects, filter])
  const showSearch = files.length >= SEARCH_THRESHOLD || filter.length > 0

  if (status?.state === "off") {
    return <div className="folder-empty">
      <h2>God's folder is turned off</h2>
      <p>Set the folder address in Settings so the God can keep its instructions, skills and delivered quest plans.</p>
      <a className="button go" href="#settings">Open Settings</a>
    </div>
  }

  return <div className="folder-list-wrap">
    <FolderStatusBanner status={status} loading={loading} onRetry={onRetry} />

    <div className="folder-toolbar">
      <div className="orders">
        {onNewSkill && <Button kind="main" type="button" className="go" onClick={onNewSkill}><Icon name="plus" size={15} />New skill</Button>}
        {onNewWorkspaceInstructions && canAddWorkspaceInstructions && <Button feelKind={false} type="button" onClick={onNewWorkspaceInstructions}><Icon name="plus" size={15} />New workspace instructions</Button>}
      </div>
      {showSearch && <div className="folder-search">
        <label htmlFor={searchId} className="sr-only">Filter files by name</label>
        <input
          id={searchId}
          type="search"
          value={filter}
          placeholder="Filter by name"
          aria-label="Filter files by name"
          onChange={e => onFilter?.(e.target.value)}
        />
      </div>}
    </div>

    {!loading && files.length === 0 && <div className="folder-empty">
      <h2>Nothing in the folder yet</h2>
      <p>Instructions, skills and delivered quest plans appear here once they are saved.</p>
    </div>}

    {files.length > 0 && grouped.totalShown === 0 && <div className="folder-empty">
      <h2>No matching files</h2>
      <p>Nothing in the folder matches “{filter}”.</p>
    </div>}

    {grouped.instructions.length > 0 && <section className="folder-group" aria-labelledby="fg-instructions">
      <div className="folder-group-head">
        <h2 id="fg-instructions">Instructions</h2>
        <span>{grouped.instructions.length}</span>
      </div>
      <ul className="folder-rows">
        {grouped.instructions.map(f => <FileRow key={f.path} file={f} projects={projects} />)}
      </ul>
    </section>}

    {grouped.skills.length > 0 && <section className="folder-group" aria-labelledby="fg-skills">
      <div className="folder-group-head">
        <h2 id="fg-skills">Skills</h2>
        <span>{grouped.skills.length}</span>
      </div>
      <ul className="folder-rows">
        {grouped.skills.map(f => <FileRow key={f.path} file={f} projects={projects} showDescription />)}
      </ul>
    </section>}

    {grouped.plans.length > 0 && <section className="folder-group" aria-labelledby="fg-plans">
      <div className="folder-group-head">
        <h2 id="fg-plans">Plans</h2>
        <span>{grouped.plans.reduce((s, g) => s + g.files.length, 0)}</span>
      </div>
      <div className="folder-plan-groups">
        {grouped.plans.map(g => g.folded ? <details key={g.slug} className="folder-fold">
          <summary>
            <b>{g.workspace}</b>
            <span>{g.files.length} {g.files.length === 1 ? "plan" : "plans"}</span>
          </summary>
          <ul className="folder-rows">
            {g.files.map(f => <FileRow key={f.path} file={f} projects={projects} />)}
          </ul>
        </details> : <div key={g.slug} className="folder-plan-ws">
          <h3>{g.workspace}</h3>
          <ul className="folder-rows">
            {g.files.map(f => <FileRow key={f.path} file={f} projects={projects} />)}
          </ul>
        </div>)}
      </div>
    </section>}
  </div>
}

export function FileContentView({ path, text }: { path: string; text: string }) {
  const skill = isSkillPath(path) ? parseSkillDoc(text) : undefined
  if (skill) {
    return <div className="folder-skill-doc">
      <dl className="folder-skill-meta">
        <div>
          <dt>Name</dt>
          <dd>{skill.name}</dd>
        </div>
        {skill.description && <div>
          <dt>Description</dt>
          <dd>{skill.description}</dd>
        </div>}
      </dl>
      {skill.body.trim() ? <div className="folder-markdown"><Markdown text={skill.body} /></div>
        : <p className="dim">No instructions written in this skill yet.</p>}
    </div>
  }
  if (!text.trim()) return <p className="dim">This file is empty.</p>
  return <div className="folder-markdown"><Markdown text={text} /></div>
}

export function DiffView({ before, after, removed }: { before: string; after: string; removed?: boolean }) {
  const { lines, added, removed: dels } = useMemo(() => diffLines(before, after), [before, after])
  const summary = removed
    ? `File removed (${dels} ${dels === 1 ? "line" : "lines"} removed)`
    : before === "" && added > 0
      ? `File created (${added} ${added === 1 ? "line" : "lines"} added)`
      : added === 0 && dels === 0
        ? "No line changes"
        : `${added} ${added === 1 ? "line" : "lines"} added, ${dels} ${dels === 1 ? "line" : "lines"} removed`

  return <div className="folder-diff-wrap">
    <p className="folder-diff-summary">{summary}</p>
    {lines.length > 0 && <ol className="folder-diff" aria-label="Changes in this save">
      {lines.map((l, i) => <li key={i} data-kind={l.kind}>
        <span className="folder-diff-mark" aria-hidden="true">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "}</span>
        {l.kind === "add" && <span className="sr-only">Added: </span>}
        {l.kind === "del" && <span className="sr-only">Removed: </span>}
        <code>{l.line || " "}</code>
      </li>)}
    </ol>}
  </div>
}

export function FileReadView({
  path,
  file,
  projects,
  loading,
  status,
  otherInstructionsLength,
  otherInstructionsLabel,
  onEdit,
  onHistory,
  onCreate,
  onRetry,
  notice,
}: {
  path: string
  file: ReadResult | null | undefined
  projects: Project[]
  loading?: boolean
  status?: HomeStatus
  otherInstructionsLength?: number
  otherInstructionsLabel?: string
  onEdit?: () => void
  onHistory?: () => void
  onCreate?: () => void
  onRetry?: () => void
  notice?: string
}) {
  const writable = isWritablePath(path)
  const isInst = isInstructionsPath(path)

  if (status?.state === "off") {
    return <div className="folder-empty">
      <h2>God's folder is turned off</h2>
      <p>Set the folder address in Settings so the God can keep its instructions, skills and delivered quest plans.</p>
      <a className="button go" href="#settings">Open Settings</a>
    </div>
  }

  return <div className="folder-read">
    <FolderStatusBanner status={status} loading={loading && file === undefined} onRetry={onRetry} />
    {notice && <p className="folder-note" role="status">{notice}</p>}

    {file === null && !loading && <div className="folder-empty">
      <h2>This file is not in the folder yet</h2>
      <p>You can go back to the list{writable ? ", or create it now." : "."}</p>
      <div className="orders">
        {writable && onCreate && <Button kind="main" type="button" className="go" onClick={onCreate}>Create this file</Button>}
        <a className="button" href="#folder">Back to God's folder</a>
      </div>
    </div>}

    {file && <>
      <div className="folder-file-bar">
        <span className="folder-path">{path}</span>
        <div className="orders">
          {writable && onEdit && <Button kind="main" type="button" className="go" onClick={onEdit}>Edit</Button>}
          {onHistory && <Button feelKind={false} type="button" onClick={onHistory}>History</Button>}
        </div>
      </div>

      {isInst && <InstructionsBudget
        length={file.text.length}
        combinedLength={otherInstructionsLength !== undefined ? file.text.length + otherInstructionsLength : undefined}
        otherLabel={otherInstructionsLabel}
      />}

      <article className="folder-card" aria-label={describeFile(path, projects).title}>
        <FileContentView path={path} text={file.text} />
      </article>
    </>}
  </div>
}

export function FileHistoryView({
  path,
  entries,
  loading,
  selectedCommit,
  selectedRead,
  selectedLoading,
  initialTab = "changes",
  onSelect,
  onTakeBack,
  takeBackBusy,
  takeBackError,
  takeBackNote,
  status,
  onRetry,
}: {
  path: string
  entries: CommitEntry[]
  loading?: boolean
  selectedCommit?: string
  selectedRead?: ReadResult | null
  selectedLoading?: boolean
  initialTab?: "changes" | "then"
  onSelect?: (commit: string) => void
  onTakeBack?: (commit: string) => void
  takeBackBusy?: boolean
  takeBackError?: string
  takeBackNote?: string
  status?: HomeStatus
  onRetry?: () => void
}) {
  const [tab, setTab] = useState<"changes" | "then">(initialTab)
  const offline = status?.state === "offline"

  return <div className="folder-history">
    <FolderStatusBanner status={status} loading={loading} onRetry={onRetry} />
    {takeBackNote && <p className="folder-note" role="status">{takeBackNote}</p>}
    {takeBackError && <div className="folder-banner folder-banner-alert" role="alert"><p>{takeBackError}</p></div>}

    {!loading && entries.length === 0 && <div className="folder-empty">
      <h2>No saved history yet</h2>
      <p>Saves for this file appear here once they reach GitHub.</p>
    </div>}

    {entries.length > 0 && <ol className="folder-hist-list">
      {entries.map(e => {
        const open = selectedCommit === e.commit
        return <li key={e.commit} className="folder-hist-item" data-open={open || undefined}>
          <button
            type="button"
            className="folder-hist-toggle"
            aria-expanded={open}
            onClick={() => onSelect?.(e.commit)}
          >
            <div className="folder-hist-main">
              <b>{displayWhy(e.why)}</b>
              <p className="folder-hist-meta">
                <span>{e.who}</span>
                <span aria-hidden="true">·</span>
                <time dateTime={new Date(e.at).toISOString()}>{fmtWhen(e.at)}</time>
              </p>
            </div>
            <Icon name="down" size={16} />
          </button>

          {open && <div className="folder-hist-detail">
            {selectedLoading && <p className="folder-loading" role="status">Loading that version…</p>}
            {!selectedLoading && selectedRead && <>
              <div className="folder-hist-bar">
                <Tabs className="folder-seg-tabs" label="Version view" value={tab}
                  items={[{ id: "changes", label: "What changed" }, { id: "then", label: "File then" }]}
                  onChange={id => setTab(id === "then" ? "then" : "changes")} />
                {onTakeBack && <Sure
                  className="quiet folder-takeback"
                  ask="Take back this save?"
                  onYes={() => onTakeBack(e.commit)}
                >
                  {takeBackBusy ? "Taking back…" : "Take back"}
                </Sure>}
              </div>
              {offline && <p className="dim">Taking a save back needs GitHub to answer.</p>}

              {tab === "changes"
                ? <DiffView before={selectedRead.prevText ?? ""} after={selectedRead.text} removed={selectedRead.removed} />
                : selectedRead.removed
                  ? <p className="dim">This file was removed in this save.</p>
                  : <div className="folder-then-card"><FileContentView path={path} text={selectedRead.text} /></div>}
            </>}
            {!selectedLoading && selectedRead === null && <p className="dim">Could not read that earlier version.</p>}
          </div>}
        </li>
      })}
    </ol>}
  </div>
}

// --- Live stateful FolderPage ---

export function FolderPage({ path }: { path: string }) {
  return path === "local" || path.startsWith("local/")
    ? <LocalGodFolder id={path.slice(6)} />
    : <SharedFolderPage path={path} />
}

function FolderBack() {
  const back = settingsReturn("folder")
  const label = back ? "Back to Settings" : "Back to the menu"
  return <button type="button" className={back ? "icon-button back always" : "icon-button back"} aria-label={label} title={label} onClick={() => go(back ?? "menu")}>
    <Icon name="back" />
  </button>
}

function LocalGodFolder({ id }: { id: string }) {
  const { all, connected } = useLiveSlice(s => ({ all: s.project, connected: s.state === "open" }))
  const projects = all.filter(p => !p.archived).sort((a, b) => a.name.localeCompare(b.name))
  const selected = id || folderWorkspace()
  const project = selected === undefined ? projects[0] : projects.find(p => p.id === selected)
  return <>
    <header className="bar-top">
      <FolderBack />
      <h1>God’s files</h1>
      <a className="button" href="#folder">Shared library</a>
    </header>
    <div className="page">
      {project ? <GodFiles project={project} projects={projects} connected={connected}
        onProject={next => go(`folder/local/${next}`, true)} />
        : <p>{projects.length ? "That God is unavailable." : "Add a workspace to open its files."}</p>}
    </div>
  </>
}

function SharedFolderPage({ path }: { path: string }) {
  const { project: projects, home, hellos } = useLiveSlice(s => ({
    project: s.project,
    home: s.home,
    hellos: s.hellos,
  }))
  const isList = !path

  const askRef = useRef(1)
  const nextAsk = () => ++askRef.current

  // List state
  const [files, setFiles] = useState<HomeFile[]>([])
  const [listLoading, setListLoading] = useState(() => isList && home?.state !== "off")
  const [filter, setFilter] = useState("")
  const [creating, setCreating] = useState<undefined | "skill" | "ws-inst">()

  // File read / edit / history state
  const [file, setFile] = useState<ReadResult | null | undefined>(undefined)
  const [fileLoading, setFileLoading] = useState(() => !isList && home?.state !== "off")
  const [mode, setMode] = useState<"read" | "edit" | "history">("read")
  const [generalLength, setGeneralLength] = useState<number | undefined>(undefined)

  // Editor state
  const [editPath, setEditPath] = useState("")
  const [draftText, setDraftText] = useState("")
  const [draftWhy, setDraftWhy] = useState("")
  const [editBaseVersion, setEditBaseVersion] = useState<string | undefined>(undefined)
  const [editBaseText, setEditBaseText] = useState<string>("")
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState("")
  const [saveNotice, setSaveNotice] = useState("")
  const [restoredDraft, setRestoredDraft] = useState(false)
  const [conflict, setConflict] = useState<ReadResult | undefined>(undefined)
  const [showNewer, setShowNewer] = useState(false)
  const editor = useRef<HTMLFormElement>(null)

  useEffect(() => {
    const form = editor.current
    const page = form?.closest<HTMLElement>(".page")
    if (!form || !page) return
    const viewport = window.visualViewport
    const fit = () => {
      if (!window.matchMedia("(max-width: 759px)").matches) return
      const box = page.getBoundingClientRect()
      const offset = viewport?.offsetTop ?? 0
      const top = Math.max(box.top, offset)
      const bottom = Math.min(box.bottom, window.innerHeight, offset + (viewport?.height ?? window.innerHeight))
      if (bottom <= top) return
      form.style.setProperty("--editor-space", `${bottom - top}px`)
      form.style.setProperty("--editor-above", `${top - box.top}px`)
      form.style.setProperty("--editor-below", `${box.bottom - bottom}px`)

      // Move only the outer page, leaving the text selection and its own scroll alone.
      const field = document.activeElement
      if (!field || !form.contains(field)) return
      const rect = field.getBoundingClientRect()
      if (rect.top < top + 4) page.scrollTop += rect.top - top - 4
      else if (rect.bottom > bottom - 4) page.scrollTop += rect.bottom - bottom + 4
    }
    fit()
    form.addEventListener("focusin", fit)
    window.addEventListener("resize", fit)
    viewport?.addEventListener("resize", fit)
    viewport?.addEventListener("scroll", fit)
    const size = new ResizeObserver(fit)
    size.observe(page)
    return () => {
      form.removeEventListener("focusin", fit)
      window.removeEventListener("resize", fit)
      viewport?.removeEventListener("resize", fit)
      viewport?.removeEventListener("scroll", fit)
      size.disconnect()
    }
  }, [mode, path, creating])

  // New skill form state
  const [skillName, setSkillName] = useState("")
  const [skillDesc, setSkillDesc] = useState("")
  const [skillBody, setSkillBody] = useState("")
  const [skillWhy, setSkillWhy] = useState("")
  const [createError, setCreateError] = useState("")

  const focusOnOpen = typeof window !== "undefined" && window.matchMedia("(min-width: 760px)").matches

  // New workspace instructions form state
  const [wsTarget, setWsTarget] = useState("")
  const [wsText, setWsText] = useState("")
  const [wsWhy, setWsWhy] = useState("")

  // History state
  const [historyEntries, setHistoryEntries] = useState<CommitEntry[]>([])
  const [historyLoading, setHistoryLoading] = useState(false)
  const [selectedCommit, setSelectedCommit] = useState<string | undefined>(undefined)
  const [selectedRead, setSelectedRead] = useState<ReadResult | null | undefined>(undefined)
  const [selectedLoading, setSelectedLoading] = useState(false)
  const [takeBackBusy, setTakeBackBusy] = useState(false)
  const [takeBackError, setTakeBackError] = useState("")
  const [takeBackNote, setTakeBackNote] = useState("")

  // Track latest request IDs so stale responses are ignored.
  const listAskRef = useRef(0)
  const readAskRef = useRef(0)
  const generalAskRef = useRef(0)
  const conflictCheckAskRef = useRef(0)
  const saveAskRef = useRef(0)
  const savingRef = useRef(false)
  const savingTextRef = useRef<string | undefined>(undefined)
  const createAskRef = useRef(0)
  const histAskRef = useRef(0)
  const verAskRef = useRef(0)
  const takeBackAskRef = useRef(0)
  const createTargetPathRef = useRef("")
  const creatingRef = useRef<undefined | "skill" | "ws-inst">(undefined)
  creatingRef.current = creating
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      createAskRef.current = 0
    }
  }, [])

  // Hold app auto-reload while the owner has unsaved edits in the editor.
  const hasUnsavedRef = useRef(false)
  hasUnsavedRef.current = (mode === "edit" && draftText !== editBaseText)
    || (creating === "skill" && !!(skillName || skillDesc || skillBody))
    || (creating === "ws-inst" && !!wsText)
  useEffect(() => {
    const check = () => hasUnsavedRef.current
    holds.add(check)
    return () => { holds.delete(check) }
  }, [])

  // Request helpers
  const fetchList = (quiet = false) => {
    if (home?.state === "off") { setListLoading(false); return }
    const ask = nextAsk()
    listAskRef.current = ask
    if (!quiet) setListLoading(true)
    if (!order("home.list", { ask })) setListLoading(false)
  }

  const fetchFile = (target: string, quiet = false) => {
    if (home?.state === "off") { setFileLoading(false); return }
    const ask = nextAsk()
    readAskRef.current = ask
    if (!quiet) setFileLoading(true)
    if (!order("home.read", { ask, path: target })) setFileLoading(false)
  }

  const fetchGeneralForBudget = () => {
    if (home?.state === "off") return
    const ask = nextAsk()
    generalAskRef.current = ask
    order("home.read", { ask, path: "god/INSTRUCTIONS.md" })
  }

  const fetchHistory = (target: string) => {
    if (home?.state === "off") return
    const ask = nextAsk()
    histAskRef.current = ask
    setHistoryLoading(true)
    if (!order("home.history", { ask, path: target })) setHistoryLoading(false)
  }

  // Reset per-route state when navigating between #folder and #folder/<path>.
  useEffect(() => {
    setSaveError("")
    setSaveNotice("")
    setCreateError("")
    setConflict(undefined)
    setShowNewer(false)
    setRestoredDraft(false)
    setTakeBackError("")
    setTakeBackNote("")
    setSelectedCommit(undefined)
    setSelectedRead(undefined)
    setHistoryEntries([])
    setEditPath("")
    saveAskRef.current = 0
    savingRef.current = false
    savingTextRef.current = undefined
    setSaving(false)
    createAskRef.current = 0
    if (isList) {
      setMode("read")
      setFile(undefined)
      setGeneralLength(undefined)
      fetchList()
    } else {
      setCreating(undefined)
      setMode("read")
      setFile(undefined)
      fetchFile(path)
      if (WS_INST_PATH.test(path)) fetchGeneralForBudget()
      else setGeneralLength(undefined)
    }
  }, [path, hellos, home?.state === "off"])

  // Restore draft for new skill or new workspace instructions when opening those forms.
  useEffect(() => {
    if (creating === "skill") {
      const saved = readStorage<NewSkillDraft>(draftKey("__new_skill__"))
      setSkillName(saved?.name ?? "")
      setSkillDesc(saved?.description ?? "")
      setSkillBody(saved?.body ?? "")
      setSkillWhy(saved?.why ?? "")
      setCreateError("")
    } else if (creating === "ws-inst") {
      const saved = readStorage<NewWsDraft>(draftKey("__new_ws_inst__"))
      const existingWs = new Set(files.map(f => WS_INST_PATH.exec(f.path)?.[1]).filter(Boolean))
      const available = projects.filter(p => !p.archived && !existingWs.has(workspaceSlug(p)))
      const firstSlug = available[0] ? workspaceSlug(available[0]) : (projects[0] ? workspaceSlug(projects[0]) : "")
      const chosen = saved?.workspace || firstSlug
      setWsTarget(chosen)
      setWsText(saved?.text ?? "")
      setWsWhy(saved?.why ?? (chosen ? `Add instructions for ${workspaceLabel(chosen, projects)}` : "Add workspace instructions"))
      setCreateError("")
      fetchGeneralForBudget()
    }
  }, [creating])

  // Persist new-skill / new-ws-inst drafts while typing.
  useEffect(() => {
    if (creating !== "skill") return
    if (skillName || skillDesc || skillBody) {
      writeStorage(draftKey("__new_skill__"), { name: skillName, description: skillDesc, body: skillBody, why: skillWhy, at: Date.now() })
    }
  }, [creating, skillName, skillDesc, skillBody, skillWhy])

  useEffect(() => {
    if (creating !== "ws-inst") return
    if (wsText) {
      writeStorage(draftKey("__new_ws_inst__"), { workspace: wsTarget, text: wsText, why: wsWhy, at: Date.now() })
    }
  }, [creating, wsTarget, wsText, wsWhy])

  // Persist file-edit draft on every change, strictly tied to the path it was typed for.
  useEffect(() => {
    if (mode !== "edit" || !path || editPath !== path) return
    if (draftText !== editBaseText) {
      writeStorage(draftKey(path), { text: draftText, why: draftWhy, base: editBaseVersion, baseText: editBaseText, at: Date.now() } satisfies SavedDraft)
    } else {
      clearStorage(draftKey(path))
    }
  }, [mode, path, editPath, draftText, draftWhy, editBaseVersion, editBaseText])

  // Live updates: refresh automatically when the God or another server changes the folder, without overwriting active edits.
  const prevHomeSigRef = useRef("")
  useEffect(() => {
    if (!home || home.state === "off") return
    const sig = `${home.state}|${home.head ?? ""}|${home.rev ?? 0}|${home.pending}`
    if (!prevHomeSigRef.current) {
      prevHomeSigRef.current = sig
      return
    }
    if (sig === prevHomeSigRef.current) return
    prevHomeSigRef.current = sig

    if (isList) {
      fetchList(true)
    } else if (mode === "edit") {
      // Never overwrite what is being typed, and do not trigger a conflict check while our own save is in flight
      // (strict save already reports any real change by another writer).
      if (!savingRef.current) {
        const ask = nextAsk()
        conflictCheckAskRef.current = ask
        order("home.read", { ask, path })
      }
    } else {
      fetchFile(path, true)
      if (mode === "history") fetchHistory(path)
      if (WS_INST_PATH.test(path)) fetchGeneralForBudget()
    }
  }, [home?.state, home?.head, home?.rev, home?.pending, isList, path, mode])

  // Handle all folder socket replies.
  useEffect(() => {
    return onFolder(reply => {
      if (reply.homeFiles && reply.ask === listAskRef.current) {
        setFiles(reply.homeFiles)
        setListLoading(false)
      }

      if ("homeFile" in reply) {
        if (reply.ask === generalAskRef.current) {
          setGeneralLength(reply.homeFile ? reply.homeFile.text.length : 0)
        } else if (reply.ask === conflictCheckAskRef.current) {
          if (!savingRef.current) {
            const latest = reply.homeFile
            if (latest && latest.path === path) {
              if (latest.text !== editBaseText && latest.text !== savingTextRef.current) {
                setConflict(latest)
              } else {
                setConflict(undefined)
                if (latest.version && latest.version !== "pending" && latest.version !== editBaseVersion) {
                  setEditBaseVersion(latest.version)
                }
              }
            } else if (latest === null && editBaseText !== "") {
              setConflict({ path, text: "", removed: true })
            }
          }
        } else if (reply.ask === verAskRef.current) {
          setSelectedRead(reply.homeFile ?? null)
          setSelectedLoading(false)
        } else if (reply.ask === readAskRef.current) {
          const got = reply.homeFile ?? null
          setFile(got)
          setFileLoading(false)
          // Check for a recovered unsaved draft from before an accidental reload.
          if (got && mode === "read" && isWritablePath(path)) {
            const saved = readStorage<SavedDraft>(draftKey(path))
            if (saved && saved.text !== got.text) {
              const meta = describeFile(path, projects)
              const gotVer = got.version && got.version !== "pending" ? got.version : undefined
              const fileChanged = saved.baseText !== undefined
                ? saved.baseText !== got.text
                : !!(saved.base && gotVer && saved.base !== gotVer)
              setEditPath(path)
              setDraftText(saved.text)
              setDraftWhy(saved.why || meta.defaultWhy)
              setEditBaseVersion(fileChanged ? (saved.base !== undefined ? saved.base : gotVer) : (gotVer ?? saved.base))
              setEditBaseText(got.text)
              setRestoredDraft(true)
              if (fileChanged) setConflict(got)
              setMode("edit")
            }
          }
        }
      }

      if (reply.homeHistory && reply.ask === histAskRef.current) {
        setHistoryEntries(reply.homeHistory)
        setHistoryLoading(false)
      }

      if (reply.homeSaved) {
        const res = reply.homeSaved
        if (reply.ask === saveAskRef.current) {
          savingRef.current = false
          savingTextRef.current = undefined
          setSaving(false)
          if (res.ok) {
            clearStorage(draftKey(path))
            setRestoredDraft(false)
            setConflict(undefined)
            setShowNewer(false)
            setSaveError("")
            const nextVersion = res.commit || (res.queued ? "pending" : editBaseVersion)
            setFile({ path, text: draftText, version: nextVersion })
            setEditBaseText(draftText)
            setEditBaseVersion(res.commit ?? "")
            setEditPath("")
            setSaveNotice(res.queued ? "" : "Saved.")
            setMode("read")
            fetchFile(path, true)
          } else if (res.conflict && res.latest) {
            setConflict(res.latest)
            setSaveError("")
          } else {
            setSaveError(res.error)
          }
        } else if (reply.ask === createAskRef.current) {
          setSaving(false)
          if (res.ok) {
            clearStorage(draftKey("__new_skill__"))
            clearStorage(draftKey("__new_ws_inst__"))
            setCreateError("")
            const createdPath = createTargetPathRef.current
            const stillOnCreate = mountedRef.current && isList && !!creatingRef.current && (() => {
              const cur = parseRoute(where())
              return cur.at === "folder" && !cur.id
            })()
            setCreating(undefined)
            if (stillOnCreate) {
              if (createdPath) go(`folder/${encodeURIComponent(createdPath)}`)
              else fetchList()
            }
          } else {
            setCreateError(res.error)
          }
        }
      }

      if (reply.homeTakeBack && reply.ask === takeBackAskRef.current) {
        setTakeBackBusy(false)
        if (reply.homeTakeBack.ok) {
          setTakeBackError("")
          setTakeBackNote("Taken back. This appears as a new entry in history.")
          setSelectedCommit(undefined)
          setSelectedRead(undefined)
          fetchHistory(path)
          fetchFile(path, true)
        } else {
          setTakeBackNote("")
          setTakeBackError(reply.homeTakeBack.error)
        }
      }
    })
  }, [path, mode, draftText, editBaseText, editBaseVersion, projects])

  // Actions
  const startEdit = (initialText?: string) => {
    const meta = describeFile(path, projects)
    const creatingNew = initialText !== undefined && !file
    const curText = initialText ?? file?.text ?? ""
    const curVer = creatingNew ? "" : (file?.version && file.version !== "pending" ? file.version : undefined)
    const saved = readStorage<SavedDraft>(draftKey(path))
    if (saved && saved.text !== curText) {
      setDraftText(saved.text)
      setDraftWhy(saved.why || meta.defaultWhy)
      setRestoredDraft(true)
    } else {
      setDraftText(curText)
      setDraftWhy(meta.defaultWhy)
      setRestoredDraft(false)
    }
    setEditPath(path)
    setEditBaseVersion(curVer)
    setEditBaseText(curText)
    setSaveError("")
    setSaveNotice("")
    setConflict(undefined)
    setShowNewer(false)
    setMode("edit")
  }

  const cancelEdit = () => {
    clearStorage(draftKey(path))
    saveAskRef.current = 0
    savingRef.current = false
    savingTextRef.current = undefined
    setSaving(false)
    setEditPath("")
    setRestoredDraft(false)
    setConflict(undefined)
    setShowNewer(false)
    setSaveError("")
    setMode("read")
  }

  const submitEdit = (e: FormEvent, baseOverride?: string) => {
    e.preventDefault()
    if (saving || savingRef.current) return
    const meta = describeFile(path, projects)
    const why = draftWhy.trim() || meta.defaultWhy
    const ask = nextAsk()
    saveAskRef.current = ask
    savingRef.current = true
    savingTextRef.current = draftText
    conflictCheckAskRef.current = 0
    setSaving(true)
    setSaveError("")
    const base = baseOverride !== undefined ? baseOverride : editBaseVersion
    const sent = order("home.save", {
      ask,
      ops: [{ op: "write", path, text: draftText, ...(base !== undefined ? { base } : {}) }],
      why,
      strict: true,
    })
    if (!sent) {
      savingRef.current = false
      savingTextRef.current = undefined
      setSaving(false)
    }
  }

  const submitNewSkill = (e: FormEvent) => {
    e.preventDefault()
    if (saving) return
    const slug = slugifyName(skillName, 64)
    if (!slug || !SLUG.test(slug)) {
      setCreateError("Give the skill a short name with letters or numbers.")
      return
    }
    const desc = skillDesc.trim()
    if (!desc) {
      setCreateError("Write a short description of when to use this skill.")
      return
    }
    const targetPath = `skills/${slug}/SKILL.md`
    const fullText = formatSkillDoc(slug, desc, skillBody)
    const why = skillWhy.trim() || `Add skill ${slug}`
    const ask = nextAsk()
    createAskRef.current = ask
    createTargetPathRef.current = targetPath
    setSaving(true)
    setCreateError("")
    const sent = order("home.save", {
      ask,
      ops: [{ op: "write", path: targetPath, text: fullText, base: "" }],
      why,
      strict: true,
    })
    if (!sent) setSaving(false)
    else {
      // Clear the new-skill draft on server success even if the owner navigated away before the reply.
      const off = onFolder(r => {
        if (r.homeSaved && r.ask === ask) {
          off()
          if (r.homeSaved.ok) clearStorage(draftKey("__new_skill__"))
        }
      })
    }
  }

  const submitNewWsInst = (e: FormEvent) => {
    e.preventDefault()
    if (saving) return
    if (!wsTarget || !SLUG.test(wsTarget)) {
      setCreateError("Choose a workspace.")
      return
    }
    if (!wsText.trim()) {
      setCreateError("Write some instructions before saving.")
      return
    }
    const targetPath = `god/${wsTarget}/INSTRUCTIONS.md`
    const label = workspaceLabel(wsTarget, projects)
    const why = wsWhy.trim() || `Add instructions for ${label}`
    const ask = nextAsk()
    createAskRef.current = ask
    createTargetPathRef.current = targetPath
    setSaving(true)
    setCreateError("")
    const sent = order("home.save", {
      ask,
      ops: [{ op: "write", path: targetPath, text: wsText, base: "" }],
      why,
      strict: true,
    })
    if (!sent) setSaving(false)
    else {
      const off = onFolder(r => {
        if (r.homeSaved && r.ask === ask) {
          off()
          if (r.homeSaved.ok) clearStorage(draftKey("__new_ws_inst__"))
        }
      })
    }
  }

  const openHistory = () => {
    setMode("history")
    setTakeBackError("")
    setTakeBackNote("")
    setSelectedCommit(undefined)
    setSelectedRead(undefined)
    fetchHistory(path)
  }

  const toggleHistoryEntry = (commit: string) => {
    if (selectedCommit === commit) {
      setSelectedCommit(undefined)
      setSelectedRead(undefined)
      return
    }
    setSelectedCommit(commit)
    setSelectedRead(undefined)
    setSelectedLoading(true)
    setTakeBackError("")
    const ask = nextAsk()
    verAskRef.current = ask
    if (!order("home.read", { ask, path, version: commit, withPrev: true })) setSelectedLoading(false)
  }

  const runTakeBack = (commit: string) => {
    if (takeBackBusy) return
    const ask = nextAsk()
    takeBackAskRef.current = ask
    setTakeBackBusy(true)
    setTakeBackError("")
    setTakeBackNote("")
    if (!order("home.takeBack", { ask, version: commit })) setTakeBackBusy(false)
  }

  const retrySync = () => {
    order("home.refresh", { ask: nextAsk() })
  }

  // Workspaces that don't yet have workspace instructions.
  const existingWsSlugs = useMemo(
    () => new Set(files.map(f => WS_INST_PATH.exec(f.path)?.[1]).filter(Boolean)),
    [files],
  )
  const availableWorkspaces = useMemo(
    () => projects.filter(p => !p.archived && !existingWsSlugs.has(workspaceSlug(p))).sort((a, b) => a.name.localeCompare(b.name)),
    [projects, existingWsSlugs],
  )

  // --- List view ---
  if (isList) {
    return <>
      <header className="bar-top">
        <FolderBack />
        <h1>Shared library</h1>
        <a className="button" href="#folder/local">God’s files</a>
      </header>
      <div className="page">
        <style>{folderCss}</style>
        <div className="folder-column">
          {creating === "skill" ? <form ref={editor} className="folder-editor folder-writing boxed" onSubmit={submitNewSkill}>
            <div className="folder-editor-head">
              <h2>New skill</h2>
              <p className="dim">Saved skills sync to all servers, including Agent 37 rentals. Keep private details out.</p>
            </div>
            {createError && <div className="folder-banner folder-banner-alert" role="alert"><p>{createError}</p></div>}
            <label>
              Name
              <input
                value={skillName}
                maxLength={64}
                required
                autoFocus={focusOnOpen}
                placeholder="deploy-checks"
                autoCapitalize="none"
                spellCheck={false}
                onChange={e => {
                  const v = e.target.value
                  setSkillName(v)
                  const slug = slugifyName(v, 64)
                  if (!skillWhy || skillWhy.startsWith("Add skill")) setSkillWhy(slug ? `Add skill ${slug}` : "Add new skill")
                }}
              />
              {skillName && slugifyName(skillName, 64) && <small>Saved as skills/{slugifyName(skillName, 64)}/SKILL.md</small>}
            </label>
            <label>
              Description
              <input
                value={skillDesc}
                maxLength={1024}
                required
                placeholder="When and why the God or an agent should use this skill"
                onChange={e => setSkillDesc(e.target.value)}
              />
            </label>
            <label>
              Text
              <textarea
                className="folder-textarea"
                rows={10}
                value={skillBody}
                placeholder="Write the steps or rules in Markdown"
                onChange={e => setSkillBody(e.target.value)}
              />
            </label>
            <label>
              Reason for this change
              <input
                value={skillWhy}
                maxLength={300}
                placeholder="Add new skill"
                onChange={e => setSkillWhy(e.target.value)}
              />
            </label>
            <div className="orders">
              <Button kind="main" type="submit" className="go" disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
              <Button feelKind={false} type="button" onClick={() => { createAskRef.current = 0; clearStorage(draftKey("__new_skill__")); setCreating(undefined); setCreateError("") }}>Cancel</Button>
            </div>
          </form>

          : creating === "ws-inst" ? <form className="folder-editor boxed" onSubmit={submitNewWsInst}>
            <div className="folder-editor-head">
              <h2>New workspace instructions</h2>
              <p className="dim">Instructions just for one workspace's God.</p>
            </div>
            {createError && <div className="folder-banner folder-banner-alert" role="alert"><p>{createError}</p></div>}
            <label>
              Workspace
              <select
                value={wsTarget}
                onChange={e => {
                  const slug = e.target.value
                  setWsTarget(slug)
                  setWsWhy(`Add instructions for ${workspaceLabel(slug, projects)}`)
                }}
              >
                {availableWorkspaces.map(p => {
                  const slug = workspaceSlug(p)
                  return <option key={p.id} value={slug}>{p.name}</option>
                })}
              </select>
            </label>
            <InstructionsBudget
              length={wsText.length}
              combinedLength={generalLength !== undefined ? wsText.length + generalLength : undefined}
              otherLabel="instructions for all Gods"
            />
            <label>
              Text
              <textarea
                className="folder-textarea"
                rows={10}
                autoFocus
                value={wsText}
                placeholder="Write instructions for this workspace's God"
                onChange={e => setWsText(e.target.value)}
              />
            </label>
            <label>
              Reason for this change
              <input
                value={wsWhy}
                maxLength={300}
                placeholder="Add workspace instructions"
                onChange={e => setWsWhy(e.target.value)}
              />
            </label>
            <div className="orders">
              <Button kind="main" type="submit" className="go" disabled={saving || !wsTarget}>{saving ? "Saving…" : "Save"}</Button>
              <Button feelKind={false} type="button" onClick={() => { createAskRef.current = 0; clearStorage(draftKey("__new_ws_inst__")); setCreating(undefined); setCreateError("") }}>Cancel</Button>
            </div>
          </form>

          : <FolderListView
            status={home}
            files={files}
            projects={projects}
            filter={filter}
            onFilter={setFilter}
            loading={listLoading}
            onNewSkill={() => setCreating("skill")}
            onNewWorkspaceInstructions={() => setCreating("ws-inst")}
            canAddWorkspaceInstructions={availableWorkspaces.length > 0}
            onRetry={retrySync}
          />}
        </div>
      </div>
    </>
  }

  // --- Single file view (read, edit, or history) ---
  const meta = describeFile(path, projects)
  const isInst = isInstructionsPath(path)

  return <>
    <header className="bar-top">
      <button
        type="button"
        className="icon-button back always"
        aria-label={mode === "history" ? "Back to the file" : "Back to God's folder"}
        title={mode === "history" ? "Back to the file" : "Back to God's folder"}
        onClick={() => mode === "history" ? setMode("read") : go("folder")}
      >
        <Icon name="back" />
      </button>
      <div className="who">
        <h1>{meta.title}</h1>
        <small>{mode === "history" ? `History · ${meta.subtitle}` : mode === "edit" ? `Editing · ${meta.subtitle}` : meta.subtitle}</small>
      </div>
      {mode === "history" && <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => setMode("read")}>File</Button>}
    </header>
    <div className="page">
      <style>{folderCss}</style>
      <div className="folder-column">
        {mode === "edit" ? <form ref={editor} className="folder-editor folder-writing" onSubmit={e => submitEdit(e)}>
          <FolderStatusBanner status={home} onRetry={retrySync} />

          {isSkillPath(path) && <p className="dim">Accepted edits sync to all servers, including Agent 37 rentals. Keep private details out.</p>}

          {restoredDraft && <div className="folder-banner" role="status">
            <p>Restored your unsaved text from this browser.</p>
          </div>}

          {conflict && <div className="folder-conflict" role="alert">
            <p>Somebody else changed this file while you were editing it. Your text is kept below.</p>
            <div className="orders">
              <Button feelKind={false} type="button" onClick={() => setShowNewer(v => !v)} aria-expanded={showNewer}>
                {showNewer ? "Hide the newer version" : "Look at the newer version"}
              </Button>
              <Button kind="quiet" feelKind={false}
                type="button"
                className="quiet"
                onClick={() => {
                  setDraftText(conflict.text)
                  setEditBaseText(conflict.text)
                  setEditBaseVersion(conflict.version ?? "")
                  clearStorage(draftKey(path))
                  setConflict(undefined)
                  setShowNewer(false)
                }}
              >
                Use newer version
              </Button>
              <Button kind="main"
                type="button"
                className="go"
                disabled={saving}
                onClick={e => submitEdit(e as unknown as FormEvent, conflict.version ?? "")}
              >
                {saving ? "Saving…" : "Save my text anyway"}
              </Button>
            </div>
            {showNewer && <div className="folder-conflict-preview">
              <h3>Newer version</h3>
              <pre tabIndex={0}><code>{conflict.text || "(empty)"}</code></pre>
              <h3>Differences from your text</h3>
              <DiffView before={conflict.text} after={draftText} />
            </div>}
          </div>}

          {saveError && <div className="folder-banner folder-banner-alert" role="alert"><p>{saveError}</p></div>}

          {isInst && <InstructionsBudget
            length={draftText.length}
            combinedLength={WS_INST_PATH.test(path) && generalLength !== undefined ? draftText.length + generalLength : undefined}
            otherLabel="instructions for all Gods"
          />}

          <label>
            Text
            <textarea
              className="folder-textarea"
              rows={16}
              autoFocus={focusOnOpen}
              value={draftText}
              onChange={e => setDraftText(e.target.value)}
            />
          </label>
          <label>
            Reason for this change
            <input
              value={draftWhy}
              maxLength={300}
              required
              placeholder={meta.defaultWhy}
              onChange={e => setDraftWhy(e.target.value)}
            />
          </label>
          <div className="orders">
            <Button kind="main" type="submit" className="go" disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
            <Button feelKind={false} type="button" onClick={cancelEdit}>Cancel</Button>
          </div>
        </form>

        : mode === "history" ? <FileHistoryView
          path={path}
          entries={historyEntries}
          loading={historyLoading}
          selectedCommit={selectedCommit}
          selectedRead={selectedRead}
          selectedLoading={selectedLoading}
          onSelect={toggleHistoryEntry}
          onTakeBack={runTakeBack}
          takeBackBusy={takeBackBusy}
          takeBackError={takeBackError}
          takeBackNote={takeBackNote}
          status={home}
          onRetry={retrySync}
        />

        : <FileReadView
          path={path}
          file={file}
          projects={projects}
          loading={fileLoading}
          status={home}
          otherInstructionsLength={WS_INST_PATH.test(path) ? generalLength : undefined}
          otherInstructionsLabel="instructions for all Gods"
          onEdit={() => startEdit()}
          onHistory={openHistory}
          onCreate={() => startEdit("")}
          onRetry={retrySync}
          notice={saveNotice}
        />}
      </div>
    </div>
  </>
}
