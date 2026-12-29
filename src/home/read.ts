import type { TakenBackCut } from "../cut.ts"
import { homeGit } from "../git.ts"
import { hide, looksSecret } from "../secret.ts"
import type { Project } from "../types.ts"
import { cutText, fileKind, parseSkill, validReadPath, waterFill, workspaceFolder } from "./paths.ts"
import { HISTORY_SCRIPT, READ_VERSION_SCRIPT } from "./scripts.ts"
import { overlaidFiles, qLiveForUrl, resetIfUrlChanged, state } from "./state.ts"
import { ensureLoaded, waitInitialLoad } from "./sync.ts"
import {
  FOLDER_PREFIX,
  HEX_SHA,
  homeTiming,
  MAX_LIST_FILES,
  SECRET_REFUSAL,
  SKILL_MD_PATH,
  SLUG,
  type CommitEntry,
  type FolderSnapshot,
  type HomeFile,
  type LibraryFile,
  type LibrarySkill,
  type LibrarySnapshot,
  type PeekInstructions,
  type ReadResult,
  type SkillSummary,
} from "./types.ts"

export async function list(): Promise<HomeFile[]> {
  const url = resetIfUrlChanged()
  if (!url) return []
  await ensureLoaded(url)
  const files = overlaidFiles(url)
  return [...files.entries()]
    .map(([path, f]): HomeFile => {
      const kind = fileKind(path)
      const skill = kind === "skill" ? parseSkill(path, f.text) : undefined
      return {
        path,
        size: Buffer.byteLength(f.text, "utf8"),
        kind,
        ...(f.pending && { pending: true }),
        ...(f.at !== undefined && { at: f.at }),
        ...(f.who && { who: f.who }),
        ...(f.why && { why: f.why }),
        ...(skill?.ok && { name: skill.name, description: skill.description }),
      }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, MAX_LIST_FILES)
}

export function readCached(path: string): string | undefined {
  const url = resetIfUrlChanged()
  if (!url || !validReadPath(path)) return undefined
  if (!state.cache || state.cache.url !== url) return undefined
  return overlaidFiles(url).get(path)?.text
}

export function takenBackCut(): TakenBackCut[] {
  const url = resetIfUrlChanged()
  if (!url || !state.cache || state.cache.url !== url) return []
  return state.cache.takenBackCut
}

export async function read(path: string, version?: string, opts?: { withPrev?: boolean }): Promise<ReadResult | undefined> {
  const url = resetIfUrlChanged()
  if (!url || !validReadPath(path)) return undefined
  if (version !== undefined) {
    if (!HEX_SHA.test(version)) return undefined
    const r = await homeGit(url, READ_VERSION_SCRIPT, { VER: version, FPATH: path, WITH_PREV: opts?.withPrev ? "1" : "0" }, { fetch: false, ms: 60_000 })
    if (!r.ready) return undefined
    if (/^@toobig$/m.test(r.out)) return undefined
    const removed = /^@removed$/m.test(r.out)
    const m = /^@file (.*)$/m.exec(r.out)
    if (!m && !removed) return undefined
    const text = m ? Buffer.from(m[1]!.trim(), "base64").toString("utf8") : ""
    const pm = /^@prev (.*)$/m.exec(r.out)
    const prevText = pm ? Buffer.from(pm[1]!.trim(), "base64").toString("utf8") : undefined
    return {
      path,
      text,
      version,
      ...(prevText !== undefined && { prevText }),
      ...(removed && { removed: true }),
      ...(r.offline && { offline: r.offline }),
    }
  }
  await ensureLoaded(url)
  const f = overlaidFiles(url).get(path)
  if (!f) return undefined
  const off = state.cache?.url === url ? state.cache.offline : state.lastOffline
  return { path, text: f.text, version: f.pending ? "pending" : f.version, ...(off && { offline: off }) }
}

export async function history(path?: string): Promise<CommitEntry[]> {
  const url = resetIfUrlChanged()
  if (!url) return []
  if (path !== undefined && !validReadPath(path)) return []
  const r = await homeGit(url, HISTORY_SCRIPT, { FPATH: path ?? "" }, { fetch: true, ms: 60_000 })
  if (!r.ready || r.empty) return []
  if (state.cache && state.cache.url === url) state.cache = { ...state.cache, offline: r.offline }
  const out: CommitEntry[] = []
  for (const line of r.out.split("\n")) {
    if (!line.startsWith("@log\t")) continue
    const [, commit = "", atSec = "0", who = "", why = "", saveId = ""] = line.split("\t")
    if (!HEX_SHA.test(commit)) continue
    out.push({ commit, ...(saveId.trim() && { saveId: saveId.trim() }), why, who, at: Number(atSec) * 1000 })
  }
  return out
}

export async function instructionsFor(project: Project): Promise<{ general?: string; workspace?: string; offline?: string }> {
  const url = resetIfUrlChanged()
  if (!url) return {}
  await ensureLoaded(url)
  const files = overlaidFiles(url)
  const ws = workspaceFolder(project)
  const general = files.get("god/INSTRUCTIONS.md")?.text
  const workspace = files.get(`god/${ws}/INSTRUCTIONS.md`)?.text
  const off = state.cache?.url === url ? state.cache.offline : state.lastOffline
  return { ...(general !== undefined && { general }), ...(workspace !== undefined && { workspace }), ...(off && { offline: off }) }
}

export function peekInstructions(project: Project): PeekInstructions {
  const url = resetIfUrlChanged()
  if (!url) return { state: "off" }
  if (qLiveForUrl.all(url).length > 0) return { state: "pending" }
  const off = state.cache?.url === url ? state.cache.offline : state.lastOffline
  if (off) return { state: "offline" }
  if (!state.cache || state.cache.url !== url) return { state: "unloaded" }
  const ws = workspaceFolder(project)
  const general = state.cache.files.get("god/INSTRUCTIONS.md")?.text
  const workspace = state.cache.files.get(`god/${ws}/INSTRUCTIONS.md`)?.text
  return {
    state: "ready",
    folder: ws,
    ...(general !== undefined && { general }),
    ...(workspace !== undefined && { workspace }),
    version: state.cache.empty ? "" : state.cache.head,
  }
}

export async function snapshotFor(project: Project, waitMs = homeTiming.turnWaitMs): Promise<FolderSnapshot> {
  const url = resetIfUrlChanged()
  if (!url) return { on: false, skills: [] }
  await waitInitialLoad(url, waitMs)
  const files = overlaidFiles(url)
  const ws = workspaceFolder(project)
  const general = files.get("god/INSTRUCTIONS.md")?.text
  const workspace = files.get(`god/${ws}/INSTRUCTIONS.md`)?.text
  const skillList: SkillSummary[] = []
  for (const [path, f] of files) {
    if (!SKILL_MD_PATH.test(path)) continue
    const parsed = parseSkill(path, f.text)
    if (parsed.ok) skillList.push({ name: parsed.name, path, description: parsed.description })
  }
  skillList.sort((a, b) => a.name.localeCompare(b.name))
  const off = state.cache?.url === url ? state.cache.offline : state.lastOffline
  return {
    on: true,
    folder: ws,
    ...(general !== undefined && { general }),
    ...(workspace !== undefined && { workspace }),
    skills: skillList,
    ...(off && { offline: off }),
  }
}

export async function readForGod(targets: string[], maxChars = 20_000, waitMs = homeTiming.turnWaitMs, only?: string): Promise<string> {
  const url = resetIfUrlChanged()
  if (!url) return "The God's folder is turned off."
  await waitInitialLoad(url, waitMs)
  const every = overlaidFiles(url)
  const own = (path: string) => { const [top, ws, ...rest] = path.split("/"); return top !== "god" && top !== "plans" || !rest.length || ws === only }
  const files = only ? new Map([...every].filter(([path]) => own(path))) : every
  const allPaths = [...files.keys()].sort((a, b) => a.localeCompare(b))
  type Entry = { header: string; parts: string[] }
  const entries: Entry[] = []
  const seenTargets = new Set<string>()
  for (const raw of targets.slice(0, 12)) {
    const target = raw.trim().replace(/^\/+/, "").replace(/\/+$/, "")
    if (seenTargets.has(target)) continue
    seenTargets.add(target)
    if (target === "" || target === ".") {
      entries.push({ header: `=== folder (${allPaths.length} files) ===`, parts: [allPaths.length ? allPaths.map(p => `- ${p}`).join("\n") : "(empty)"] })
      continue
    }
    if (validReadPath(target)) {
      const f = files.get(target)
      entries.push({ header: `=== ${target} ===`, parts: [f ? f.text.trimEnd() : "(not found)"] })
      continue
    }
    if (FOLDER_PREFIX.test(target)) {
      const prefix = `${target}/`
      const matched = allPaths.filter(p => p.startsWith(prefix))
      if (!matched.length) {
        entries.push({ header: `=== ${target}/ ===`, parts: ["(no files)"] })
        continue
      }
      const listing = matched.map(p => `- ${p}`).join("\n")
      const ordered = target.startsWith("plans") ? [...matched].reverse() : matched
      const parts = [listing]
      for (const p of ordered) {
        const f = files.get(p)
        if (f) parts.push(`--- ${p} ---\n${f.text.trimEnd()}`)
      }
      entries.push({ header: `=== ${target}/ (${matched.length} file${matched.length === 1 ? "" : "s"}) ===`, parts })
      continue
    }
    entries.push({ header: `=== ${hide(target).slice(0, 120)} ===`, parts: ["(path not allowed)"] })
  }
  if (!entries.length) return "(nothing requested)"

  const rawRendered = entries.map(e => `${e.header}\n${e.parts.join("\n\n")}`)
  const fullJoined = rawRendered.join("\n\n")
  if (fullJoined.length <= maxChars) return fullJoined

  const entryBudget = maxChars - 2 * (entries.length - 1)
  const entryAlloc = waterFill(rawRendered.map(s => s.length), entryBudget)
  const rendered = entries.map((e, i) => {
    const limit = entryAlloc[i]!
    if (rawRendered[i]!.length <= limit) return rawRendered[i]!
    const head = `${e.header}\n`
    const bodyLimit = Math.max(0, limit - head.length)
    if (e.parts.length === 1) return head + cutText(e.parts[0]!, bodyLimit)
    const listing = cutText(e.parts[0]!, bodyLimit)
    const rest = e.parts.slice(1)
    const restBudget = bodyLimit - listing.length - 2 * rest.length
    if (restBudget <= 0) return `${head}${listing}`
    const partAlloc = waterFill(rest.map(p => p.length), restBudget)
    const cutParts = rest.map((p, j) => cutText(p, partAlloc[j]!))
    return `${head}${listing}\n\n${cutParts.join("\n\n")}`
  })
  const out = rendered.join("\n\n")
  return out.length <= maxChars ? out : cutText(out, maxChars, "\n…(truncated at 20,000 characters)")
}

export async function skills(): Promise<SkillSummary[]> {
  const url = resetIfUrlChanged()
  if (!url) return []
  await ensureLoaded(url)
  const out: SkillSummary[] = []
  for (const [path, f] of overlaidFiles(url)) {
    if (!SKILL_MD_PATH.test(path)) continue
    const parsed = parseSkill(path, f.text)
    if (parsed.ok) out.push({ name: parsed.name, path, description: parsed.description })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export function peekTakeBacks(): CommitEntry[] {
  const url = resetIfUrlChanged()
  if (!url || !state.cache || state.cache.url !== url) return []
  return state.cache.takeBacks.slice()
}

export function peekSkills(): SkillSummary[] {
  const url = resetIfUrlChanged()
  if (!url) return []
  const out: SkillSummary[] = []
  for (const [path, f] of overlaidFiles(url)) {
    if (!SKILL_MD_PATH.test(path)) continue
    const parsed = parseSkill(path, f.text)
    if (parsed.ok) out.push({ name: parsed.name, path, description: parsed.description })
  }
  return out.sort((a, b) => a.name.localeCompare(b.name))
}

export function library(): LibrarySnapshot {
  const url = resetIfUrlChanged()
  if (!url) return { commit: "", skills: new Map() }
  if (!state.cache || state.cache.url !== url) {
    return { commit: "", ...(state.lastOffline && { offline: state.lastOffline }), skills: new Map() }
  }
  const byName = new Map<string, LibraryFile[]>()
  const metaByName = new Map<string, { at: number; who: string; why: string }>()
  const names = new Set<string>()

  for (const name of state.cache.skillBad.keys()) names.add(name)
  for (const [path, f] of state.cache.files) {
    if (!path.startsWith("skills/")) continue
    const rest = path.slice("skills/".length)
    const slash = rest.indexOf("/")
    if (slash <= 0) continue
    const name = rest.slice(0, slash)
    const rel = rest.slice(slash + 1)
    if (!SLUG.test(name) || !rel) continue
    names.add(name)
    let list = byName.get(name)
    if (!list) {
      list = []
      byName.set(name, list)
    }
    list.push({ path: rel, data: f.data, exec: f.exec })
    if (f.at !== undefined) {
      const cur = metaByName.get(name)
      if (!cur || f.at > cur.at) metaByName.set(name, { at: f.at, who: f.who ?? "", why: f.why ?? "" })
    }
  }

  const out = new Map<string, LibrarySkill>()
  for (const name of [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const meta = metaByName.get(name) ?? state.cache.skillMeta.get(name) ?? { at: 0, who: "", why: "" }
    const badReason = state.cache.skillBad.get(name)
    if (badReason) {
      out.set(name, { files: [], who: meta.who, why: meta.why, at: meta.at, bad: badReason })
      continue
    }
    const files = (byName.get(name) ?? []).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    const skillMd = files.find(f => f.path === "SKILL.md")
    if (!skillMd) {
      out.set(name, { files: [], who: meta.who, why: meta.why, at: meta.at, bad: "Missing SKILL.md." })
      continue
    }
    const parsed = parseSkill(`skills/${name}/SKILL.md`, Buffer.from(skillMd.data).toString("utf8"))
    if (!parsed.ok) {
      out.set(name, { files: [], who: meta.who, why: meta.why, at: meta.at, bad: parsed.error })
      continue
    }
    const hasSecret = files.some(f => looksSecret(f.path) || looksSecret(Buffer.from(f.data).toString("utf8")))
    if (hasSecret) {
      out.set(name, { files: [], who: meta.who, why: meta.why, at: meta.at, bad: SECRET_REFUSAL })
      continue
    }
    out.set(name, { files, who: meta.who, why: meta.why, at: meta.at })
  }
  return {
    commit: state.cache.head,
    ...(state.cache.offline && { offline: state.cache.offline }),
    skills: out,
  }
}
