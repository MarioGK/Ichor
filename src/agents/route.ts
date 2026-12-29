/** Live 2.5s coalesced transcript cache and HTTP route GET /agents/quest/<id>[/<thread>] and /agents/god/<id>[/<started>]. */
import type { Me } from "../auth.ts"
import { compressResponse } from "../http-compress.ts"
import { automationPaused, get, newId } from "../store.ts"
import * as t3 from "../t3.ts"
import type { AgentRun, GodTurn, Project, Quest } from "../types.ts"
import {
  agentsOfQuest,
  questActivity,
  publicAgent,
  publicTurn,
  saveProjectTurns,
  saveQuestAgents,
  turnsOfProject,
} from "./records.ts"
import { agentOverview } from "./overview.ts"
import { readFullThread, readFullThreadTree } from "./full-thread.ts"
import { readTranscriptFile, writeTranscriptFile } from "./storage.ts"
import { buildTranscript, splitParts, trimMessageText } from "./transcript.ts"
import {
  agentsTiming,
  LIVE_CACHE_MAX,
  LIVE_CACHE_TTL_MS,
  PAGE_BYTES,
  PAGE_MESSAGES,
  PART_CHARS,
  utf8Len,
  type KeptAgent,
  type KeptTurn,
  type StoredTranscript,
} from "./types.ts"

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

export function clearLiveCache() {
  liveCache.clear()
}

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

// --- HTTP route helpers ---

const NO_STORE = { "cache-control": "no-store" }
const IMMUTABLE_PRIVATE = { "cache-control": "private, max-age=31536000, immutable" }
const jsonRes = (data: unknown, status = 200, headers: Record<string, string> = NO_STORE) =>
  Response.json(data, { status, headers })
const missingRes = () => jsonRes({ wrong: "Nothing here." }, 404)

/** Only resolve a worker from an authorized record. Never wake a rental for a read. */
async function fullPage(project: string, record: AgentRun | GodTurn, sp: URLSearchParams, before?: number) {
  const tree = sp.has("tree")
  const allowed = tree ? ["tree", "activity", "have"] : ["full", "tools", "before", "child", "have"]
  for (const key of sp.keys()) {
    if (!allowed.includes(key) || sp.getAll(key).length !== 1) return missingRes()
  }
  if (sp.get(tree ? "tree" : "full") !== "1" || !["0", "1"].includes(sp.get(tree ? "activity" : "tools") ?? "0") ||
      (before !== undefined && !Number.isSafeInteger(before))) return missingRes()
  const have = sp.get("have")
  if (have !== null && !/^[a-z0-9]{1,16}$/.test(have)) return missingRes()
  const unavailable = () => jsonRes({ wrong: "The full thread is unavailable right now." }, 503)
  const server = get("server", record.server)
  if (automationPaused || !server || (server.rented &&
      (server.rented.state !== "awake" || server.rented.project !== project))) return unavailable()
  const page = tree
    ? await readFullThreadTree(server, project, record.thread, sp.get("activity") === "1")
    : await readFullThread(server, project, record.thread, sp.get("tools") === "1", before, sp.get("child") ?? undefined)
  if (page === null) return missingRes()
  if (!page) return unavailable()
  const mark = Bun.hash(JSON.stringify(page)).toString(36)
  return jsonRes(have === mark ? { same: true } : { ...page, mark })
}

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
  opts: { live: boolean; gone?: string; have?: string; before?: number; message?: number; part?: number; immutable?: boolean },
): Response {
  const list = transcript?.messages ?? []
  const total = list.length
  const question = transcript?.question
  const headers = opts.immutable ? IMMUTABLE_PRIVATE : NO_STORE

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
    }, 200, headers)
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
  return jsonRes({ ...payload, mark }, 200, headers)
}

async function loadPausedTranscript(
  cacheKey: string,
  transcriptId: string | undefined,
  opts: { isLive: boolean; hasServer: boolean; missing?: boolean; serverGone: string },
): Promise<LiveResult> {
  const transcript = liveCache.get(cacheKey)?.data?.transcript ?? await readTranscriptFile(transcriptId)
  if (opts.isLive) {
    return {
      transcript,
      live: false,
      gone: transcript ? "Ichor is paused; showing what Ichor saved." : "Ichor is paused; no saved transcript is available.",
    }
  }
  if (transcript) {
    if (!opts.hasServer) return { transcript, live: false, gone: opts.serverGone }
    if (opts.missing) return { transcript, live: false, gone: "The agent's messages are gone from its server; showing what Ichor saved." }
    return { transcript, live: false }
  }
  return { live: false, gone: "Ichor is paused; no saved transcript is available." }
}

async function loadQuestTranscript(q: Quest, agent: KeptAgent): Promise<LiveResult> {
  const isLive = agent.state === "running"
  const s = get("server", agent.server)
  if (automationPaused) {
    return loadPausedTranscript(`${agent.server}\0${agent.thread}\0q`, agent.transcript, {
      isLive,
      hasServer: Boolean(s),
      missing: agent.missing,
      serverGone: "The agent's server is gone; showing what Ichor saved.",
    })
  }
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
  if (automationPaused) {
    return loadPausedTranscript(`${turn.server}\0${turn.thread}\0g:${turn.started}`, turn.transcript, {
      isLive,
      hasServer: Boolean(s),
      missing: turn.missing,
      serverGone: "The server is gone; showing what Ichor saved.",
    })
  }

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
  if (url.pathname === "/agents/overview/current") return jsonRes(agentOverview(me))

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
    const list = questActivity(q)
    if (sub === undefined) {
      return compressResponse(r, jsonRes({ agents: list.map(publicAgent) }))
    }
    // The thread must be in the records of exactly this quest.
    const found = list.find(a => a.thread === sub)
    if (!found) return missingRes()
    if (sp.has("full") || sp.has("tree") || sp.has("child")) return compressResponse(r, await fullPage(q.project, found, sp, before))
    const loaded = await loadQuestTranscript(q, found)
    const latest = questActivity(get("quest", q.id) ?? q).find(a => a.thread === sub) ?? found
    const immutable = !loaded.live && latest.state !== "running" && Boolean(latest.transcript) && !loaded.gone && loaded.transcript !== undefined
    return compressResponse(r, buildPage(publicAgent(latest), loaded.transcript, { live: loaded.live, gone: loaded.gone, have, before, message, part, immutable }))
  }

  if (kind === "god") {
    const p = get("project", id)
    if (!p) return missingRes()
    const list = turnsOfProject(p)
    if (sub === undefined) {
      return compressResponse(r, jsonRes({ agents: list.map(publicTurn) }))
    }
    if (!/^\d+$/.test(sub)) return missingRes()
    const started = Number(sub)
    const found = list.find(t => t.started === started)
    if (!found) return missingRes()
    if (sp.has("full") || sp.has("tree") || sp.has("child")) return compressResponse(r, await fullPage(p.id, found, sp, before))
    const loaded = await loadGodTranscript(p, found)
    const latest = turnsOfProject(get("project", p.id) ?? p).find(t => t.started === started) ?? found
    const immutable = !loaded.live && latest.state !== "running" && Boolean(latest.transcript) && !loaded.gone && loaded.transcript !== undefined
    return compressResponse(r, buildPage(publicTurn(latest), loaded.transcript, { live: loaded.live, gone: loaded.gone, have, before, message, part, immutable }))
  }

  return missingRes()
}
