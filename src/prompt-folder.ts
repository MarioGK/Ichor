/** Format folder instructions and skill summaries within the folder prompt budget. */


export const FOLDER_LIMIT = 1_500

export const FOLDER_HEAD = "\nInstructions from the folder:\n"
export const FOLDER_BODY_LIMIT = FOLDER_LIMIT - FOLDER_HEAD.length - 1

export function cutAtLine(text: string, max: number, note: string): string {
  if (text.length <= max) return text
  const avail = max - note.length - 1
  if (avail <= 0) return note.slice(0, max)
  const lines = text.split("\n")
  let out = ""
  for (const l of lines) {
    const next = out ? `${out}\n${l}` : l
    if (next.length > avail) break
    out = next
  }
  if (out) return `${out}\n${note}`
  const head = text.slice(0, avail)
  const sp = head.lastIndexOf(" ")
  const trimmed = (sp > avail * 0.5 ? head.slice(0, sp) : head).trimEnd()
  return trimmed ? `${trimmed}\n${note}` : note.slice(0, max)
}

export type FolderInput = {
  local?: string
  folder?: string
  general?: string
  workspace?: string
  skills: { name: string; path: string; description: string }[]
}

/** Formats general instructions, workspace instructions and skill summaries so the whole section fits in FOLDER_LIMIT (1,500) chars. */
export function formatFolder(x: FolderInput): string {
  const blocks: { label: string; path: string; body: string }[] = []
  const gen = x.general?.trim()
  if (gen) blocks.push({ label: "god/INSTRUCTIONS.md", path: "god/INSTRUCTIONS.md", body: gen })
  const local = x.local?.trim()
  if (local) blocks.push({ label: "local INSTRUCTIONS.md", path: "", body: local })
  const ws = x.local === undefined ? x.workspace?.trim() : undefined
  if (ws && x.folder) {
    const p = `god/${x.folder}/INSTRUCTIONS.md`
    blocks.push({ label: p, path: p, body: ws })
  }
  if (x.skills.length) {
    const list = x.skills.map(s => `- ${s.name}: ${s.description.replace(/\s+/g, " ").trim()}`).join("\n")
    blocks.push({ label: "Skills (read skills/<name>/SKILL.md)", path: "skills", body: list })
  }
  if (!blocks.length) return ""

  const full = blocks.map(b => `[${b.label}]\n${b.body}`)
  const joined = full.join("\n\n")
  if (joined.length <= FOLDER_BODY_LIMIT) return joined

  // Water-fill budget across blocks so small files are never starved by one huge file.
  const sepTotal = 2 * (blocks.length - 1)
  let rem = FOLDER_BODY_LIMIT - sepTotal
  const alloc = new Array<number>(blocks.length).fill(0)
  const order = blocks.map((_, i) => i).sort((a, b) => full[a]!.length - full[b]!.length)
  for (let idx = 0; idx < order.length; idx++) {
    const i = order[idx]!
    const left = order.length - idx
    const share = Math.floor(rem / left)
    const take = Math.min(full[i]!.length, share)
    alloc[i] = take
    rem -= take
  }

  const out = blocks.map((b, i) => {
    const limit = alloc[i]!
    const prefix = `[${b.label}]\n`
    const note = b.path ? `…(cut; read ${b.path})` : "…(cut)"
    if (full[i]!.length <= limit) return full[i]!
    const bodyLimit = limit - prefix.length
    if (bodyLimit >= note.length) return prefix + cutAtLine(b.body, bodyLimit, note)
    return note.slice(0, Math.max(0, limit))
  })
  const res = out.join("\n\n")
  return res.length <= FOLDER_BODY_LIMIT ? res : res.slice(0, FOLDER_BODY_LIMIT)
}
