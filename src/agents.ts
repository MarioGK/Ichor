/**
 * Remembers every agent of a quest and every turn of a workspace's God, keeps their redacted transcripts gzipped
 * outside of the documents, refreshes running ones, and serves them to the owner over /agents/*.
 *
 * Also holds Ichor's side of the small agent that runs on each machine: one-time join codes, per-machine keys (stored
 * only as hashes), the lasting join log, WebSocket connections, the chunked never-twice command protocol, and
 * self-updates under /agent/*.
 */
import { Database } from "bun:sqlite"
import type { ServerWebSocket } from "bun"
import { createHash, timingSafeEqual } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, statSync } from "node:fs"
import { open, rename, rm } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { https, origin as configuredOrigin, sha, token, tooMany, type Me } from "./auth.ts"
import { hide, hideAsync } from "./secret.ts"
import { scrubEngineText } from "./owner-view.ts"
import { byAgent, type Ran } from "./servers.ts"
import { all, get, home, listen, newId, save, saveQuiet, show, terrascale } from "./store.ts"
import * as t3 from "./t3.ts"
import type { AgentRole, AgentRun, AgentState, Change, GodTurn, Project, Quest, Run, Server, Task } from "./types.ts"

// --- Limits and replaceable timings ---

export const MAX_AGENTS = 120
export const MAX_TURNS = 40
export const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024
export const MAX_MESSAGE_CHARS = 120_000
export const PAGE_MESSAGES = 60
export const PAGE_BYTES = 300 * 1024
export const PART_CHARS = 16_000

const LIVE_CACHE_MAX = 24
const LIVE_CACHE_TTL_MS = 60_000
const MAX_SAID_HASHES = 40
const MAX_SAID_IDS = 60
const TRANSCRIPT_ID_RE = /^[\w-]{4,80}$/

export const agentsTiming = {
  liveMs: 2_500,
  refreshMs: 2 * 60_000,
  tickMs: 5_000,
  retryWaits: [5_000, 15_000, 45_000, 120_000, 300_000, 900_000],
}

// --- Internal stored extensions on AgentRun / GodTurn (never sent to browsers) ---

type KeptAgent = AgentRun & {
  /** Short hashes of owner-written texts sent through agent.say, used to classify `who: "owner"`. */
  said?: string[]
  /** Processed agent.say ids for idempotency across resends and restarts. */
  saidIds?: string[]
  /** Timestamp when the transcript was last written. */
  capturedAt?: number
  /** True once the server confirmed the thread is gone, so retries stop. */
  missing?: boolean
}

type KeptTurn = GodTurn & {
  /** Thread turn ordinal (`ordinal:N`) captured for this God turn. */
  ordinal?: number
  capturedAt?: number
  missing?: boolean
}

export type StoredMessage = {
  turn: number
  who: "told" | "owner" | "agent"
  text: string
  cut?: boolean
  result?: Record<string, unknown>
}

export type AgentQuestion = {
  text: string
  count: number
}

export type StoredTranscript = {
  v: 1
  messages: StoredMessage[]
  size: number
  cut?: boolean
  omitted?: number
  cutWhy?: string
  pendingRequestCount?: number
  question?: AgentQuestion
}

// --- Gzipped transcript storage (TerraScale bucket or local folder, never as a doc kind or media) ---

const dir = `${home}/transcripts`
mkdirSync(dir, { recursive: true, mode: 0o700 })
// TerraScale takes no "-" in the name of a bucket.
const BUCKET = "ichor_transcripts"

let madeBucket: Promise<void> | undefined
function bucket() {
  madeBucket ??= terrascale!.files().createBucket(BUCKET).then(r => {
    if (!r.ok && r.error.status !== 409) throw new Error(`TerraScale Files does not give a bucket: ${r.error.code}`)
  }).catch(e => { madeBucket = undefined; throw e })
  return madeBucket.then(() => terrascale!.files().bucket(BUCKET))
}

async function writeTranscriptFile(id: string, data: StoredTranscript): Promise<void> {
  if (!TRANSCRIPT_ID_RE.test(id)) throw new Error("Invalid transcript id.")
  const gz = Bun.gzipSync(Buffer.from(JSON.stringify(data), "utf8"))
  if (terrascale) {
    const put = await (await bucket()).put(id, gz, { contentType: "application/gzip" })
    if (!put.ok) throw new Error(`TerraScale Files took no transcript: ${put.error.code}`)
    return
  }
  const dest = `${dir}/${id}`
  const part = `${dir}/${id}.${process.pid}.${Math.random().toString(36).slice(2)}.part`
  try {
    const f = await open(part, "w", 0o600)
    try {
      for (let at = 0; at < gz.byteLength;) at += (await f.write(gz, at)).bytesWritten
    } finally { await f.close() }
    await rename(part, dest)
  } finally { await rm(part, { force: true }) }
}

export async function readTranscriptFile(id: string | undefined): Promise<StoredTranscript | undefined> {
  if (!id || !TRANSCRIPT_ID_RE.test(id)) return
  let bytes: Uint8Array<ArrayBuffer> | undefined
  if (terrascale) {
    const r = await (await bucket()).get(id, {}).catch(() => undefined)
    if (r?.ok && r.data.body) {
      bytes = new Uint8Array(await new Response(r.data.body).arrayBuffer())
    }
  }
  if (!bytes) {
    const file = Bun.file(`${dir}/${id}`)
    if (await file.exists()) bytes = new Uint8Array(await file.arrayBuffer())
  }
  if (!bytes) return
  try {
    const json = new TextDecoder().decode(Bun.gunzipSync(bytes))
    const parsed = JSON.parse(json) as StoredTranscript
    if (parsed && Array.isArray(parsed.messages)) return parsed
  } catch (e) {
    console.warn(`Transcript ${id} could not be read:`, e instanceof Error ? e.message : e)
  }
}

export async function deleteTranscriptFile(id: string | undefined): Promise<void> {
  if (!id || !TRANSCRIPT_ID_RE.test(id)) return
  if (terrascale) {
    await (await bucket()).delete(id).catch(() => {})
  }
  await rm(`${dir}/${id}`, { force: true }).catch(() => {})
}

// --- Hashing, message normalization, result extraction, diff-safe splitting ---

const textHash = (s: string) => Bun.hash(s.trim()).toString(36)
const plainWhy = (why?: string) => why ? scrubEngineText(hide(why).replace(/\s+/g, " ").trim()).slice(0, 240) || undefined : undefined
const utf8Len = (s: string) => Buffer.byteLength(s, "utf8")

/** Assigns a turn ordinal to each raw message using `runId` (`ordinal:N`) with fallback for messages without `runId`. */
export function assignTurns(raw: readonly t3.ThreadMessage[]): number[] {
  const explicit = raw.map(m => {
    const hit = typeof m.runId === "string" ? /ordinal:(\d+)$/.exec(m.runId) : null
    return hit ? Number(hit[1]) : undefined
  })
  const out = new Array<number>(raw.length)
  let cur = 0
  for (let i = 0; i < raw.length; i++) {
    if (explicit[i] !== undefined) {
      cur = explicit[i]!
    } else if (raw[i]!.role === "user") {
      let nextOrd: number | undefined
      for (let j = i + 1; j < raw.length && raw[j]!.role !== "user"; j++) {
        if (explicit[j] !== undefined) { nextOrd = explicit[j]; break }
      }
      cur = nextOrd ?? (cur + 1)
    } else if (cur === 0) {
      cur = 1
    }
    out[i] = cur
  }
  return out
}

/**
 * Extracts the JSON object of the last ```json fenced block (or a pure JSON object message) using `t3.answer`,
 * and returns the remaining text without repeating that JSON block.
 */
export function splitResult(raw: string): { text: string; result?: Record<string, unknown> } {
  const trimmed = raw.trim()
  if (!trimmed) return { text: "" }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const obj = t3.answer<Record<string, unknown>>(trimmed)
    if (obj) return { text: "", result: obj }
  }
  const fenceStarts = [...raw.matchAll(/^[ \t]*```json[ \t]*\r?\n/gim)]
  for (let k = fenceStarts.length - 1; k >= 0; k--) {
    const m = fenceStarts[k]!
    const fenceStart = m.index!
    const bodyStart = fenceStart + m[0].length
    const rest = raw.slice(bodyStart)
    const closings = [...rest.matchAll(/\r?\n[ \t]*```[ \t]*(?=\r?\n|$)/g)]
    for (let j = closings.length - 1; j >= 0; j--) {
      const c = closings[j]!
      const inner = rest.slice(0, c.index!)
      const cleanInner = inner.trim()
      if (!cleanInner.startsWith("{") || !cleanInner.endsWith("}")) continue
      const obj = t3.answer<Record<string, unknown>>(inner)
      if (obj) {
        const fenceEnd = bodyStart + c.index! + c[0].length
        const before = raw.slice(0, fenceStart).trimEnd()
        const after = raw.slice(fenceEnd).trimStart()
        const text = before && after ? `${before}\n\n${after}` : (before || after)
        return { text, result: obj }
      }
    }
  }
  return { text: raw }
}

/** Finds all fenced ```diff blocks as [start, end] offsets in `text`. */
function findDiffBlocks(text: string): [number, number][] {
  const blocks: [number, number][] = []
  const lines = text.split("\n")
  let off = 0
  let inDiff = false
  let inOther = false
  let start = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const nextOff = off + line.length + (i < lines.length - 1 ? 1 : 0)
    const open = /^[ \t]*```([^\r\n]*)\r?$/.exec(line)
    if (open) {
      const info = open[1]!.trim().toLowerCase()
      if (!inDiff && !inOther) {
        if (info === "diff" || info.startsWith("diff ")) {
          inDiff = true
          start = off
        } else {
          inOther = true
        }
      } else if (!info) {
        if (inDiff) {
          blocks.push([start, nextOff])
          inDiff = false
        } else {
          inOther = false
        }
      }
    }
    off = nextOff
  }
  if (inDiff) blocks.push([start, text.length])
  return blocks
}

/**
 * Splits a message's text deterministically into parts of ~`maxChars`.
 * Concatenating all parts yields the exact original text.
 * Short/medium ```diff blocks stay whole; huge ```diff blocks are cut at the end of a line.
 */
export function splitParts(text: string, maxChars = PART_CHARS): string[] {
  if (text.length <= maxChars) return [text]
  const diffs = findDiffBlocks(text)
  const parts: string[] = []
  let pos = 0
  const slack = Math.min(8_000, Math.floor(maxChars / 2))

  while (pos < text.length) {
    if (text.length - pos <= maxChars) {
      parts.push(text.slice(pos))
      break
    }
    let end = pos + maxChars
    const hit = diffs.find(([s, e]) => s < end && e > end)
    if (hit) {
      const [bStart, bEnd] = hit
      if (bEnd - pos <= maxChars + slack) {
        // Keep this ```diff block whole in the current part.
        end = bEnd
      } else if (bStart > pos && bEnd - bStart <= maxChars + slack) {
        // End right before the ```diff block so it stays whole in the next part.
        end = bStart
      } else {
        // Huge diff block: cut at the end of a line inside the block.
        const nl = text.lastIndexOf("\n", end - 1)
        if (nl >= pos) end = nl + 1
      }
    } else {
      const nl = text.lastIndexOf("\n", end - 1)
      if (nl >= pos + Math.floor(maxChars * 0.5)) {
        end = nl + 1
      } else {
        const sp = text.lastIndexOf(" ", end - 1)
        if (sp >= pos + Math.floor(maxChars * 0.75)) end = sp + 1
      }
    }
    if (end <= pos) end = Math.min(text.length, pos + maxChars)
    parts.push(text.slice(pos, end))
    pos = end
  }
  return parts
}

/** Cuts a single message to at most `maxChars`, cutting at a line end inside ```diff blocks. */
function trimMessageText(text: string, maxChars = MAX_MESSAGE_CHARS): { text: string; cut: boolean } {
  if (text.length <= maxChars) return { text, cut: false }
  const diffs = findDiffBlocks(text)
  let end = maxChars
  const hit = diffs.find(([s, e]) => s < end && e > end)
  if (hit) {
    const nl = text.lastIndexOf("\n", end - 1)
    if (nl > 0) end = nl + 1
  } else {
    const nl = text.lastIndexOf("\n", end - 1)
    if (nl >= Math.floor(maxChars * 0.8)) end = nl + 1
  }
  return { text: text.slice(0, end), cut: true }
}

function messageBytes(m: StoredMessage): number {
  return utf8Len(m.text) + (m.result ? utf8Len(JSON.stringify(m.result)) : 0)
}

function extractQuestion(
  thread: t3.ThreadShown["thread"] | undefined,
  messages: readonly StoredMessage[],
): AgentQuestion | undefined {
  const count = thread?.pendingRequestCount ?? 0
  if (!count) return
  if (Array.isArray(thread?.pendingRequests) && thread.pendingRequests.length) {
    const first = thread.pendingRequests[0]
    if (typeof first === "string" && first.trim()) return { text: hide(first).trim().slice(0, 2_000), count }
    if (first && typeof first === "object") {
      const rec = first as Record<string, unknown>
      const raw = [rec.question, rec.prompt, rec.message, rec.title, rec.text].find(v => typeof v === "string" && v.trim()) as string | undefined
      if (raw) return { text: hide(raw).trim().slice(0, 2_000), count }
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.who === "agent" && m.text.trim()) {
      const prose = m.text.replace(/```[\s\S]*?```/g, "").trim()
      const paras = prose.split(/\n{2,}/).map(p => p.trim()).filter(Boolean)
      const ask = [...paras].reverse().find(p => p.includes("?")) ?? paras.at(-1) ?? m.text.trim()
      return { text: ask.slice(0, 600), count }
    }
  }
  return { text: "The agent is waiting for your answer.", count }
}

/** Builds a redacted, size-bounded transcript from raw `t3 thread show` output. */
export async function buildTranscript(
  shown: t3.ThreadShown,
  opts: { isGod?: boolean; ordinal?: number; ownerHashes?: Set<string>; reduced?: boolean } = {},
): Promise<{ transcript: StoredTranscript; ordinal?: number }> {
  const raw = shown.messages ?? []
  const turns = assignTurns(raw)
  let selectedOrdinal = opts.ordinal
  const indices: number[] = []

  if (opts.isGod) {
    if (selectedOrdinal === undefined || (turns.length && !turns.includes(selectedOrdinal))) {
      selectedOrdinal = turns.length ? turns[turns.length - 1] : undefined
    }
    for (let i = 0; i < raw.length; i++) {
      if (selectedOrdinal === undefined || turns[i] === selectedOrdinal) indices.push(i)
    }
  } else {
    for (let i = 0; i < raw.length; i++) indices.push(i)
  }

  const allMsgs: StoredMessage[] = []
  let anyCut = Boolean(opts.reduced)
  for (let idx = 0; idx < indices.length; idx++) {
    const origIdx = indices[idx]!
    const m = raw[origIdx]!
    const turn = turns[origIdx] ?? 1
    const hidden = await hideAsync(typeof m.text === "string" ? m.text : "")
    let who: StoredMessage["who"]
    if (m.role === "assistant") {
      who = "agent"
    } else if (!opts.isGod && origIdx > 0 && opts.ownerHashes?.has(textHash(hidden))) {
      who = "owner"
    } else {
      who = "told"
    }
    let body = hidden
    let result: Record<string, unknown> | undefined
    if (who === "agent") {
      const split = splitResult(hidden)
      body = split.text
      result = split.result
    }
    const trimmed = trimMessageText(body, MAX_MESSAGE_CHARS)
    if (trimmed.cut) anyCut = true
    allMsgs.push({
      turn,
      who,
      text: trimmed.text,
      ...(trimmed.cut && { cut: true }),
      ...(result && { result }),
    })
  }

  // Enforce 2 MB total text limit: keep the first message and the newest ones.
  let totalBytes = 0
  for (const m of allMsgs) totalBytes += messageBytes(m)
  let kept = allMsgs
  let omitted = 0
  if (totalBytes > MAX_TRANSCRIPT_BYTES && allMsgs.length > 0) {
    anyCut = true
    const first = allMsgs[0]!
    let used = messageBytes(first)
    const tail: StoredMessage[] = []
    for (let i = allMsgs.length - 1; i >= 1; i--) {
      const m = allMsgs[i]!
      const sz = messageBytes(m)
      if (used + sz <= MAX_TRANSCRIPT_BYTES) {
        tail.push(m)
        used += sz
      } else {
        break
      }
    }
    tail.reverse()
    kept = [first, ...tail]
    omitted = allMsgs.length - kept.length
    totalBytes = used
  }

  const reasons: string[] = []
  if (opts.reduced) reasons.push("Earlier messages were left out because the thread output exceeded 8 MB.")
  if (omitted > 0) reasons.push(`${omitted} older message${omitted === 1 ? "" : "s"} left out to stay within the 2 MB limit.`)
  if (kept.some(m => m.cut)) reasons.push("Long messages were shortened to 120,000 characters.")

  const question = extractQuestion(shown.thread, kept)
  const transcript: StoredTranscript = {
    v: 1,
    messages: kept,
    size: totalBytes,
    ...(anyCut && { cut: true }),
    ...(omitted > 0 && { omitted }),
    ...(reasons.length && { cutWhy: reasons.join(" ") }),
    ...(shown.thread.pendingRequestCount ? { pendingRequestCount: shown.thread.pendingRequestCount } : {}),
    ...(question && { question }),
  }
  return { transcript, ordinal: selectedOrdinal }
}

// --- Engine hints & owner-say tracking ---

type EndHint = { state: AgentState; why?: string; at: number }
const agentHints = new Map<string, EndHint>()
const godHints = new Map<string, EndHint>()

/** Called by quests.ts right before ending/replacing a run when it knows the exact end state and plain reason. */
export function noteAgentEnd(questId: string, thread: string | undefined, state: AgentState, why?: string) {
  if (!thread) return
  agentHints.set(`${questId}\0${thread}`, { state, why: plainWhy(why), at: Date.now() })
}

/** Called by god.ts right before ending/clearing a God turn when it knows the exact end state and plain reason. */
export function noteGodEnd(projectId: string, started: number | undefined, state: AgentState, why?: string) {
  if (!started) return
  godHints.set(`${projectId}\0${started}`, { state, why: plainWhy(why), at: Date.now() })
}

function consumeHint(map: Map<string, EndHint>, key: string): EndHint | undefined {
  const h = map.get(key)
  if (!h) return
  map.delete(key)
  return Date.now() - h.at < 60_000 ? h : undefined
}

const inFlightSayIds = new Set<string>()

/** Checks whether an agent.say id has already been accepted (in flight or persisted). */
export function hasOwnerSayId(questId: string, thread: string, id: string): boolean {
  if (inFlightSayIds.has(`${questId}\0${thread}\0${id}`)) return true
  const q = get("quest", questId)
  const rec = (q?.agents as KeptAgent[] | undefined)?.find(a => a.thread === thread)
  return Boolean(rec?.saidIds?.includes(id))
}

export function beginOwnerSayId(questId: string, thread: string, id: string): boolean {
  const key = `${questId}\0${thread}\0${id}`
  if (inFlightSayIds.has(key) || hasOwnerSayId(questId, thread, id)) return false
  inFlightSayIds.add(key)
  return true
}

export function cancelOwnerSayId(questId: string, thread: string, id: string) {
  inFlightSayIds.delete(`${questId}\0${thread}\0${id}`)
}

/** Persists the owner-written text hash (for `who: "owner"`) and optional idempotency id on the agent record. */
export function recordOwnerSay(questId: string, thread: string, cleanText: string, id?: string) {
  if (id) inFlightSayIds.delete(`${questId}\0${thread}\0${id}`)
  const q = get("quest", questId)
  if (!q) return
  const agents = agentsOfQuest(q)
  const idx = agents.findIndex(a => a.thread === thread)
  if (idx < 0) return
  const cur = agents[idx]!
  const h = textHash(cleanText)
  const said = cur.said?.includes(h) ? cur.said : [...(cur.said ?? []), h].slice(-MAX_SAID_HASHES)
  const saidIds = id && !cur.saidIds?.includes(id) ? [...(cur.saidIds ?? []), id].slice(-MAX_SAID_IDS) : cur.saidIds
  if (said === cur.said && saidIds === cur.saidIds) return
  agents[idx] = { ...cur, said, ...(saidIds && { saidIds }) }
  saveQuestAgents(q, agents)
}

// --- Synthesizing legacy records and cleaning public output ---

function publicAgent(a: KeptAgent): AgentRun {
  return {
    thread: a.thread,
    role: a.role,
    ...(a.n !== undefined && { n: a.n }),
    ...(a.round !== undefined && { round: a.round }),
    server: a.server,
    model: a.model,
    ...(a.branch && { branch: a.branch }),
    started: a.started,
    ...(a.ended !== undefined && { ended: a.ended }),
    state: a.state,
    ...(a.why && { why: plainWhy(a.why) }),
    ...(a.size !== undefined && { size: a.size }),
    ...(a.cut && { cut: true }),
  }
}

function publicTurn(t: KeptTurn): GodTurn & { role: "god" } {
  return {
    role: "god",
    started: t.started,
    ...(t.ended !== undefined && { ended: t.ended }),
    thread: t.thread,
    server: t.server,
    model: t.model,
    ...(t.room && { room: t.room }),
    state: t.state,
    ...(t.why && { why: plainWhy(t.why) }),
    ...(t.size !== undefined && { size: t.size }),
    ...(t.cut && { cut: true }),
  }
}

function inferStateFromRun(r: Run, q: Quest, p?: Project): AgentState {
  if (!r.ended) {
    if (p?.archived || q.state === "stopped") return "stopped"
    return "running"
  }
  return "done"
}

/** All known agents of a quest in order of start, synthesizing records for legacy quests from before this change. */
export function agentsOfQuest(q: Quest, tasks = all("task").filter(t => t.quest === q.id)): KeptAgent[] {
  const p = get("project", q.project)
  const byThread = new Map<string, KeptAgent>()
  for (const a of (q.agents ?? []) as KeptAgent[]) byThread.set(a.thread, a)

  const addFallback = (r: Run | undefined, role: AgentRole, extra: { n?: number; round?: number } = {}) => {
    if (!r?.thread || byThread.has(r.thread)) return
    byThread.set(r.thread, {
      thread: r.thread,
      role,
      ...extra,
      server: r.server,
      model: r.model,
      ...(r.branch && { branch: r.branch }),
      started: r.started,
      ...(r.ended !== undefined && { ended: r.ended }),
      state: inferStateFromRun(r, q, p),
    })
  }

  addFallback(q.leader, "leader")
  if (q.short?.by) addFallback(q.short.by, "judge", { round: q.round })
  addFallback(q.judge, q.short ? "short" : "judge", { round: q.round })
  for (const t of tasks) {
    addFallback(t.run, t.role ?? "builder", { n: t.n })
    addFallback(t.check, "check", { n: t.n })
  }

  return [...byThread.values()].sort((a, b) => a.started - b.started || a.thread.localeCompare(b.thread))
}

/** The God's second thread, for turns with a member's words. */
const second = (p: Project): Record<string, Run> => p.memberGod ? { members: p.memberGod } : {}

/** All known God turns of a workspace in order of start, synthesizing from the live runs when there are none. */
export function turnsOfProject(p: Project): KeptTurn[] {
  const byStarted = new Map<number, KeptTurn>()
  for (const t of (p.godTurns ?? []) as KeptTurn[]) byStarted.set(t.started, t)

  const addFallback = (r: Run | undefined, room?: string) => {
    if (!r?.thread || byStarted.has(r.started)) return
    byStarted.set(r.started, {
      started: r.started,
      ...(r.ended !== undefined && { ended: r.ended }),
      thread: r.thread,
      server: r.server,
      model: r.model,
      ...(room && { room }),
      state: r.ended ? "done" : p.archived ? "stopped" : "running",
    })
  }
  addFallback(p.god)
  for (const [room, run] of Object.entries(second(p))) addFallback(run, room)

  return [...byStarted.values()].sort((a, b) => a.started - b.started)
}

// --- Store listener: tracks starts, updates, ends, replacements, retries, short checks, stopped & archived ---

type QuestSnap = {
  state: Quest["state"]
  leader?: Run
  judge?: Run
  short?: boolean
  shortBy?: string
  round: number
}
type TaskSnap = {
  quest: string
  n: number
  role?: Task["role"]
  state: Task["state"]
  run?: Run
  check?: Run
}
type ProjectSnap = {
  archived?: number
  god?: Run
  halls: Record<string, Run>
}

const prevQuests = new Map<string, QuestSnap>()
const prevTasks = new Map<string, TaskSnap>()
const prevProjects = new Map<string, ProjectSnap>()
const savingSelf = new Set<string>()

function snapQuest(q: Quest): QuestSnap {
  return { state: q.state, leader: q.leader, judge: q.judge, short: !!q.short, shortBy: q.short?.by?.thread, round: q.round }
}
function snapTask(t: Task): TaskSnap {
  return { quest: t.quest, n: t.n, role: t.role, state: t.state, run: t.run, check: t.check }
}
function snapProject(p: Project): ProjectSnap {
  return { archived: p.archived, god: p.god, halls: second(p) }
}

function trimAgents(agents: KeptAgent[]): KeptAgent[] {
  if (agents.length <= MAX_AGENTS) return agents
  // Keep running agents and newest ended agents up to MAX_AGENTS.
  const sorted = [...agents].sort((a, b) => a.started - b.started || a.thread.localeCompare(b.thread))
  const out = [...sorted]
  while (out.length > MAX_AGENTS) {
    const dropIdx = out.findIndex(a => a.state !== "running")
    if (dropIdx >= 0) out.splice(dropIdx, 1)
    else out.shift()
  }
  return out
}

function saveQuestAgents(q: Quest, agents: KeptAgent[]) {
  const trimmed = trimAgents(agents)
  const latest = get("quest", q.id)
  if (!latest) return
  if (JSON.stringify(latest.agents ?? []) === JSON.stringify(trimmed)) return
  const key = `quest:${q.id}`
  savingSelf.add(key)
  try {
    const updated = { ...latest, agents: trimmed }
    prevQuests.set(q.id, snapQuest(updated))
    saveQuiet("quest", updated)
  } finally {
    savingSelf.delete(key)
  }
}

function saveProjectTurns(p: Project, turns: KeptTurn[]) {
  const sorted = [...turns].sort((a, b) => a.started - b.started)
  const dropped = sorted.length > MAX_TURNS ? sorted.slice(0, sorted.length - MAX_TURNS) : []
  const kept = sorted.length > MAX_TURNS ? sorted.slice(-MAX_TURNS) : sorted
  const latest = get("project", p.id)
  if (!latest) return
  if (JSON.stringify(latest.godTurns ?? []) === JSON.stringify(kept)) return
  const key = `project:${p.id}`
  savingSelf.add(key)
  try {
    const updated = { ...latest, godTurns: kept }
    prevProjects.set(p.id, snapProject(updated))
    saveQuiet("project", updated)
  } finally {
    savingSelf.delete(key)
  }
  for (const d of dropped) {
    if (d.transcript) void deleteTranscriptFile(d.transcript)
  }
}

function inferEndedState(q: Quest, role: AgentRole, n?: number, since = 0): { state: AgentState; why?: string } {
  const p = get("project", q.project)
  if (p?.archived) return { state: "stopped", why: "The workspace was archived." }
  if (q.state === "stopped") return { state: "stopped", why: "Stopped by the owner." }
  // Inspect recent events (newest first, within last 10s) for lost/failed cause.
  const now = Date.now()
  for (let i = (q.events?.length ?? 0) - 1; i >= 0; i--) {
    const ev = q.events![i]!
    if (now - ev.at > 15_000 || ev.at < since) break
    const matchesTask = n !== undefined ? ev.n === n : ev.n === undefined
    if (ev.what === "lost") {
      const matchesWho =
        (role === "leader" && ev.who === "leader")
        || ((role === "judge" || role === "short") && ev.who === "judge")
        || (role === "check" && ev.who === "check" && matchesTask)
        || (["builder", "scout", "tester", "repair"].includes(role) && ev.who === "task" && matchesTask)
      if (matchesWho) {
        return { state: ev.cause === "server" ? "lost" : "failed", why: plainWhy(ev.why) }
      }
    }
    if (ev.what === "again" && matchesTask && ["builder", "scout", "tester", "repair"].includes(role)) {
      return { state: "failed", why: plainWhy(ev.why) }
    }
  }
  return { state: "done" }
}

/** Upserts a run into `agents` (one thread = one agent) and returns whether capture should be scheduled. */
function applyRun(
  q: Quest,
  agents: KeptAgent[],
  run: Run,
  role: AgentRole,
  extra: { n?: number; round?: number } = {},
): { changed: boolean; endedNow?: KeptAgent } {
  const idx = agents.findIndex(a => a.thread === run.thread)
  const p = get("project", q.project)
  const isOver = Boolean(run.ended || p?.archived || q.state === "stopped")

  if (idx < 0) {
    const hint = isOver ? consumeHint(agentHints, `${q.id}\0${run.thread}`) : undefined
    const inferred = isOver && !hint ? inferEndedState(q, role, extra.n, run.started) : undefined
    const rec: KeptAgent = {
      thread: run.thread,
      role,
      ...(extra.n !== undefined && { n: extra.n }),
      ...(extra.round !== undefined && { round: extra.round }),
      server: run.server,
      model: run.model,
      ...(run.branch && { branch: run.branch }),
      started: run.started,
      ...(isOver && { ended: run.ended ?? Date.now() }),
      state: isOver ? (hint?.state ?? inferred!.state) : "running",
      ...((hint?.why ?? inferred?.why) && { why: hint?.why ?? inferred?.why }),
    }
    agents.push(rec)
    return { changed: true, endedNow: isOver ? rec : undefined }
  }

  const cur = agents[idx]!
  if (!isOver) {
    // Same thread resumed (e.g., sendBack or agent.say) or metadata updated while running.
    const next: KeptAgent = {
      ...cur,
      server: run.server,
      model: run.model,
      ...(run.branch && { branch: run.branch }),
      state: "running",
      ended: undefined,
      why: undefined,
      missing: undefined,
    }
    if (cur.state !== "running" || cur.ended !== undefined || cur.server !== next.server || cur.model !== next.model || cur.branch !== next.branch) {
      agents[idx] = next
      return { changed: true }
    }
    return { changed: false }
  }

  // Run has ended. Only transition if it was previously running (never clobber an already-ended run like short.by).
  if (cur.state === "running") {
    const hint = consumeHint(agentHints, `${q.id}\0${run.thread}`)
    const inferred = !hint ? inferEndedState(q, cur.role, cur.n, cur.started) : undefined
    const next: KeptAgent = {
      ...cur,
      ended: run.ended ?? Date.now(),
      state: hint?.state ?? inferred!.state,
      ...(hint?.why ?? inferred?.why ? { why: hint?.why ?? inferred?.why } : { why: undefined }),
    }
    agents[idx] = next
    return { changed: true, endedNow: next }
  }
  return { changed: false }
}

/** Marks a previously-running thread as ended when its field was cleared or replaced by another thread. */
function markReplacedRun(q: Quest, agents: KeptAgent[], prevRun: Run | undefined): { changed: boolean; endedNow?: KeptAgent } {
  if (!prevRun?.thread) return { changed: false }
  const idx = agents.findIndex(a => a.thread === prevRun.thread)
  if (idx < 0) return { changed: false }
  const cur = agents[idx]!
  if (cur.state !== "running") return { changed: false }
  const hint = consumeHint(agentHints, `${q.id}\0${prevRun.thread}`)
  const inferred = !hint ? inferEndedState(q, cur.role, cur.n, cur.started) : undefined
  const next: KeptAgent = {
    ...cur,
    ended: Date.now(),
    state: hint?.state ?? inferred!.state,
    ...(hint?.why ?? inferred?.why ? { why: hint?.why ?? inferred?.why } : { why: undefined }),
  }
  agents[idx] = next
  return { changed: true, endedNow: next }
}

function onQuestChange(q: Quest) {
  if (savingSelf.has(`quest:${q.id}`)) return
  const prev = prevQuests.get(q.id)
  prevQuests.set(q.id, snapQuest(q))

  const hasRuns = Boolean(q.leader || q.judge || q.agents?.length || prev?.leader || prev?.judge)
  if (!hasRuns) return

  const agents = [...((q.agents ?? []) as KeptAgent[])]
  let changed = false
  const toCapture: KeptAgent[] = []

  const note = (res: { changed: boolean; endedNow?: KeptAgent }) => {
    if (res.changed) changed = true
    if (res.endedNow) toCapture.push(res.endedNow)
  }

  // Leader replaced/cleared
  if (prev?.leader && prev.leader.thread !== q.leader?.thread) {
    note(markReplacedRun(q, agents, prev.leader))
  }
  if (q.leader) {
    note(applyRun(q, agents, q.leader, "leader"))
  }

  // Judge / short check replaced/cleared
  if (prev?.judge && prev.judge.thread !== q.judge?.thread) {
    note(markReplacedRun(q, agents, prev.judge))
  }
  if (q.judge) {
    const isShort = Boolean(q.short && q.judge.thread !== q.short.by?.thread)
    note(applyRun(q, agents, q.judge, isShort ? "short" : "judge", { round: q.round }))
  }

  // If quest was stopped or delivered, close any still-running agents on it.
  if (q.state === "stopped" || q.state === "delivered") {
    for (let i = 0; i < agents.length; i++) {
      const a = agents[i]!
      if (a.state !== "running") continue
      const hint = consumeHint(agentHints, `${q.id}\0${a.thread}`)
      const next: KeptAgent = {
        ...a,
        ended: Date.now(),
        state: hint?.state ?? (q.state === "stopped" ? "stopped" : "done"),
        ...(hint?.why ? { why: hint.why } : q.state === "stopped" ? { why: "Stopped by the owner." } : {}),
      }
      agents[i] = next
      changed = true
      toCapture.push(next)
    }
  }

  if (changed) saveQuestAgents(q, agents)
  for (const a of toCapture) enqueueQuestCapture(q.id, a.thread)
}

function onTaskChange(t: Task) {
  const prev = prevTasks.get(t.id)
  prevTasks.set(t.id, snapTask(t))
  const q = get("quest", t.quest)
  if (!q) return

  const hasRuns = Boolean(t.run || t.check || prev?.run || prev?.check)
  if (!hasRuns) return

  const agents = [...((q.agents ?? []) as KeptAgent[])]
  let changed = false
  const toCapture: KeptAgent[] = []
  const note = (res: { changed: boolean; endedNow?: KeptAgent }) => {
    if (res.changed) changed = true
    if (res.endedNow) toCapture.push(res.endedNow)
  }

  if (prev?.run && prev.run.thread !== t.run?.thread) {
    note(markReplacedRun(q, agents, prev.run))
  }
  if (t.run) {
    note(applyRun(q, agents, t.run, t.role ?? "builder", { n: t.n }))
  }

  if (prev?.check && prev.check.thread !== t.check?.thread) {
    note(markReplacedRun(q, agents, prev.check))
  }
  if (t.check) {
    note(applyRun(q, agents, t.check, "check", { n: t.n }))
  }

  if (changed) saveQuestAgents(q, agents)
  for (const a of toCapture) enqueueQuestCapture(q.id, a.thread)
}

function onProjectChange(p: Project) {
  if (savingSelf.has(`project:${p.id}`)) return
  const prev = prevProjects.get(p.id)
  prevProjects.set(p.id, snapProject(p))

  const turns = [...((p.godTurns ?? []) as KeptTurn[])]
  let changed = false
  const toCapture: number[] = []

  const syncGodRun = (curRun: Run | undefined, prevRun: Run | undefined, room?: string) => {
    // Previous running turn cleared or replaced by a new turn
    if (prevRun && (!curRun || curRun.started !== prevRun.started || curRun.thread !== prevRun.thread)) {
      const idx = turns.findIndex(t => t.started === prevRun.started && t.thread === prevRun.thread)
      if (idx >= 0 && turns[idx]!.state === "running") {
        const hint = consumeHint(godHints, `${p.id}\0${prevRun.started}`)
        turns[idx] = {
          ...turns[idx]!,
          ended: Date.now(),
          state: hint?.state ?? (p.archived ? "stopped" : "failed"),
          ...(hint?.why ? { why: hint.why } : p.archived ? { why: "The workspace was archived." } : {}),
        }
        changed = true
        toCapture.push(turns[idx]!.started)
      }
    }
    if (!curRun?.thread) return
    const isOver = Boolean(curRun.ended || p.archived)
    const idx = turns.findIndex(t => t.started === curRun.started && t.thread === curRun.thread)
    if (idx < 0) {
      // Only record a new turn if it is running or just transitioned in this process (avoid re-recording old pre-existing ended runs).
      const isNew = !isOver || (prevRun && (prevRun.started !== curRun.started || prevRun.thread !== curRun.thread || !prevRun.ended))
      if (!isNew) return
      const hint = isOver ? consumeHint(godHints, `${p.id}\0${curRun.started}`) : undefined
      const rec: KeptTurn = {
        started: curRun.started,
        ...(isOver && { ended: curRun.ended ?? Date.now() }),
        thread: curRun.thread,
        server: curRun.server,
        model: curRun.model,
        ...(room && { room }),
        state: isOver ? (hint?.state ?? (p.archived ? "stopped" : "done")) : "running",
        ...(hint?.why && { why: hint.why }),
      }
      turns.push(rec)
      changed = true
      if (isOver) toCapture.push(rec.started)
      return
    }
    const cur = turns[idx]!
    if (isOver && cur.state === "running") {
      const hint = consumeHint(godHints, `${p.id}\0${curRun.started}`)
      turns[idx] = {
        ...cur,
        ended: curRun.ended ?? Date.now(),
        state: hint?.state ?? (p.archived ? "stopped" : "done"),
        ...(hint?.why ? { why: hint.why } : p.archived ? { why: "The workspace was archived." } : {}),
      }
      changed = true
      toCapture.push(cur.started)
    }
  }

  syncGodRun(p.god, prev?.god, undefined)
  const roomIds = new Set([...Object.keys(second(p)), ...Object.keys(prev?.halls ?? {})])
  for (const room of roomIds) {
    syncGodRun(second(p)[room], prev?.halls?.[room], room)
  }

  if (changed) saveProjectTurns(p, turns)
  for (const started of toCapture) enqueueGodCapture(p.id, started)

  // If project was archived, close any running agents on its quests.
  if (p.archived && !prev?.archived) {
    for (const q of all("quest")) {
      if (q.project !== p.id || !q.agents?.length) continue
      const agents = [...(q.agents as KeptAgent[])]
      let qChanged = false
      const ended: string[] = []
      for (let i = 0; i < agents.length; i++) {
        if (agents[i]!.state !== "running") continue
        agents[i] = { ...agents[i]!, ended: Date.now(), state: "stopped", why: "The workspace was archived." }
        qChanged = true
        ended.push(agents[i]!.thread)
      }
      if (qChanged) saveQuestAgents(q, agents)
      for (const th of ended) enqueueQuestCapture(q.id, th)
    }
  }
}

function onChange(c: Change) {
  if ("gone" in c) {
    if (c.kind === "quest") prevQuests.delete(c.gone)
    else if (c.kind === "task") prevTasks.delete(c.gone)
    else if (c.kind === "project") {
      prevProjects.delete(c.gone)
    }
    return
  }
  if (c.kind === "quest") onQuestChange(c.doc)
  else if (c.kind === "task") onTaskChange(c.doc)
  else if (c.kind === "project") onProjectChange(c.doc)
}

// --- Background transcript capture, retry queue, and 2-minute live refresh ---

type CaptureJob =
  | { kind: "quest"; questId: string; thread: string; tries: number; due: number; final: boolean }
  | { kind: "god"; projectId: string; started: number; tries: number; due: number; final: boolean }

const queue = new Map<string, CaptureJob>()
const capturing = new Set<string>()
const lastRefresh = new Map<string, number>()

function enqueueQuestCapture(questId: string, thread: string, final = true) {
  const key = `q:${questId}:${thread}`
  const existing = queue.get(key)
  if (existing) {
    existing.final = existing.final || final
    existing.due = Math.min(existing.due, Date.now())
    return
  }
  queue.set(key, { kind: "quest", questId, thread, tries: 0, due: Date.now(), final })
  void drainQueue()
}

function enqueueGodCapture(projectId: string, started: number, final = true) {
  const key = `g:${projectId}:${started}`
  const existing = queue.get(key)
  if (existing) {
    existing.final = existing.final || final
    existing.due = Math.min(existing.due, Date.now())
    return
  }
  queue.set(key, { kind: "god", projectId, started, tries: 0, due: Date.now(), final })
  void drainQueue()
}

async function runQuestCapture(questId: string, thread: string): Promise<"done" | "retry" | "gone"> {
  const q = get("quest", questId)
  if (!q) return "done"
  const agents = [...((q.agents ?? []) as KeptAgent[])]
  const idx = agents.findIndex(a => a.thread === thread)
  if (idx < 0) return "done"
  const agent = agents[idx]!
  const s = get("server", agent.server)
  if (!s) return "gone"

  const res = await t3.fetchMessages(s, thread)
  if (!res.ok) {
    if (res.gone) {
      const curQ = get("quest", questId)
      if (curQ?.agents) {
        const curAgents = [...(curQ.agents as KeptAgent[])]
        const curIdx = curAgents.findIndex(a => a.thread === thread)
        if (curIdx >= 0 && !curAgents[curIdx]!.missing) {
          curAgents[curIdx] = { ...curAgents[curIdx]!, missing: true }
          saveQuestAgents(curQ, curAgents)
        }
      }
      return "gone"
    }
    return "retry"
  }

  const ownerHashes = new Set(agent.said ?? [])
  const { transcript } = await buildTranscript(res.data, { isGod: false, ownerHashes, reduced: res.reduced })

  // Refresh after async work
  const curQ = get("quest", questId)
  if (!curQ) return "done"
  const curAgents = [...((curQ.agents ?? []) as KeptAgent[])]
  const curIdx = curAgents.findIndex(a => a.thread === thread)
  if (curIdx < 0) return "done"
  let cur = curAgents[curIdx]!
  // The engine writes down why an agent ended right after it ended.
  if (cur.state === "done" && cur.ended !== undefined && cur.capturedAt === undefined) {
    const end = inferEndedState(curQ, cur.role, cur.n, cur.started)
    if (end.state !== "done") curAgents[curIdx] = cur = { ...cur, ...end }
  }

  const id = cur.transcript ?? newId()
  // Avoid redundant writes during live refreshes when nothing changed.
  const unchangedSize = cur.transcript === id && cur.size === transcript.size && Boolean(cur.cut) === Boolean(transcript.cut) && cur.state === "running"
  await writeTranscriptFile(id, transcript)
  const now = Date.now()
  lastRefresh.set(`q:${questId}:${thread}`, now)
  if (!unchangedSize || cur.capturedAt === undefined || (cur.ended !== undefined && cur.capturedAt < cur.ended)) {
    curAgents[curIdx] = {
      ...cur,
      transcript: id,
      size: transcript.size,
      ...(transcript.cut ? { cut: true } : { cut: undefined }),
      capturedAt: now,
      missing: undefined,
    }
    saveQuestAgents(curQ, curAgents)
  }
  return "done"
}

async function runGodCapture(projectId: string, started: number): Promise<"done" | "retry" | "gone"> {
  const p = get("project", projectId)
  if (!p) return "done"
  const turns = [...((p.godTurns ?? []) as KeptTurn[])]
  const idx = turns.findIndex(t => t.started === started)
  if (idx < 0) return "done"
  const turn = turns[idx]!
  const s = get("server", turn.server)
  if (!s) return "gone"

  const res = await t3.fetchMessages(s, turn.thread)
  if (!res.ok) {
    if (res.gone) {
      const curP = get("project", projectId)
      if (curP?.godTurns) {
        const curTurns = [...(curP.godTurns as KeptTurn[])]
        const curIdx = curTurns.findIndex(t => t.started === started)
        if (curIdx >= 0 && !curTurns[curIdx]!.missing) {
          curTurns[curIdx] = { ...curTurns[curIdx]!, missing: true }
          saveProjectTurns(curP, curTurns)
        }
      }
      return "gone"
    }
    return "retry"
  }

  const { transcript, ordinal } = await buildTranscript(res.data, { isGod: true, ordinal: turn.ordinal, reduced: res.reduced })

  const curP = get("project", projectId)
  if (!curP) return "done"
  const curTurns = [...((curP.godTurns ?? []) as KeptTurn[])]
  const curIdx = curTurns.findIndex(t => t.started === started)
  if (curIdx < 0) return "done"
  const cur = curTurns[curIdx]!

  const id = cur.transcript ?? newId()
  await writeTranscriptFile(id, transcript)
  const now = Date.now()
  lastRefresh.set(`g:${projectId}:${started}`, now)
  curTurns[curIdx] = {
    ...cur,
    ...(ordinal !== undefined && { ordinal }),
    transcript: id,
    size: transcript.size,
    ...(transcript.cut ? { cut: true } : { cut: undefined }),
    capturedAt: now,
    missing: undefined,
  }
  saveProjectTurns(curP, curTurns)
  return "done"
}

async function drainQueue() {
  const now = Date.now()
  for (const [key, job] of [...queue.entries()]) {
    if (job.due > now || capturing.has(key)) continue
    capturing.add(key)
    void (async () => {
      try {
        const outcome = job.kind === "quest"
          ? await runQuestCapture(job.questId, job.thread)
          : await runGodCapture(job.projectId, job.started)
        if (outcome === "done" || outcome === "gone") {
          queue.delete(key)
        } else {
          const wait = agentsTiming.retryWaits[job.tries]
          if (wait === undefined) {
            queue.delete(key)
          } else {
            job.tries++
            job.due = Date.now() + wait
          }
        }
      } catch (e) {
        console.warn("Transcript capture failed:", e instanceof Error ? e.message : e)
        const wait = agentsTiming.retryWaits[job.tries]
        if (wait === undefined) queue.delete(key)
        else { job.tries++; job.due = Date.now() + wait }
      } finally {
        capturing.delete(key)
      }
    })()
  }
}

/** Schedules 2-minute live refreshes for running agents and drains pending capture retries. */
export function agentsTick(now = Date.now()) {
  for (const q of all("quest")) {
    for (const a of (q.agents ?? []) as KeptAgent[]) {
      if (a.state !== "running") continue
      const key = `q:${q.id}:${a.thread}`
      const last = lastRefresh.get(key) ?? a.capturedAt ?? a.started
      if (now - last >= agentsTiming.refreshMs) {
        lastRefresh.set(key, now)
        enqueueQuestCapture(q.id, a.thread, false)
      }
    }
  }
  for (const p of all("project")) {
    for (const t of (p.godTurns ?? []) as KeptTurn[]) {
      if (t.state !== "running") continue
      const key = `g:${p.id}:${t.started}`
      const last = lastRefresh.get(key) ?? t.capturedAt ?? t.started
      if (now - last >= agentsTiming.refreshMs) {
        lastRefresh.set(key, now)
        enqueueGodCapture(p.id, t.started, false)
      }
    }
  }
  void drainQueue()
}

/** Reconciles existing store state on startup (including crash/restart recovery). */
function reconcileOnStart() {
  prevQuests.clear()
  prevTasks.clear()
  prevProjects.clear()

  for (const p of all("project")) prevProjects.set(p.id, snapProject(p))
  for (const q of all("quest")) prevQuests.set(q.id, snapQuest(q))
  for (const t of all("task")) prevTasks.set(t.id, snapTask(t))

  // Reconcile quests that already have `agents` OR have active runs right now.
  for (const q of all("quest")) {
    const p = get("project", q.project)
    const tasks = all("task").filter(t => t.quest === q.id)
    const activeThreads = new Set<string>()
    const addActive = (r?: Run) => { if (r && !r.ended && !p?.archived && q.state !== "stopped" && q.state !== "delivered") activeThreads.add(r.thread) }
    addActive(q.leader)
    addActive(q.judge)
    for (const t of tasks) { addActive(t.run); addActive(t.check) }

    if (!q.agents?.length && !activeThreads.size) continue

    const agents = [...((q.agents ?? []) as KeptAgent[])]
    let changed = false

    // Ensure every active run has a record.
    if (q.leader && activeThreads.has(q.leader.thread)) {
      if (applyRun(q, agents, q.leader, "leader").changed) changed = true
    }
    if (q.judge && activeThreads.has(q.judge.thread)) {
      const isShort = Boolean(q.short && q.judge.thread !== q.short.by?.thread)
      if (applyRun(q, agents, q.judge, isShort ? "short" : "judge", { round: q.round }).changed) changed = true
    }
    for (const t of tasks) {
      if (t.run && activeThreads.has(t.run.thread) && applyRun(q, agents, t.run, t.role ?? "builder", { n: t.n }).changed) changed = true
      if (t.check && activeThreads.has(t.check.thread) && applyRun(q, agents, t.check, "check", { n: t.n }).changed) changed = true
    }

    // Close agents marked running that are no longer active, and queue ended agents missing final transcripts.
    for (let i = 0; i < agents.length; i++) {
      const a = agents[i]!
      if (a.state === "running" && !activeThreads.has(a.thread)) {
        const inferred = inferEndedState(q, a.role, a.n, a.started)
        agents[i] = { ...a, ended: Date.now(), state: inferred.state, ...(inferred.why && { why: inferred.why }) }
        changed = true
      }
      const cur = agents[i]!
      if (cur.state !== "running" && !cur.missing && (!cur.transcript || (cur.ended !== undefined && (cur.capturedAt ?? 0) < cur.ended))) {
        enqueueQuestCapture(q.id, cur.thread, true)
      }
    }

    if (changed) saveQuestAgents(q, agents)
  }

  // Reconcile projects with `turns` or active God runs.
  for (const p of all("project")) {
    const active = new Map<string, { run: Run; room?: string }>()
    if (!p.archived) {
      if (p.god && !p.god.ended) active.set(`${p.god.started}\0${p.god.thread}`, { run: p.god })
      for (const [room, run] of Object.entries(second(p))) {
        if (!run.ended) active.set(`${run.started}\0${run.thread}`, { run, room })
      }
    }
    if (!p.godTurns?.length && !active.size) continue

    const turns = [...((p.godTurns ?? []) as KeptTurn[])]
    let changed = false
    for (const { run, room } of active.values()) {
      if (!turns.some(t => t.started === run.started && t.thread === run.thread)) {
        turns.push({ started: run.started, thread: run.thread, server: run.server, model: run.model, ...(room && { room }), state: "running" })
        changed = true
      }
    }
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i]!
      if (t.state === "running" && !active.has(`${t.started}\0${t.thread}`)) {
        turns[i] = { ...t, ended: Date.now(), state: p.archived ? "stopped" : "done", ...(p.archived && { why: "The workspace was archived." }) }
        changed = true
      }
      const cur = turns[i]!
      if (cur.state !== "running" && !cur.missing && (!cur.transcript || (cur.ended !== undefined && (cur.capturedAt ?? 0) < cur.ended))) {
        enqueueGodCapture(p.id, cur.started, true)
      }
    }
    if (changed) saveProjectTurns(p, turns)
  }
}

let unlisten: (() => void) | undefined
let runningLoop = false

export function startAgents() {
  reconcileOnStart()
  unlisten ??= listen(onChange)
  void drainQueue()
}

export function stopAgents() {
  runningLoop = false
  if (unlisten) { unlisten(); unlisten = undefined }
  queue.clear()
  liveCache.clear()
}

export async function agentsLoop(): Promise<never> {
  runningLoop = true
  for (;;) {
    agentsTick()
    await Bun.sleep(agentsTiming.tickMs)
  }
}

/** Test/trial helper: waits for queued transcript captures to finish. */
export async function flushCaptures(ms = 10_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    void drainQueue()
    const hasDue = [...queue.values()].some(j => j.due <= Date.now())
    if (!hasDue && !capturing.size) return
    await Bun.sleep(25)
  }
}

// --- Live 2.5s rate-limited fetch cache (bounded LRU so nothing big stays in memory) ---

type LiveResult = {
  transcript?: StoredTranscript
  gone?: string
  live: boolean
}

type CacheEntry = {
  at: number
  pending?: Promise<LiveResult>
  data?: LiveResult
}

const liveCache = new Map<string, CacheEntry>()

function evictLiveCache(now = Date.now()) {
  for (const [k, v] of liveCache) {
    if (!v.pending && now - v.at > LIVE_CACHE_TTL_MS) liveCache.delete(k)
  }
  while (liveCache.size > LIVE_CACHE_MAX) {
    const oldest = liveCache.keys().next().value
    if (oldest === undefined) break
    liveCache.delete(oldest)
  }
}

/** Drops cached live fetch for a thread (called after `agent.say`). */
export function invalidateLive(server: string, thread: string) {
  for (const key of [...liveCache.keys()]) {
    if (key.startsWith(`${server}\0${thread}\0`)) liveCache.delete(key)
  }
}

async function fetchLiveCoalesced(
  key: string,
  loader: () => Promise<LiveResult>,
): Promise<LiveResult> {
  const now = Date.now()
  evictLiveCache(now)
  const hit = liveCache.get(key)
  if (hit) {
    if (hit.pending) return hit.pending
    if (hit.data && now - hit.at < agentsTiming.liveMs) return hit.data
  }
  const entry: CacheEntry = { at: now }
  const p = loader().then(
    data => {
      entry.data = data
      entry.at = Date.now()
      entry.pending = undefined
      return data
    },
    err => {
      liveCache.delete(key)
      throw err
    },
  )
  entry.pending = p
  liveCache.set(key, entry)
  return p
}

// --- HTTP route: GET /agents/quest/<id>[/<thread>] and /agents/god/<id>[/<started>] ---

const NO_STORE = { "cache-control": "no-store" }
const jsonRes = (data: unknown, status = 200) => Response.json(data, { status, headers: NO_STORE })
const missingRes = () => jsonRes({ wrong: "Nothing here." }, 404)

type PageMessage = {
  i: number
  turn: number
  who: "told" | "owner" | "agent"
  text: string
  cut?: boolean
  parts?: number
  result?: Record<string, unknown>
}

function buildPage(
  agent: AgentRun | (GodTurn & { role: "god" }),
  transcript: StoredTranscript | undefined,
  opts: { live: boolean; gone?: string; have?: string; before?: number; message?: number; part?: number },
): Response {
  const list = transcript?.messages ?? []
  const total = list.length
  const question = transcript?.question

  // Part fetch for a single long message: ?message=<i>&part=<n>
  if (opts.message !== undefined) {
    if (!Number.isInteger(opts.message) || opts.message < 0 || opts.message >= total) return missingRes()
    const partIdx = opts.part ?? 0
    if (!Number.isInteger(partIdx) || partIdx < 0) return missingRes()
    const msg = list[opts.message]!
    const parts = splitParts(msg.text, PART_CHARS)
    const mark = Bun.hash(JSON.stringify([opts.message, partIdx, parts.length, msg.text.length, msg.cut ?? false])).toString(36)
    return jsonRes({
      i: opts.message,
      part: partIdx,
      parts: parts.length,
      text: parts[partIdx] ?? "",
      more: partIdx + 1 < parts.length,
      ...(msg.cut && { cut: true }),
      mark,
    })
  }

  // Paginated message window: at most 60 messages and 300 KB.
  const endIdx = opts.before !== undefined ? Math.max(0, Math.min(opts.before, total)) : total
  const reversed: PageMessage[] = []
  // Reserve headroom for JSON wrapper + agent metadata.
  let bytes = utf8Len(JSON.stringify(agent)) + 512
  for (let i = endIdx - 1; i >= 0 && reversed.length < PAGE_MESSAGES; i--) {
    const m = list[i]!
    const parts = splitParts(m.text, PART_CHARS)
    let text = parts[0] ?? ""
    let cut = Boolean(m.cut || parts.length > 1)
    let item: PageMessage = {
      i,
      turn: m.turn,
      who: m.who,
      text,
      ...(cut && { cut: true }),
      ...(parts.length > 1 && { parts: parts.length }),
      ...(m.result && { result: m.result }),
    }
    let itemBytes = utf8Len(JSON.stringify(item)) + 2
    if (reversed.length > 0 && bytes + itemBytes > PAGE_BYTES) break
    // If even a single message exceeds PAGE_BYTES, shrink its inline text to fit.
    if (reversed.length === 0 && bytes + itemBytes > PAGE_BYTES && text.length > 1_000) {
      const budget = Math.max(1_000, PAGE_BYTES - bytes - (m.result ? utf8Len(JSON.stringify(m.result)) : 0) - 512)
      text = trimMessageText(text, budget).text
      cut = true
      item = { ...item, text, cut: true }
      itemBytes = utf8Len(JSON.stringify(item)) + 2
    }
    reversed.push(item)
    bytes += itemBytes
  }
  reversed.reverse()
  const first = reversed.length ? reversed[0]!.i : 0

  const payload = {
    agent,
    messages: reversed,
    first,
    total,
    live: opts.live,
    ...(opts.gone && { gone: opts.gone }),
    ...(transcript?.cut && { cut: true }),
    ...(transcript?.omitted && { omitted: transcript.omitted }),
    ...(transcript?.cutWhy && { cutWhy: transcript.cutWhy }),
    ...(question && { question }),
  }
  const mark = Bun.hash(JSON.stringify(payload)).toString(36)
  if (opts.have && opts.have === mark) return jsonRes({ same: true })
  return jsonRes({ ...payload, mark })
}

async function loadQuestTranscript(q: Quest, agent: KeptAgent): Promise<LiveResult> {
  const isLive = agent.state === "running"
  const s = get("server", agent.server)
  const ownerHashes = new Set(agent.said ?? [])

  if (isLive) {
    if (!s) {
      const kept = await readTranscriptFile(agent.transcript)
      return { transcript: kept, live: false, gone: kept ? "The agent's server is gone; showing what Ichor saved." : "The agent's server is gone." }
    }
    return fetchLiveCoalesced(`${agent.server}\0${agent.thread}\0q`, async () => {
      const res = await t3.fetchMessages(s, agent.thread)
      if (res.ok) {
        const { transcript } = await buildTranscript(res.data, { isGod: false, ownerHashes, reduced: res.reduced })
        return { transcript, live: true }
      }
      const kept = await readTranscriptFile(agent.transcript)
      if (res.gone) {
        return { transcript: kept, live: false, gone: kept ? "The agent's messages are gone from its server; showing what Ichor saved." : "The agent's messages are gone from its server." }
      }
      return { transcript: kept, live: true, gone: kept ? "The server does not answer right now; showing what Ichor saved." : "The server does not answer right now." }
    })
  }

  // Ended agent: read from kept copy first.
  const kept = await readTranscriptFile(agent.transcript)
  if (kept) {
    if (!s) return { transcript: kept, live: false, gone: "The agent's server is gone; showing what Ichor saved." }
    if (agent.missing) return { transcript: kept, live: false, gone: "The agent's messages are gone from its server; showing what Ichor saved." }
    return { transcript: kept, live: false }
  }

  // No kept copy yet (e.g., quest from before this change, or capture still pending): try fetching if server exists.
  if (!s) return { live: false, gone: "The agent's server is gone." }
  return fetchLiveCoalesced(`${agent.server}\0${agent.thread}\0q`, async () => {
    const res = await t3.fetchMessages(s, agent.thread)
    if (!res.ok) {
      return {
        live: false,
        gone: res.gone ? "The agent's messages are gone from its server." : "The server does not answer right now.",
      }
    }
    const { transcript } = await buildTranscript(res.data, { isGod: false, ownerHashes, reduced: res.reduced })
    // Cache the fetched transcript for future opens.
    const id = agent.transcript ?? newId()
    await writeTranscriptFile(id, transcript).catch(() => {})
    const curQ = get("quest", q.id)
    if (curQ) {
      const list = agentsOfQuest(curQ)
      const idx = list.findIndex(a => a.thread === agent.thread)
      if (idx >= 0) {
        list[idx] = { ...list[idx]!, transcript: id, size: transcript.size, ...(transcript.cut ? { cut: true } : {}), capturedAt: Date.now() }
        saveQuestAgents(curQ, list)
      }
    }
    return { transcript, live: false }
  })
}

async function loadGodTranscript(p: Project, turn: KeptTurn): Promise<LiveResult> {
  const isLive = turn.state === "running"
  const s = get("server", turn.server)

  if (isLive) {
    if (!s) {
      const kept = await readTranscriptFile(turn.transcript)
      return { transcript: kept, live: false, gone: kept ? "The server is gone; showing what Ichor saved." : "The server is gone." }
    }
    return fetchLiveCoalesced(`${turn.server}\0${turn.thread}\0g:${turn.started}`, async () => {
      const res = await t3.fetchMessages(s, turn.thread)
      if (res.ok) {
        const { transcript } = await buildTranscript(res.data, { isGod: true, ordinal: turn.ordinal, reduced: res.reduced })
        return { transcript, live: true }
      }
      const kept = await readTranscriptFile(turn.transcript)
      if (res.gone) {
        return { transcript: kept, live: false, gone: kept ? "The agent's messages are gone from its server; showing what Ichor saved." : "The agent's messages are gone from its server." }
      }
      return { transcript: kept, live: true, gone: kept ? "The server does not answer right now; showing what Ichor saved." : "The server does not answer right now." }
    })
  }

  const kept = await readTranscriptFile(turn.transcript)
  if (kept) {
    if (!s) return { transcript: kept, live: false, gone: "The server is gone; showing what Ichor saved." }
    if (turn.missing) return { transcript: kept, live: false, gone: "The agent's messages are gone from its server; showing what Ichor saved." }
    return { transcript: kept, live: false }
  }

  if (!s) return { live: false, gone: "The server is gone." }
  return fetchLiveCoalesced(`${turn.server}\0${turn.thread}\0g:${turn.started}`, async () => {
    const res = await t3.fetchMessages(s, turn.thread)
    if (!res.ok) {
      return {
        live: false,
        gone: res.gone ? "The agent's messages are gone from its server." : "The server does not answer right now.",
      }
    }
    const { transcript, ordinal } = await buildTranscript(res.data, { isGod: true, ordinal: turn.ordinal, reduced: res.reduced })
    const id = turn.transcript ?? newId()
    await writeTranscriptFile(id, transcript).catch(() => {})
    const curP = get("project", p.id)
    if (curP) {
      const list = turnsOfProject(curP)
      const idx = list.findIndex(t => t.started === turn.started)
      if (idx >= 0) {
        list[idx] = { ...list[idx]!, ...(ordinal !== undefined && { ordinal }), transcript: id, size: transcript.size, ...(transcript.cut ? { cut: true } : {}), capturedAt: Date.now() }
        saveProjectTurns(curP, list)
      }
    }
    return { transcript, live: false }
  })
}

function parseIntParam(v: string | null): number | undefined {
  if (v === null) return undefined
  if (!/^\d+$/.test(v)) return Number.NaN
  return Number(v)
}

function decodeSegment(raw: string): string | undefined {
  try {
    const s = decodeURIComponent(raw)
    return s && !s.includes("/") && !s.includes("\0") ? s : undefined
  } catch { return undefined }
}

/** HTTP handler for `/agents/*`. GET only, session required (checked in main.ts), owner only (404 for guests/missing). */
export async function agentsRoute(r: Request, url: URL, me: Me): Promise<Response> {
  if (r.method !== "GET") return missingRes()
  if (!me.owner) return missingRes()

  const parts = url.pathname.split("/").slice(1) // ["agents", kind, id, sub?]
  if (parts[0] !== "agents" || parts.length < 3 || parts.length > 4) return missingRes()
  const kind = parts[1]
  const id = decodeSegment(parts[2]!)
  const sub = parts[3] !== undefined ? decodeSegment(parts[3]) : undefined
  if (!id || (parts.length === 4 && !sub)) return missingRes()

  const sp = url.searchParams
  const have = sp.get("have") ?? undefined
  const before = parseIntParam(sp.get("before"))
  const message = parseIntParam(sp.get("message"))
  const part = parseIntParam(sp.get("part"))
  if ((before !== undefined && Number.isNaN(before)) || (message !== undefined && Number.isNaN(message)) || (part !== undefined && Number.isNaN(part))) {
    return missingRes()
  }

  if (kind === "quest") {
    const q = get("quest", id)
    if (!q) return missingRes()
    const list = agentsOfQuest(q)
    if (sub === undefined) {
      return jsonRes({ agents: list.map(publicAgent) })
    }
    // The thread must be in the records of exactly this quest.
    const found = list.find(a => a.thread === sub)
    if (!found) return missingRes()
    const loaded = await loadQuestTranscript(q, found)
    const latest = agentsOfQuest(get("quest", q.id) ?? q).find(a => a.thread === sub) ?? found
    return buildPage(publicAgent(latest), loaded.transcript, { live: loaded.live, gone: loaded.gone, have, before, message, part })
  }

  if (kind === "god") {
    const p = get("project", id)
    if (!p) return missingRes()
    const list = turnsOfProject(p)
    if (sub === undefined) {
      return jsonRes({ agents: list.map(publicTurn) })
    }
    if (!/^\d+$/.test(sub)) return missingRes()
    const started = Number(sub)
    const found = list.find(t => t.started === started)
    if (!found) return missingRes()
    const loaded = await loadGodTranscript(p, found)
    const latest = turnsOfProject(get("project", p.id) ?? p).find(t => t.started === started) ?? found
    return buildPage(publicTurn(latest), loaded.transcript, { live: loaded.live, gone: loaded.gone, have, before, message, part })
  }

  return missingRes()
}

// ============================================================================
// Ichor's side of the small machine agent (/agent/*)
// ============================================================================

const CHUNK = 48 * 1024
const WINDOW = 4
const CODE_TTL_MS = 10 * 60_000
const PING_MS = Math.max(1_000, Number(process.env.ICHOR_AGENT_PING_MS || 20_000))
const DEAD_MS = Math.max(PING_MS * 2.5, 5_000)
const SERVER_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/
const VALID_ID = /^[A-Za-z0-9_-]{1,80}$/

export type AgentVia = "owner" | "rented"
export type AgentSocketData = { kind: "agent"; server: string; keyHash: string; ip: string }
export type AgentJoinEntry = { server: string; at: number; from: string; host: string; via: AgentVia; revoked?: number }

// --- Origin & TLS ---

let fallbackOrigin = ""
export function setOrigin(url: string) {
  fallbackOrigin = url.replace(/\/+$/, "")
}
const currentOrigin = () => configuredOrigin || fallbackOrigin

const isLoopback = (addr: string) => {
  const a = addr.replace(/^::ffff:/, "")
  return a === "127.0.0.1" || a === "::1"
}

// --- Database: its own SQLite file, 0600, hashes only ---

const db = new Database(`${home}/agents.db`, { create: true })
chmodSync(`${home}/agents.db`, 0o600)
db.run("PRAGMA journal_mode = WAL")
if (process.env.ICHOR_TEST) db.run("PRAGMA synchronous = OFF")
db.run("CREATE TABLE IF NOT EXISTS codes (hash TEXT PRIMARY KEY, server TEXT NOT NULL, via TEXT NOT NULL, made INTEGER NOT NULL, until INTEGER NOT NULL)")
db.run("CREATE TABLE IF NOT EXISTS keys (server TEXT PRIMARY KEY, hash TEXT NOT NULL, joined INTEGER NOT NULL)")
db.run("CREATE TABLE IF NOT EXISTS joins (id INTEGER PRIMARY KEY AUTOINCREMENT, server TEXT NOT NULL, at INTEGER NOT NULL, from_ip TEXT NOT NULL, host TEXT NOT NULL, via TEXT NOT NULL, revoked INTEGER)")

type KeyRow = { server: string; hash: string; joined: number }
type CodeRow = { server: string; via: AgentVia }
type JoinRow = { server: string; at: number; from_ip: string; host: string; via: AgentVia; revoked: number | null }

const allKeys = db.query<KeyRow, []>("SELECT server, hash, joined FROM keys")
const keyOfServer = db.query<KeyRow, [string]>("SELECT server, hash, joined FROM keys WHERE server = ?")
const consumeCode = db.query<CodeRow, [string, number]>("DELETE FROM codes WHERE hash = ? AND until > ? RETURNING server, via")
const allJoins = db.query<JoinRow, []>("SELECT server, at, from_ip, host, via, revoked FROM joins ORDER BY at DESC, id DESC")

function findKey(given: string): KeyRow | undefined {
  if (!given) return
  const hash = Buffer.from(sha(given))
  let found: KeyRow | undefined
  for (const row of allKeys.all()) {
    const rowHash = Buffer.from(row.hash)
    if (rowHash.length === hash.length && timingSafeEqual(rowHash, hash)) found = row
  }
  return found
}

function bearerToken(r: Request): string {
  const h = r.headers.get("authorization") ?? ""
  return h.startsWith("Bearer ") ? h.slice(7).trim() : ""
}

// --- Program bytes & sha256 ---

let cachedProgram: { path: string; mtimeMs: number; size: number; bytes: Uint8Array; sha: string } | undefined

export function program(): { bytes: Uint8Array; sha: string } {
  const p = process.env.ICHOR_AGENT_PROGRAM || fileURLToPath(new URL("./agent.ts", import.meta.url))
  const st = statSync(p)
  if (cachedProgram && cachedProgram.path === p && cachedProgram.mtimeMs === st.mtimeMs && cachedProgram.size === st.size) {
    return { bytes: cachedProgram.bytes, sha: cachedProgram.sha }
  }
  const bytes = new Uint8Array(readFileSync(p))
  const digest = createHash("sha256").update(bytes).digest("hex")
  cachedProgram = { path: p, mtimeMs: st.mtimeMs, size: st.size, bytes, sha: digest }
  return { bytes, sha: digest }
}

// --- Live connections & pending commands ---

type OutboundCmd = { id: string; b64: string; parts: number; nextSeq: number; inFlight: Set<number>; sentAll: boolean }
type InboundRes = { parts: number; chunks: (string | undefined)[]; got: number }

type Conn = {
  server: string
  ws: ServerWebSocket<AgentSocketData>
  keyHash: string
  ip: string
  welcomed: boolean
  install: string
  version: string
  updating: boolean
  lastRecv: number
  lastPing: number
  outbound: Map<string, OutboundCmd>
  inbound: Map<string, InboundRes>
}

type Outcome = Ran | "never-started"
type Pending = {
  id: string
  server: string
  install: string
  ackedAll: boolean
  timer: ReturnType<typeof setTimeout>
  resolve: (outcome: Outcome) => void
}

const conns = new Map<string, Conn>()
const pending = new Map<string, Pending>()
const readyWaiters = new Map<string, Set<() => void>>()

function notifyReady(server: string) {
  const set = readyWaiters.get(server)
  if (!set) return
  readyWaiters.delete(server)
  for (const fn of set) fn()
}

function waitForReady(server: string, ms: number): Promise<Conn | undefined> {
  const cur = conns.get(server)
  if (cur?.welcomed && !cur.updating) return Promise.resolve(cur)
  return new Promise(resolve => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      readyWaiters.get(server)?.delete(onReady)
      const c = conns.get(server)
      resolve(c?.welcomed && !c.updating ? c : undefined)
    }
    const onReady = () => {
      const c = conns.get(server)
      if (c?.welcomed && !c.updating) finish()
    }
    let set = readyWaiters.get(server)
    if (!set) readyWaiters.set(server, set = new Set())
    set.add(onReady)
    const timer = setTimeout(finish, ms)
  })
}

function resolvePending(id: string, outcome: Outcome) {
  const p = pending.get(id)
  if (!p) return
  pending.delete(id)
  clearTimeout(p.timer)
  p.resolve(outcome)
}

function failServerPending(server: string, err: string) {
  for (const [id, p] of [...pending]) {
    if (p.server === server) resolvePending(id, { ok: false, out: "", err, lost: true })
  }
}

function showAgent(server: string, patch: Partial<NonNullable<Server["agent"]>>) {
  const s = get("server", server)
  if (!s) return
  const next = {
    joined: s.agent?.joined ?? Date.now(),
    ...s.agent,
    ...patch,
  }
  if (patch.why === undefined && "why" in patch) delete next.why
  show("server", { ...s, agent: next })
}

function sendFrame(conn: Conn, msg: object) {
  try { conn.ws.send(JSON.stringify(msg)) } catch {}
}

function pumpOutbound(conn: Conn, o: OutboundCmd) {
  while (o.nextSeq < o.parts && o.inFlight.size < WINDOW) {
    const seq = o.nextSeq++
    o.inFlight.add(seq)
    if (o.nextSeq >= o.parts) o.sentAll = true
    sendFrame(conn, { t: "run.part", id: o.id, seq, d: o.b64.slice(seq * CHUNK, (seq + 1) * CHUNK) })
  }
}

// --- Public API (for orders, elastic.ts, servers.ts, main.ts) ---

/** Creates a one-time join code (valid 10 minutes, bound to one server name). */
export function code(server: string, via: AgentVia = "owner", ttlMs = CODE_TTL_MS): { server: string; code: string; line: string; until: number } {
  if (!SERVER_NAME.test(server)) throw new Error("A server needs a short name: small letters, digits and -.")
  const org = currentOrigin()
  if (!org) throw new Error("Ichor has no origin address set (ICHOR_ORIGIN).")
  const raw = token()
  const now = Date.now()
  const until = now + ttlMs
  db.run("DELETE FROM codes WHERE until <= ?", [now])
  db.run("INSERT INTO codes (hash, server, via, made, until) VALUES (?, ?, ?, ?, ?)", [sha(raw), server, via, now, until])
  const line = `curl -fsS ${org}/agent/install | ICHOR_CODE=${raw} bash`
  return { server, code: raw, line, until }
}

/** Takes a server's agent key back and closes its socket at once with code 4003. */
export function revoke(server: string): void {
  const now = Date.now()
  db.run("DELETE FROM keys WHERE server = ?", [server])
  db.run("DELETE FROM codes WHERE server = ?", [server])
  db.run("UPDATE joins SET revoked = ? WHERE server = ? AND revoked IS NULL", [now, server])
  const conn = conns.get(server)
  if (conn) {
    conns.delete(server)
    try { conn.ws.close(4003, "Key revoked.") } catch {}
  }
  failServerPending(server, "Connection closed: the agent key was revoked.")
  const s = get("server", server)
  if (s?.agent) {
    if (s.agent.only) {
      save("server", { ...s, agent: { joined: 0, only: true } })
    } else {
      const { agent: _, ...rest } = s
      save("server", rest)
    }
  }
}

/** Closes the agent socket without taking the key back (for sleeping rented machines). */
export function drop(server: string): void {
  const conn = conns.get(server)
  if (!conn) return
  conns.delete(server)
  try { conn.ws.close(4000, "Dropped.") } catch {}
  showAgent(server, { connected: false })
}

/** Whether an authenticated agent is currently connected and welcomed for this server. */
export function connected(server: string): boolean {
  return !!conns.get(server)?.welcomed
}

/** Lasting log of every agent join. */
export function list(): AgentJoinEntry[] {
  return allJoins.all().map(r => ({
    server: r.server,
    at: r.at,
    from: r.from_ip,
    host: r.host,
    via: r.via,
    ...(r.revoked !== null && { revoked: r.revoked }),
  }))
}

/** Clears stale in-memory connected flags after an Ichor restart. */
export function onStart() {
  for (const s of all("server")) {
    if (s.agent?.connected) show("server", { ...s, agent: { ...s.agent, connected: false } })
  }
}

const pingInterval = setInterval(() => {
  const now = Date.now()
  for (const conn of [...conns.values()]) {
    if (now - conn.lastRecv > DEAD_MS) {
      // Not close(): on a silent line it waits for an answer that never comes. onClose runs at once.
      try { conn.ws.terminate() } catch {}
      continue
    }
    if (now - conn.lastPing >= PING_MS) {
      conn.lastPing = now
      sendFrame(conn, { t: "ping", at: now })
    }
  }
}, Math.min(5_000, Math.max(500, Math.floor(PING_MS / 2))))
pingInterval.unref()

export function stop() {
  clearInterval(pingInterval)
  for (const conn of [...conns.values()]) {
    try { conn.ws.close(1001, "Ichor is restarting.") } catch {}
  }
  conns.clear()
}

// --- Command execution over the agent ---

function sendOnce(conn: Conn, script: string, env: Record<string, string>, input: string, ms: number): Promise<Outcome> {
  const id = crypto.randomUUID()
  const payload = Buffer.from(JSON.stringify({ script, env, input }), "utf8").toString("base64")
  const parts = Math.max(1, Math.ceil(payload.length / CHUNK))
  const out: OutboundCmd = { id, b64: payload, parts, nextSeq: 0, inFlight: new Set(), sentAll: false }

  return new Promise<Outcome>(resolve => {
    const timer = setTimeout(() => {
      conn.outbound.delete(id)
      resolvePending(id, { ok: false, out: "", err: "The agent timed out before answering.", lost: true })
    }, ms + 30_000)

    pending.set(id, { id, server: conn.server, install: conn.install, ackedAll: false, timer, resolve })
    conn.outbound.set(id, out)
    sendFrame(conn, { t: "run.start", id, ms, parts })
    pumpOutbound(conn, out)
  })
}

/**
 * Runs a command on the server's connected agent. Returns `undefined` when no agent should handle it
 * (so `servers.ts` falls back to today's way, or returns the agent-only error).
 */
export async function runOnAgent(server: Server, script: string, env: Record<string, string>, input: string, ms: number): Promise<Ran | undefined> {
  let conn = conns.get(server.id)
  if (conn?.welcomed && conn.updating) {
    if (!server.agent?.only) return undefined
    conn = await waitForReady(server.id, Math.min(ms, 15_000))
    if (!conn) return { ok: false, out: "", err: "The Ichor agent there is not connected." }
  }
  if (!conn?.welcomed) return undefined

  const first = await sendOnce(conn, script, env, input, ms)
  if (first !== "never-started") return first

  // Guaranteed never started on the agent: non-agent-only falls back to today's way; agent-only retries once if connected.
  if (!server.agent?.only) return undefined
  const retryConn = conns.get(server.id)
  if (!retryConn?.welcomed || retryConn.updating) {
    return { ok: false, out: "", err: "The Ichor agent there is not connected." }
  }
  const second = await sendOnce(retryConn, script, env, input, ms)
  if (second === "never-started") {
    return { ok: false, out: "", err: "Connection closed before the agent started the command.", lost: true }
  }
  return second
}
byAgent.run = runOnAgent

// --- WebSocket handlers ---

export function onOpen(ws: ServerWebSocket<AgentSocketData>) {
  const { server, keyHash, ip } = ws.data
  const row = keyOfServer.get(server)
  if (!row || row.hash !== keyHash) {
    try { ws.close(4003, "Key revoked.") } catch {}
    return
  }
  const old = conns.get(server)
  if (old) {
    conns.delete(server)
    try { old.ws.close(4000, "Replaced by a new connection.") } catch {}
  }
  const now = Date.now()
  conns.set(server, {
    server, ws, keyHash, ip,
    welcomed: false, install: "", version: "", updating: false,
    lastRecv: now, lastPing: now,
    outbound: new Map(), inbound: new Map(),
  })
}

export function onMessage(ws: ServerWebSocket<AgentSocketData>, data: string | Buffer) {
  const { server, keyHash } = ws.data
  const conn = conns.get(server)
  if (!conn || conn.ws !== ws) return
  const row = keyOfServer.get(server)
  if (!row || row.hash !== keyHash) {
    conns.delete(server)
    try { ws.close(4003, "Key revoked.") } catch {}
    failServerPending(server, "Connection closed: the agent key was revoked.")
    return
  }

  conn.lastRecv = Date.now()
  let msg: Record<string, unknown>
  try { msg = JSON.parse(String(data)) } catch { return }
  const t = msg.t

  if (t === "ping") {
    sendFrame(conn, { t: "pong", at: msg.at })
    showAgent(server, { seen: Date.now() })
    return
  }
  if (t === "pong") {
    showAgent(server, { seen: Date.now() })
    return
  }

  if (t === "hello") {
    const install = typeof msg.install === "string" ? msg.install.slice(0, 80) : ""
    const version = typeof msg.version === "string" ? msg.version.slice(0, 80) : ""
    if (!install || !version) return
    conn.install = install
    conn.version = version
    conn.welcomed = true
    conn.updating = false

    const badWhy = msg.bad && typeof msg.bad === "object" && typeof (msg.bad as { why?: unknown }).why === "string"
      ? (msg.bad as { why: string }).why.slice(0, 300)
      : undefined
    showAgent(server, { connected: true, seen: Date.now(), version, why: badWhy })

    const runSet = new Set(Array.isArray(msg.running) ? msg.running.filter((x): x is string => typeof x === "string") : [])
    const doneSet = new Set(Array.isArray(msg.done) ? msg.done.filter((x): x is string => typeof x === "string") : [])
    const lostSet = new Set(Array.isArray(msg.lost) ? msg.lost.filter((x): x is string => typeof x === "string") : [])

    const want: string[] = []
    const forget: string[] = []
    for (const id of doneSet) {
      const p = pending.get(id)
      if (p && p.server === server && p.install === install) want.push(id)
      else forget.push(id)
    }

    sendFrame(conn, { t: "welcome", server, version: program().sha, want, forget })

    for (const [id, p] of [...pending]) {
      if (p.server !== server) continue
      if (p.install !== install) {
        resolvePending(id, { ok: false, out: "", err: "Connection closed: the agent restarted with a new install.", lost: true })
      } else if (runSet.has(id) || doneSet.has(id)) {
        // Still running or result about to stream via `want`.
      } else if (lostSet.has(id)) {
        resolvePending(id, { ok: false, out: "", err: "Connection closed while command was running.", lost: true })
      } else {
        // Unknown on the same install id: guaranteed never started.
        resolvePending(id, "never-started")
      }
    }

    notifyReady(server)
    return
  }

  if (!conn.welcomed) return

  if (t === "updating") {
    conn.updating = true
    return
  }

  if (t === "update.failed") {
    conn.updating = false
    const why = typeof msg.why === "string" ? msg.why.slice(0, 300) : "Agent update failed."
    showAgent(server, { why })
    notifyReady(server)
    return
  }

  if (t === "run.ack") {
    const { id, seq } = msg
    if (typeof id !== "string" || typeof seq !== "number") return
    const o = conn.outbound.get(id)
    if (!o) return
    o.inFlight.delete(seq)
    pumpOutbound(conn, o)
    if (o.sentAll && o.inFlight.size === 0) {
      conn.outbound.delete(id)
      const p = pending.get(id)
      if (p) p.ackedAll = true
    }
    return
  }

  if (t === "run.lost") {
    const { id } = msg
    if (typeof id === "string" && pending.get(id)?.server === server) {
      resolvePending(id, { ok: false, out: "", err: "Connection closed while command was running.", lost: true })
    }
    return
  }

  if (t === "res.start") {
    const { id, parts } = msg
    if (typeof id !== "string" || !VALID_ID.test(id) || typeof parts !== "number" || !Number.isInteger(parts) || parts < 1 || parts > 50_000) return
    conn.inbound.set(id, { parts, chunks: new Array(parts), got: 0 })
    return
  }

  if (t === "res.part") {
    const { id, seq, d } = msg
    if (typeof id !== "string" || typeof seq !== "number" || !Number.isInteger(seq) || typeof d !== "string") return
    const inc = conn.inbound.get(id)
    if (!inc || seq < 0 || seq >= inc.parts) return
    if (inc.chunks[seq] === undefined) {
      inc.chunks[seq] = d
      inc.got++
    }
    sendFrame(conn, { t: "res.ack", id, seq })
    if (inc.got === inc.parts) {
      conn.inbound.delete(id)
      try {
        const parsed = JSON.parse(Buffer.from(inc.chunks.join(""), "base64").toString("utf8")) as Partial<Ran>
        sendFrame(conn, { t: "res.done", id })
        const p = pending.get(id)
        if (p && p.server === server) {
          resolvePending(id, {
            ok: Boolean(parsed.ok),
            out: typeof parsed.out === "string" ? parsed.out : "",
            err: typeof parsed.err === "string" ? parsed.err : "",
          })
        }
      } catch {
        const p = pending.get(id)
        if (p && p.server === server) {
          resolvePending(id, { ok: false, out: "", err: "Connection closed: unreadable agent response.", lost: true })
        }
      }
    }
    return
  }
}

export function onClose(ws: ServerWebSocket<AgentSocketData>) {
  const { server } = ws.data
  const conn = conns.get(server)
  if (!conn || conn.ws !== ws) return
  conns.delete(server)
  showAgent(server, { connected: false })
  // Any outbound command whose final piece was never even sent could not have started on the agent.
  for (const o of conn.outbound.values()) {
    if (!o.sentAll) resolvePending(o.id, "never-started")
  }
}

// --- Install script ---

function installScript(org: string): string {
  if (!/^https?:\/\/[A-Za-z0-9.:\[\]-]+$/.test(org)) throw new Error("Invalid Ichor origin.")
  return `#!/usr/bin/env bash
set -euo pipefail

if [ "$(id -u)" -eq 0 ]; then
  echo "Ichor agent refuses to run as root (uid 0)." >&2
  exit 1
fi

ORIGIN='${org}'
case "$ORIGIN" in
  https://*|http://127.0.0.1|http://127.0.0.1:*|http://localhost|http://localhost:*|http://\\[::1\\]|http://\\[::1\\]:*) ;;
  *) echo "Refusing non-TLS Ichor origin: $ORIGIN" >&2; exit 1 ;;
esac

BUN="$(command -v bun || true)"
if [ -z "$BUN" ]; then
  echo "Bun is required on PATH to install the Ichor agent." >&2
  exit 1
fi
BUN="$("$BUN" -e 'console.log(process.execPath)')"

umask 077
DIR="$HOME/.ichor/agent"
mkdir -p "$DIR/versions" "$DIR/journal" "$DIR/results" "$DIR/tmp"
chmod 700 "$DIR" "$DIR/versions" "$DIR/journal" "$DIR/results" "$DIR/tmp"

TMP="$DIR/tmp/program.$$.ts"
HDR="$DIR/tmp/program.$$.hdr"
trap 'rm -f "$TMP" "$HDR"' EXIT

curl -fsS --max-redirs 0 -D "$HDR" -o "$TMP" "$ORIGIN/agent/program"
HDR_SHA="$(tr -d '\\r' < "$HDR" | awk 'tolower($1)=="x-ichor-sha256:" {print $2; exit}')"
SHA="$("$BUN" -e 'const d = await Bun.file(process.argv[1]).bytes(); console.log(new Bun.CryptoHasher("sha256").update(d).digest("hex"))' "$TMP")"
if [ -n "$HDR_SHA" ] && [ "$HDR_SHA" != "$SHA" ]; then
  echo "Downloaded Ichor agent hash did not match." >&2
  exit 1
fi
chmod 600 "$TMP"
mv -f "$TMP" "$DIR/versions/$SHA.ts"

ICHOR_ORIGIN="$ORIGIN" "$BUN" "$DIR/versions/$SHA.ts" join
unset ICHOR_CODE || true

REAL_HOME="$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6 || true)"
if [ -z "$REAL_HOME" ]; then
  REAL_HOME="$("$BUN" -e 'console.log(require("node:os").userInfo().homedir)' 2>/dev/null || true)"
fi

USE_SYSTEMD=0
if [ "\${ICHOR_AGENT_NO_SERVICE:-}" != "1" ] && [ -n "$REAL_HOME" ] && [ "$HOME" = "$REAL_HOME" ]; then
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    USE_SYSTEMD=1
  fi
fi

if [ "$USE_SYSTEMD" -eq 1 ]; then
  UNIT_DIR="$HOME/.config/systemd/user"
  mkdir -p "$UNIT_DIR"
  UNIT="$UNIT_DIR/ichor-agent.service"
  cat > "$UNIT" <<EOF
[Unit]
Description=Ichor agent
After=network-online.target

[Service]
Type=simple
ExecStart=$BUN $DIR/versions/$SHA.ts keep
Restart=always
RestartSec=2
RestartPreventExitStatus=78

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  if systemctl --user is-active --quiet ichor-agent.service; then
    systemctl --user enable ichor-agent.service >/dev/null 2>&1 || true
  else
    systemctl --user enable --now ichor-agent.service >/dev/null 2>&1
  fi
  loginctl enable-linger "$(id -un)" >/dev/null 2>&1 || true
else
  # After a fresh boot the pid in keep.pid can belong to another program, so its command line has to fit too.
  is_agent() {
    case "$1" in ''|*[!0-9]*) return 1 ;; esac
    kill -0 "$1" 2>/dev/null || return 1
    local line
    line="$( { tr '\\0' ' ' < "/proc/$1/cmdline"; } 2>/dev/null || ps -ww -p "$1" -o args= 2>/dev/null || true)"
    case "$line" in *"$DIR/versions/"*".ts keep"*) return 0 ;; esac
    return 1
  }
  ALIVE=0
  if [ -f "$DIR/keep.pid" ]; then
    PID="$(cat "$DIR/keep.pid" 2>/dev/null || true)"
    if is_agent "$PID"; then
      ALIVE=1
    fi
  fi
  if [ "$ALIVE" -eq 0 ]; then
    rm -f "$DIR/keep.pid"
    if command -v setsid >/dev/null 2>&1; then
      nohup setsid "$BUN" "$DIR/versions/$SHA.ts" keep >>"$DIR/agent.log" 2>&1 </dev/null &
    else
      nohup "$BUN" "$DIR/versions/$SHA.ts" keep >>"$DIR/agent.log" 2>&1 </dev/null &
    fi
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      [ -f "$DIR/keep.pid" ] && is_agent "$(cat "$DIR/keep.pid" 2>/dev/null || true)" && break
      sleep 0.1
    done
  fi
fi
`
}

// --- HTTP & WebSocket routes under /agent/* ---

const slow = () => Response.json({ wrong: "Too many tries. Wait a minute." }, { status: 429, headers: { "retry-after": "60" } })

const recordJoin = db.transaction((codeHash: string, now: number, fromIp: string, host: string) => {
  const row = consumeCode.get(codeHash, now)
  if (!row) return undefined
  const key = token()
  const keyHash = sha(key)
  db.run("UPDATE joins SET revoked = ? WHERE server = ? AND revoked IS NULL", [now, row.server])
  db.run("INSERT INTO keys (server, hash, joined) VALUES (?, ?, ?) ON CONFLICT(server) DO UPDATE SET hash = excluded.hash, joined = excluded.joined", [row.server, keyHash, now])
  db.run("INSERT INTO joins (server, at, from_ip, host, via, revoked) VALUES (?, ?, ?, ?, ?, NULL)", [row.server, now, fromIp, host, row.via])
  return { server: row.server, key }
})

export async function route(
  r: Request,
  url: URL,
  peer: string,
  ip: string,
  upgrade: (data: AgentSocketData) => boolean,
  stopping: boolean,
): Promise<Response | undefined> {
  if (!https && !(isLoopback(peer) && isLoopback(ip))) {
    return Response.json({ wrong: "Ichor agent routes require HTTPS." }, { status: 403 })
  }

  const sub = url.pathname.slice("/agent/".length)

  if (sub === "install" && (r.method === "GET" || r.method === "HEAD")) {
    if (tooMany(`agent-install ${ip}`, 60)) return slow()
    const org = currentOrigin()
    if (!org) return Response.json({ wrong: "Ichor has no origin address set." }, { status: 503 })
    return new Response(r.method === "HEAD" ? null : installScript(org), {
      headers: { "content-type": "text/x-shellscript; charset=utf-8", "cache-control": "no-store" },
    })
  }

  if (sub === "program" && (r.method === "GET" || r.method === "HEAD")) {
    if (tooMany(`agent-program ${ip}`, 120)) return slow()
    const p = program()
    return new Response(r.method === "HEAD" ? null : Buffer.from(p.bytes), {
      headers: {
        "content-type": "text/typescript; charset=utf-8",
        "x-ichor-sha256": p.sha,
        "etag": `"${p.sha}"`,
        "cache-control": "no-store",
      },
    })
  }

  if (sub === "join" && r.method === "POST") {
    if (stopping) return Response.json({ wrong: "Ichor is restarting." }, { status: 503, headers: { "retry-after": "2" } })
    if (tooMany(`agent-join ${ip}`, 20)) return slow()
    if (Number(r.headers.get("content-length") ?? 0) > 8_192) return Response.json({ wrong: "That is too much." }, { status: 413 })
    const raw = await r.text().catch(() => "")
    if (raw.length > 8_192) return Response.json({ wrong: "That is too much." }, { status: 413 })
    let body: { code?: unknown; host?: unknown }
    try { body = JSON.parse(raw) } catch { return Response.json({ wrong: "Send JSON." }, { status: 400 }) }
    const givenCode = typeof body?.code === "string" ? body.code.trim() : ""
    if (!givenCode || givenCode.length > 200) return Response.json({ wrong: "This join code is not valid or has expired." }, { status: 401 })
    const host = typeof body?.host === "string" ? body.host.replace(/[\x00-\x1f\x7f]/g, "").trim().slice(0, 120) : ""
    const now = Date.now()
    const joined = recordJoin(sha(givenCode), now, ip, host)
    if (!joined) return Response.json({ wrong: "This join code is not valid or has expired." }, { status: 401 })

    // A new join ends any old connection for the same server.
    const oldConn = conns.get(joined.server)
    if (oldConn) {
      conns.delete(joined.server)
      try { oldConn.ws.close(4003, "Replaced by a new join.") } catch {}
    }
    failServerPending(joined.server, "Connection closed: the agent key was replaced.")

    const existing = get("server", joined.server)
    if (!existing) {
      save("server", {
        id: joined.server,
        ssh: `${joined.server}.invalid`,
        on: true,
        agent: { joined: now, only: true },
      })
    } else {
      save("server", {
        ...existing,
        agent: { ...existing.agent, joined: now, connected: false, why: undefined },
      })
    }

    return Response.json({ server: joined.server, key: joined.key, version: program().sha })
  }

  if (sub === "me" && r.method === "GET") {
    const row = findKey(bearerToken(r))
    if (!row) {
      if (tooMany(`agent-auth ${ip}`, 20)) return slow()
      return Response.json({ wrong: "Invalid agent key." }, { status: 401 })
    }
    return Response.json({ server: row.server, version: program().sha })
  }

  if (sub === "live") {
    if (stopping) return new Response("Ichor is restarting.", { status: 503, headers: { "retry-after": "2" } })
    const row = findKey(bearerToken(r))
    if (!row) {
      if (tooMany(`agent-auth ${ip}`, 20)) return slow()
      return Response.json({ wrong: "Invalid agent key." }, { status: 401 })
    }
    const srv = get("server", row.server)
    if (srv?.rented && (srv.rented.state === "asleep" || srv.rented.state === "leaving")) {
      return new Response("This rented machine sleeps.", { status: 503, headers: { "retry-after": "5" } })
    }
    if (r.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("This is for the Ichor agent.", { status: 400 })
    }
    return upgrade({ kind: "agent", server: row.server, keyHash: row.hash, ip })
      ? undefined
      : new Response("Could not upgrade WebSocket.", { status: 400 })
  }

  return Response.json({ wrong: "Nothing here." }, { status: 404 })
}
