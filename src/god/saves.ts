import * as home from "../home.ts"
import { alike } from "../leaders.ts"
import { list, tellChat } from "../quests.ts"
import { hide, looksSecret } from "../secret.ts"
import { get, save } from "../store.ts"
import type { Project, RefusedSave, Run, RunTurn, SavedFile, TurnDone } from "../types.ts"
import { freshAt, privateTurn, shortHash, type Note, type ParsedSave } from "./shared.ts"

const STRAY_SKILL_PATH = /^god\/(?:[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\/)?skills\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/SKILL\.md$/i
const SKILL_CASE_PATH = /^skills\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/SKILL\.md$/i

/** Maps common model mistakes like god/<ws>/skills/<k>/SKILL.md to skills/<k>/SKILL.md while leaving bad paths (e.g. ../) untouched. */
export function normalizeSavePath(raw: string): string {
  const trimmed = raw.trim().replace(/^(?:\.\/|\/)+/, "")
  const stray = STRAY_SKILL_PATH.exec(trimmed)
  if (stray) return `skills/${stray[1]!.toLowerCase()}/SKILL.md`
  const sc = SKILL_CASE_PATH.exec(trimmed)
  if (sc) return `skills/${sc[1]!.toLowerCase()}/SKILL.md`
  return trimmed
}

const CUT_SKILL_PATH = "skills/cut-a-wish/SKILL.md"
const normReadTarget = (raw: string) => raw.trim().replace(/^\/+/, "").replace(/\/+$/, "")

export function readHasCutSkill(targets: readonly string[], contents: string): boolean {
  const wantsCut = targets.some(raw => {
    const t = normReadTarget(raw)
    return t === CUT_SKILL_PATH || t === "skills/cut-a-wish" || t === "skills"
  })
  if (!wantsCut) return false
  return /^=== skills\/cut-a-wish\/SKILL\.md ===\n(?!\(not found\)(?:\n|$))/m.test(contents)
    || /^--- skills\/cut-a-wish\/SKILL\.md ---\n/m.test(contents)
}

export function parseReadTargets(raw: unknown): string[] {
  return list(raw, 12)
    .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    .map(x => x.trim().slice(0, 240))
}

export function hasSaveAttempt(raw: unknown): boolean {
  if (raw === undefined || raw === null || raw === false || raw === "") return false
  if (Array.isArray(raw)) return raw.length > 0
  return true
}

export function parseGodSaves(raw: unknown): ParsedSave[] {
  if (!hasSaveAttempt(raw)) return []
  if (!Array.isArray(raw)) {
    return [{ rawFile: "", filePath: "", why: "Update God's folder", opErr: "Save must be a list of file changes." }]
  }
  const out: ParsedSave[] = []
  for (const x of raw.slice(0, 10)) {
    if (!x || typeof x !== "object" || Array.isArray(x)) {
      out.push({ rawFile: "", filePath: "", why: "Update God's folder", opErr: "Save entry could not be read." })
      continue
    }
    const rawFile = typeof x.file === "string" ? x.file.trim() : typeof x.path === "string" ? x.path.trim() : ""
    const filePath = normalizeSavePath(rawFile)
    const rawWhy = typeof x.why === "string" ? x.why.trim() : ""
    const why = rawWhy || (filePath ? `Update ${filePath}` : "Update God's folder")
    const rawReplaces = typeof x.replaces === "string" ? x.replaces.trim() : ""
    const replaces = rawReplaces ? normalizeSavePath(rawReplaces) : undefined

    let op: home.ChangeOp | undefined
    let opErr: string | undefined
    if (typeof x.old === "string" && x.old.length > 0 && (typeof x.new === "string" || typeof x.text === "string")) {
      const replacement = typeof x.new === "string" ? x.new : (x.text as string)
      op = { op: "replace", path: filePath, old: x.old, text: replacement }
    } else if (typeof x.add === "string" && x.add.length > 0) {
      op = { op: "append", path: filePath, text: x.add }
    } else if (typeof x.text === "string") {
      op = { op: "write", path: filePath, text: x.text }
    } else {
      opErr = "Save needs add, text, or old and new."
    }
    out.push({ rawFile, filePath, why, ...(replaces && { replaces }), ...(rawReplaces && { rawReplaces }), op, opErr })
  }
  if (raw.length > 10) {
    out.push({ rawFile: "", filePath: "", why: "Update God's folder", opErr: "At most 10 files can be saved in one turn." })
  }
  return out
}

function stripFrontMatter(text: string): string {
  const norm = text.replace(/\r\n/g, "\n")
  if (!norm.startsWith("---\n")) return norm
  const rest = norm.slice(4)
  const endIdx = rest.search(/^---[ \t]*(?:\n|$)/m)
  if (endIdx < 0) return norm
  return rest.slice(endIdx).replace(/^---[ \t]*\n?/, "")
}

function bodyHashes(op: home.ChangeOp): { textHash?: string; lineHashes?: string[] } {
  if (!("text" in op)) return {}
  const body = stripFrontMatter(op.text)
  const norm = body.replace(/\s+/g, " ").trim().toLowerCase()
  if (!norm) return {}
  const lines = [...new Set(
    body.split("\n")
      .map(l => l.replace(/\s+/g, " ").trim().toLowerCase())
      .filter(l => l.length > 0)
  )].slice(0, 20)
  return {
    textHash: shortHash(norm),
    ...(lines.length && { lineHashes: lines.map(shortHash) }),
  }
}

function pathKey(p: string): string {
  const cleaned = p.trim().replace(/^\/+|\/+$/g, "").toLowerCase()
  if (!cleaned) return ""
  const skill = /^skills\/([^/]+)\/skill\.md$/.exec(cleaned)
  if (skill) return skill[1]!
  if (cleaned === "god/instructions.md") return "instructions"
  const wsInst = /^god\/([^/]+)\/instructions\.md$/.exec(cleaned)
  if (wsInst) return `instructions:${wsInst[1]!}`
  const parts = cleaned.split("/")
  const base = (parts.at(-1) ?? "").replace(/\.[^.]+$/, "")
  if (base === "instructions") {
    return parts.length >= 3 ? `instructions:${parts[parts.length - 2]!}` : "instructions"
  }
  if (!base || base === "skill" || base === "readme" || base === "index") {
    return parts.length >= 2 ? parts[parts.length - 2]! : base
  }
  return base
}

export function formatRefusedLine(r: RefusedSave): string {
  if (r.forbidden) return `Not saved to the folder: ${r.error}.`
  return r.path ? `Not saved (${r.path}): ${r.error}` : `Not saved to the folder: ${r.error}`
}

export function formatTurnDone(done: TurnDone): string {
  const lines: string[] = []
  for (const q of done.quests ?? []) lines.push(`- Quest ${q.n}: ${q.title}`)
  for (const a of done.answers ?? []) lines.push(`- Answered question on quest ${a.quest}`)
  for (const s of done.steers ?? []) lines.push(`- Steered quest ${s.quest} (${s.do})`)
  for (const f of done.saved ?? []) lines.push(`- Saved: ${f.path}`)
  for (const r of done.remember ?? []) lines.push(`- Remembered: ${r}`)
  for (const h of done.routines ?? []) lines.push(`- Routine: ${h}`)
  for (const sc of done.schedules ?? []) lines.push(`- Schedule: ${sc}`)
  for (const t of done.tell ?? []) lines.push(`- Told ${t.god}: ${t.text.slice(0, 120)}`)
  for (const td of done.todos ?? []) lines.push(`- To-do ${td.what}: ${td.text}`)
  return lines.join("\n")
}

function saveOpKey(op: home.ChangeOp): string {
  const norm = op.op === "replace"
    ? { op: op.op, path: op.path, old: op.old.trim(), text: op.text.trim() }
    : op.op === "remove"
      ? { op: op.op, path: op.path }
      : { op: op.op, path: op.path, text: op.text.trim() }
  return shortHash(JSON.stringify(norm))
}

function dedupGuard(done: TurnDone): TurnDone | undefined {
  const out: TurnDone = {
    ...(done.quests?.length && { quests: [...done.quests] }),
    ...(done.steers?.length && { steers: [...done.steers] }),
    ...(done.answers?.length && { answers: [...done.answers] }),
    ...(done.saveKeys?.length && { saveKeys: [...done.saveKeys] }),
    ...(done.remember?.length && { remember: [...done.remember] }),
    ...(done.routines?.length && { routines: [...done.routines] }),
    ...(done.schedules?.length && { schedules: [...done.schedules] }),
    ...(done.tell?.length && { tell: [...done.tell] }),
    ...(done.todos?.length && { todos: [...done.todos] }),
  }
  return Object.keys(out).length ? out : undefined
}

export function mergeTurnDone(a: TurnDone | undefined, b: TurnDone | undefined): TurnDone {
  const out: TurnDone = {}
  const quests = [...(a?.quests ?? [])]
  for (const q of b?.quests ?? []) if (!quests.some(x => x.n === q.n && x.questId === q.questId)) quests.push(q)
  if (quests.length) out.quests = quests

  const steers = [...(a?.steers ?? [])]
  for (const s of b?.steers ?? []) if (!steers.some(x => x.quest === s.quest && x.questId === s.questId && x.resultId === s.resultId && x.do === s.do && x.text === s.text)) steers.push(s)
  if (steers.length) out.steers = steers

  const answers = [...(a?.answers ?? [])]
  for (const x of b?.answers ?? []) if (!answers.some(y => y.question === x.question && y.note === x.note)) answers.push(x)
  if (answers.length) out.answers = answers

  const saved = [...(a?.saved ?? [])]
  for (const s of b?.saved ?? []) if (!saved.some(x => x.id === s.id && x.path === s.path)) saved.push(s)
  if (saved.length) out.saved = saved

  const saveKeys = [...new Set([...(a?.saveKeys ?? []), ...(b?.saveKeys ?? [])])]
  if (saveKeys.length) out.saveKeys = saveKeys

  const remember = [...(a?.remember ?? [])]
  for (const r of b?.remember ?? []) if (!remember.some(x => alike(x, r))) remember.push(r)
  if (remember.length) out.remember = remember

  const routines = [...new Set([...(a?.routines ?? []), ...(b?.routines ?? [])])]
  if (routines.length) out.routines = routines

  const schedules = [...new Set([...(a?.schedules ?? []), ...(b?.schedules ?? [])])]
  if (schedules.length) out.schedules = schedules

  const tell = [...(a?.tell ?? [])]
  for (const t of b?.tell ?? []) {
    if (!tell.some(x => x.god.toLowerCase() === t.god.toLowerCase() && (x.text === t.text || alike(x.text, t.text)))) tell.push(t)
  }
  if (tell.length) out.tell = tell

  const todos = [...(a?.todos ?? [])]
  for (const td of b?.todos ?? []) {
    if (!todos.some(x => x.id === td.id && x.what === td.what && x.text === td.text)) todos.push(td)
  }
  if (todos.length) out.todos = todos

  return out
}

export function saveNoteGuards(notes: Note[], done: TurnDone) {
  const guard = dedupGuard(done)
  if (!guard) return
  for (const m of notes) {
    const cur = get("message", m.id) as Note | undefined
    if (!cur || cur.note !== "open") continue
    save("message", { ...cur, done: mergeTurnDone(cur.done, guard) } as Note)
  }
}

export function cloneTurn(run: Run, notes: Note[]): RunTurn {
  const base: RunTurn = !run.turn
    ? { notes: notes.map(m => m.id), started: run.started, reads: 0, saveRetries: 0, done: {}, refused: [] }
    : {
        notes: [...run.turn.notes],
        started: run.turn.started,
        reads: run.turn.reads ?? 0,
        ...(run.turn.readStopped && { readStopped: run.turn.readStopped }),
        saveRetries: run.turn.saveRetries ?? 0,
        ...(run.turn.saveStopped && { saveStopped: run.turn.saveStopped }),
        done: mergeTurnDone(undefined, run.turn.done),
        refused: [...(run.turn.refused ?? [])],
        ...(run.turn.follow && { follow: run.turn.follow }),
        ...(run.turn.held && { held: run.turn.held }),
        ...(run.turn.asked && { asked: true }),
        ...(run.turn.talked && { talked: true }),
        ...(run.turn.missed !== undefined && { missed: run.turn.missed }),
        ...(run.turn.toolAsks !== undefined && { toolAsks: run.turn.toolAsks }),
      }
  for (const id of base.notes) {
    const m = get("message", id) as Note | undefined
    if (m?.done) base.done = mergeTurnDone(base.done, dedupGuard(m.done))
  }
  return base
}

export function flushTurnNotices(p: Project, turn: RunTurn, notes: Note[]) {
  const first = get("message", turn.notes[0]!) ?? notes[0]!
  const todoTurn = !!first.todo || notes.some(m => !!m.todo)
  const isPrivate = privateTurn(notes)
  const privOpt = (todoTurn || isPrivate) ? { ...(todoTurn && { todoOnly: true }), ...(isPrivate && { ownerOnly: true }) } : undefined
  const saved = (turn.done.saved ?? []).map(s => ({ ...s, ...home.saveState(s.id) }))
  if (saved.length) {
    const id = `reply-${first.id}-${turn.started}`
    if (!get("message", id)) {
      save("message", { id, project: p.id, from: "god", text: `Saved in ${saved.map(s => s.path).join(", ")}.`, turn: turn.started, saved, ...(todoTurn && { todoOnly: true }), ...(isPrivate && { ownerOnly: true }), at: Math.max(Date.now(), freshAt(p)) })
    }
  }
  for (let i = 0; i < turn.refused.length; i++) {
    const r = turn.refused[i]!
    const prefix = r.malformed ? "save-bad" : "save-refused"
    tellChat(`${prefix}-${first.id}-${turn.started}-${i + 1}`, p.id, formatRefusedLine(r), privOpt)
  }
  if (turn.readStopped) {
    tellChat(`read-failed-${first.id}-${turn.started}`, p.id, `Could not read from the folder (${turn.readStopped}).`, privOpt)
  }
}

export function applyFolderSaves(x: {
  p: Project
  first: Note
  turn: RunTurn
  rawSave: unknown
  hasSave: boolean
  folderReady: boolean
  forbiddenWhy?: string
  replyText: string
}): { replyText: string; newlySaved: SavedFile[]; newlyRefused: RefusedSave[]; savedTexts: string[] } {
  const { p, first, turn, rawSave, hasSave, folderReady, forbiddenWhy } = x
  let replyText = x.replyText
  type NewlySavedInfo = { file: SavedFile; replaces?: string; rawReplaces?: string; textHash?: string; lineHashes?: string[] }
  const newlySaved: SavedFile[] = []
  const newlySavedInfo: NewlySavedInfo[] = []
  const newlyRefused: RefusedSave[] = []
  const savedTexts: string[] = []

  if (hasSave) {
    if (forbiddenWhy) {
      newlyRefused.push({ path: "", error: forbiddenWhy, forbidden: true })
    } else {
      for (const entry of parseGodSaves(rawSave)) {
        const whoName = `the God of ${p.name}`
        const safePath = looksSecret(entry.filePath) ? "(hidden)" : hide(entry.filePath).slice(0, 120)
        const badPath = !entry.filePath || !home.validWritePath(entry.filePath)

        if (entry.op && !entry.opErr && folderReady) {
          const key = saveOpKey(entry.op)
          if ((turn.done.saveKeys ?? []).includes(key)) {
            if (entry.rawFile && entry.rawFile !== entry.filePath && replyText.includes(entry.rawFile)) {
              replyText = replyText.replaceAll(entry.rawFile, entry.filePath)
            }
            if ("text" in entry.op) savedTexts.push(entry.op.text)
            continue
          }
        }
        if (turn.saveStopped) {
          newlyRefused.push({ path: safePath, error: "no more saves are allowed for this turn", forbidden: true })
          continue
        }
        if (entry.opErr || !entry.op) {
          newlyRefused.push({ path: safePath, error: entry.opErr ?? "Invalid save.", malformed: true, ...(badPath && { badPath: true }) })
          continue
        }
        if (!folderReady) {
          newlyRefused.push({ path: "", error: "the folder is turned off", forbidden: true })
          continue
        }
        const key = saveOpKey(entry.op)
        const rawSaveId = `god-${first.id}-${key}`
        const saveId = rawSaveId.length > 100 ? `god-${shortHash(first.id)}-${key}` : rawSaveId
        const res = home.queueSave([entry.op], entry.why, whoName, saveId)
        if (!res.ok) {
          const hashes = !res.secret && badPath ? bodyHashes(entry.op) : {}
          newlyRefused.push({
            path: safePath,
            error: hide(res.error),
            ...(res.secret && { secret: true }),
            ...(!res.secret && badPath && { badPath: true }),
            ...hashes,
          })
          continue
        }
        if (entry.rawFile && entry.rawFile !== entry.filePath && replyText.includes(entry.rawFile)) {
          replyText = replyText.replaceAll(entry.rawFile, entry.filePath)
        }
        const sf: SavedFile = { path: entry.filePath, id: res.id }
        newlySaved.push(sf)
        newlySavedInfo.push({
          file: sf,
          ...(entry.replaces && { replaces: entry.replaces }),
          ...(entry.rawReplaces && { rawReplaces: entry.rawReplaces }),
          ...bodyHashes(entry.op),
        })
        turn.done.saved = [...(turn.done.saved ?? []), sf]
        turn.done.saveKeys = [...(turn.done.saveKeys ?? []), key]
        if ("text" in entry.op) savedTexts.push(entry.op.text)
      }
    }
  }

  // Resolve earlier refusals against files genuinely saved on THIS step (never by order).
  if (turn.refused.length && newlySavedInfo.length) {
    const used = new Set<number>()
    const resolved = new Set<number>()
    const take = (refIdx: number, saveIdx: number) => { resolved.add(refIdx); used.add(saveIdx) }

    // Pass 1: exact same path (resolves non-badPath refusals including secret:true once really saved cleanly).
    for (let ri = 0; ri < turn.refused.length; ri++) {
      const r = turn.refused[ri]!
      if (r.forbidden || r.badPath || !r.path || r.path === "(hidden)") continue
      const si = newlySavedInfo.findIndex((s, i) => !used.has(i) && s.file.path === r.path)
      if (si >= 0) take(ri, si)
    }

    // Pass 2: badPath refusals matched explicitly via "replaces".
    for (let ri = 0; ri < turn.refused.length; ri++) {
      if (resolved.has(ri)) continue
      const r = turn.refused[ri]!
      if (r.forbidden || !r.badPath || !r.path) continue
      const si = newlySavedInfo.findIndex((s, i) => !used.has(i) && (s.replaces === r.path || s.rawReplaces === r.path))
      if (si >= 0) take(ri, si)
    }

    // Pass 3: badPath refusals matched by body textHash (ignoring YAML front matter).
    for (let si = 0; si < newlySavedInfo.length; si++) {
      if (used.has(si)) continue
      const s = newlySavedInfo[si]!
      if (!s.textHash) continue
      const cands: number[] = []
      for (let ri = 0; ri < turn.refused.length; ri++) {
        if (resolved.has(ri)) continue
        const r = turn.refused[ri]!
        if (!r.forbidden && r.badPath && r.textHash && r.textHash === s.textHash) cands.push(ri)
      }
      if (cands.length === 1) {
        take(cands[0]!, si)
      } else if (cands.length > 1) {
        const sk = pathKey(s.file.path)
        const byKey = sk ? cands.filter(ri => pathKey(turn.refused[ri]!.path) === sk) : []
        if (byKey.length === 1) take(byKey[0]!, si)
      }
    }

    // Pass 4: badPath refusals matched by unique normalized path stem (e.g. docs/beta.md -> skills/beta/SKILL.md).
    for (let si = 0; si < newlySavedInfo.length; si++) {
      if (used.has(si)) continue
      const s = newlySavedInfo[si]!
      const sk = pathKey(s.file.path)
      if (!sk) continue
      const cands: number[] = []
      for (let ri = 0; ri < turn.refused.length; ri++) {
        if (resolved.has(ri)) continue
        const r = turn.refused[ri]!
        if (!r.forbidden && r.badPath && r.path && pathKey(r.path) === sk) cands.push(ri)
      }
      if (cands.length === 1) take(cands[0]!, si)
    }

    // Pass 5: badPath refusals matched by unique strongest body line-hash overlap (>= 50% of refused lines).
    for (let si = 0; si < newlySavedInfo.length; si++) {
      if (used.has(si)) continue
      const s = newlySavedInfo[si]!
      if (!s.lineHashes?.length) continue
      const savedLines = new Set(s.lineHashes)
      let bestRi = -1
      let bestScore = 0
      let tied = false
      for (let ri = 0; ri < turn.refused.length; ri++) {
        if (resolved.has(ri)) continue
        const r = turn.refused[ri]!
        if (r.forbidden || !r.badPath || !r.lineHashes?.length) continue
        const hits = r.lineHashes.filter(h => savedLines.has(h)).length
        const ratio = hits / r.lineHashes.length
        if (hits > 0 && ratio >= 0.5) {
          if (ratio > bestScore) { bestScore = ratio; bestRi = ri; tied = false }
          else if (ratio === bestScore) { tied = true }
        }
      }
      if (bestRi >= 0 && !tied) take(bestRi, si)
    }

    turn.refused = turn.refused.filter((_, ri) => !resolved.has(ri))
  }
  for (const r of newlyRefused) {
    if (!turn.refused.some(e => e.path === r.path && e.error === r.error && !!e.forbidden === !!r.forbidden)) {
      turn.refused.push(r)
    }
  }

  return { replyText, newlySaved, newlyRefused, savedTexts }
}
