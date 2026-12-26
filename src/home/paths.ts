/**
 * Path checks, SKILL.md parsing/merging, workspace slugs, sanitization, op validation, and text truncation helpers.
 */
import { looksSecret } from "../secret.ts"
import { all, get, save as saveDoc } from "../store.ts"
import type { Project, Quest } from "../types.ts"
import {
  HEX_SHA,
  MAX_FILE_BYTES,
  MAX_OPS,
  MAX_SKILL_DESC,
  MAX_SKILL_NAME,
  MAX_WHY,
  PLAN_PATH,
  SKILL_MD_PATH,
  SKILL_SEG,
  SLUG,
  WS_INST_PATH,
  type ChangeOp,
  type FileKind,
  type FrontEntry,
  type ParsedSkill,
} from "./types.ts"

export function validWritePath(path: string): boolean {
  if (typeof path !== "string" || !path || path.length > 200) return false
  if (path.includes("..") || path.includes("\\") || path.includes("\0") || /[\x00-\x1f\x7f]/.test(path)) return false
  if (path === "god/INSTRUCTIONS.md") return true
  return WS_INST_PATH.test(path) || PLAN_PATH.test(path) || SKILL_MD_PATH.test(path)
}

export function validReadPath(path: string): boolean {
  if (validWritePath(path)) return true
  if (typeof path !== "string" || !path || path.length > 240) return false
  if (path.includes("..") || path.includes("\\") || path.includes("\0") || path.includes("//") || /[\x00-\x1f\x7f]/.test(path)) return false
  const parts = path.split("/")
  if (parts.length < 3 || parts[0] !== "skills" || !SLUG.test(parts[1]!)) return false
  for (let i = 2; i < parts.length; i++) {
    const seg = parts[i]!
    if (!seg || seg === "." || seg === ".." || seg === ".git" || !SKILL_SEG.test(seg)) return false
  }
  return true
}

export function fileKind(path: string): FileKind {
  if (path.startsWith("god/")) return "instructions"
  if (path.startsWith("plans/")) return "plan"
  if (SKILL_MD_PATH.test(path)) return "skill"
  return "skill-file"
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

/** Parses and validates a SKILL.md document (YAML front matter with matching name <= 64 and description <= 1,024, then Markdown). */
export function parseSkill(path: string, text: string): ParsedSkill {
  const m = SKILL_MD_PATH.exec(path)
  if (!m) return { ok: false, error: "Not a SKILL.md path." }
  const folder = m[1]!
  const norm = text.replace(/\r\n/g, "\n")
  if (!norm.startsWith("---\n")) return { ok: false, error: "SKILL.md must begin with YAML front matter (---)." }
  const rest = norm.slice(4)
  const endIdx = rest.search(/^---[ \t]*(?:\n|$)/m)
  if (endIdx < 0) return { ok: false, error: "SKILL.md front matter is missing its closing ---." }
  const front = rest.slice(0, endIdx).replace(/\n$/, "")
  const afterClose = rest.slice(endIdx).replace(/^---[ \t]*\n?/, "")
  // Reject a second front matter block at the start of the body (e.g. from a naive merge).
  if (/^\s*---\n(?:[A-Za-z0-9_-]+:\s*.+\n)+---(?:\n|$)/.test(afterClose)) {
    return { ok: false, error: "SKILL.md must have only one YAML front matter block." }
  }

  const lines = front ? front.split("\n") : []
  const entries: FrontEntry[] = []
  const seen = new Set<string>()
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.trim() || /^\s*#/.test(line)) continue
    const km = /^([A-Za-z0-9_-]+):(.*)$/.exec(line)
    if (!km) return { ok: false, error: `Invalid YAML front matter line in SKILL.md: "${line.slice(0, 60)}".` }
    const key = km[1]!, valRaw = km[2]!.trim()
    if (seen.has(key)) return { ok: false, error: `Duplicate "${key}" field in SKILL.md front matter.` }
    seen.add(key)
    if (valRaw === "|" || valRaw === "|-" || valRaw === ">" || valRaw === ">-") {
      const blockLines: string[] = [line]
      const valLines: string[] = []
      while (i + 1 < lines.length && (/^[ \t]+/.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) {
        i++
        blockLines.push(lines[i]!)
        valLines.push(lines[i]!.replace(/^[ \t]{1,4}/, ""))
      }
      const joined = valRaw.startsWith(">") ? valLines.join(" ").replace(/\s+/g, " ").trim() : valLines.join("\n").trim()
      entries.push({ key, value: joined, raw: blockLines.join("\n") })
    } else if (valRaw === "") {
      // Nested map or list block (such as metadata:); keep raw indented lines verbatim.
      const blockLines: string[] = [line]
      const valLines: string[] = []
      while (i + 1 < lines.length && (/^[ \t]+/.test(lines[i + 1]!) || lines[i + 1]!.trim() === "")) {
        i++
        blockLines.push(lines[i]!)
        valLines.push(lines[i]!)
      }
      entries.push({ key, value: valLines.join("\n").trim(), raw: blockLines.join("\n") })
    } else {
      entries.push({ key, value: unquoteYaml(valRaw), raw: line })
    }
  }

  const name = entries.find(e => e.key === "name")?.value.trim() ?? ""
  const description = entries.find(e => e.key === "description")?.value.trim() ?? ""
  if (!name) return { ok: false, error: "SKILL.md front matter must include a name." }
  if (name.length > MAX_SKILL_NAME) return { ok: false, error: `SKILL.md name must be at most ${MAX_SKILL_NAME} characters.` }
  if (name !== folder) return { ok: false, error: `SKILL.md name "${name}" must match its folder "${folder}".` }
  if (!description) return { ok: false, error: "SKILL.md front matter must include a description." }
  if (description.length > MAX_SKILL_DESC) return { ok: false, error: `SKILL.md description must be at most ${MAX_SKILL_DESC} characters.` }

  return { ok: true, name, description, entries, front, body: afterClose }
}

export function mergeSkillFrontMatter(path: string, ours: ParsedSkill & { ok: true }, base: ParsedSkill | undefined, theirs: ParsedSkill & { ok: true }): string {
  const baseMap = new Map((base?.ok ? base.entries : []).map(e => [e.key, e]))
  const theirsMap = new Map(theirs.entries.map(e => [e.key, e]))
  const oursMap = new Map(ours.entries.map(e => [e.key, e]))
  const order: string[] = ["name", "description"]
  for (const k of [...theirsMap.keys(), ...oursMap.keys()]) if (!order.includes(k)) order.push(k)

  const out: string[] = []
  for (const key of order) {
    const o = oursMap.get(key)
    const t = theirsMap.get(key)
    const b = baseMap.get(key)
    if (key === "name") {
      out.push(`name: ${ours.name}`)
      continue
    }
    if (o && t) {
      if (b && o.raw === b.raw) out.push(t.raw)
      else out.push(o.raw)
    } else if (o) {
      out.push(o.raw)
    } else if (t) {
      // Keep theirs unless ours explicitly deleted an unchanged base field (never delete description).
      if (key === "description" || !b || t.raw !== b.raw) out.push(t.raw)
    }
  }
  return `---\n${out.join("\n")}\n---\n`
}

// --- Workspace slug and plan path ---

export function slugify(text: string, max = 48, fallback = "workspace"): string {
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

/** Stable folder slug for a workspace, stored once on Project.folder so renaming does not move files. */
export function workspaceFolder(project: Project): string {
  const cur = get("project", project.id) ?? project
  if (cur.folder && SLUG.test(cur.folder)) return cur.folder
  const base = slugify(cur.name, 48, "workspace")
  const used = new Set(all("project").filter(p => p.id !== cur.id && p.folder).map(p => p.folder!))
  let folder = base
  for (let n = 2; used.has(folder); n++) {
    const suffix = `-${n}`
    folder = `${base.slice(0, Math.max(1, 64 - suffix.length)).replace(/-+$/g, "")}${suffix}`
  }
  if (get("project", cur.id)) saveDoc("project", { ...cur, folder })
  return folder
}

export function planPath(project: Project, q: Pick<Quest, "n" | "title">): string {
  const ws = workspaceFolder(project)
  const name = slugify(q.title, 48, "quest")
  return `plans/${ws}/${q.n}-${name}.md`
}

// --- Sanitization and validation ---

export function sanitizeWho(who: string): string {
  const s = who.replace(/[\x00-\x1f\x7f<>]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80)
  return s || "Ichor"
}

export function sanitizeWhy(why: string): string {
  const s = why.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, " ").trim().slice(0, MAX_WHY)
  return s || "Update God's folder"
}

export function hasSecretInSave(ops: ChangeOp[], why: string, who: string): boolean {
  if (looksSecret(why) || looksSecret(who)) return true
  for (const op of ops) {
    if (looksSecret(op.path)) return true
    if ((op.op === "append" || op.op === "write") && looksSecret(op.text)) return true
    if (op.op === "replace" && (looksSecret(op.old) || looksSecret(op.text))) return true
  }
  return false
}

export function validateOps(ops: ChangeOp[]): string | undefined {
  if (!Array.isArray(ops) || !ops.length) return "No changes were given."
  if (ops.length > MAX_OPS) return `At most ${MAX_OPS} changes per save.`
  for (const op of ops) {
    if (!op || typeof op !== "object") return "Invalid change entry."
    if (!validWritePath(op.path)) return `Path "${String(op.path).slice(0, 80)}" is not allowed in the God's folder.`
    if (op.base !== undefined && op.base !== "" && !HEX_SHA.test(op.base)) return "Invalid base version."
    if (op.op === "write") {
      if (typeof op.text !== "string") return "Missing file text."
      if (Buffer.byteLength(op.text, "utf8") > MAX_FILE_BYTES) return `${op.path} exceeds the 100 KB limit.`
      if (SKILL_MD_PATH.test(op.path)) {
        const parsed = parseSkill(op.path, op.text)
        if (!parsed.ok) return parsed.error
      }
    } else if (op.op === "append") {
      if (typeof op.text !== "string" || !op.text.length) return "Nothing to append."
      if (Buffer.byteLength(op.text, "utf8") > MAX_FILE_BYTES) return `${op.path} exceeds the 100 KB limit.`
    } else if (op.op === "replace") {
      if (typeof op.old !== "string" || !op.old.length || typeof op.text !== "string") return "Replace needs an exact passage and its replacement."
      if (Buffer.byteLength(op.text, "utf8") > MAX_FILE_BYTES) return `${op.path} exceeds the 100 KB limit.`
    } else if (op.op !== "remove") {
      return "Unknown change operation."
    }
  }
}

// --- Budget and truncation helpers ---

export function waterFill(lengths: number[], budget: number): number[] {
  const alloc = new Array<number>(lengths.length).fill(0)
  let rem = Math.max(0, budget)
  const order = lengths.map((_, i) => i).sort((a, b) => lengths[a]! - lengths[b]!)
  for (let idx = 0; idx < order.length; idx++) {
    const i = order[idx]!
    const share = Math.floor(rem / (order.length - idx))
    const take = Math.min(lengths[i]!, share)
    alloc[i] = take
    rem -= take
  }
  return alloc
}

export function cutText(text: string, max: number, notice = "\n…(truncated)"): string {
  if (text.length <= max) return text
  const budget = Math.max(0, max - notice.length)
  if (budget <= 0) return notice.trimStart().slice(0, max)
  const cut = text.slice(0, budget)
  const nl = cut.lastIndexOf("\n")
  return (nl > budget * 0.5 ? cut.slice(0, nl) : cut) + notice
}

export function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  const note = "\n\n…(truncated at 40 KB)\n"
  const budget = Math.max(0, maxBytes - Buffer.byteLength(note, "utf8"))
  const buf = Buffer.from(text, "utf8")
  let end = budget
  // Avoid cutting in the middle of a multi-byte UTF-8 sequence.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--
  return buf.subarray(0, end).toString("utf8").trimEnd() + note
}
