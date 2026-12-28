import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import type { AgentOverview } from "../../src/agents/overview.ts"

// The comparison checkout predates the dashboard. Assert availability before loading it.
assert.ok(existsSync(new URL("../../src/web/game/agents-overview-model.ts", import.meta.url)),
  "The Agents dashboard must provide its summary calculations")
const {
  DEFAULT_FILTERS,
  HEARTBEAT_STALE_MS,
  summarizeOverview,
  UNKNOWN_KEY,
} = await import("../../src/web/game/agents-overview-model.ts")

const MIN = 60_000
const HOUR = 60 * MIN
const NOW = Date.UTC(2026, 11, 28, 12, 0, 0)

function makeSnapshot(overrides?: Partial<AgentOverview>): AgentOverview {
  return {
    at: NOW,
    rows: [],
    servers: [],
    ...overrides,
  }
}

// 1. Empty state and valid-zero vs unavailable
{
  const s = summarizeOverview(makeSnapshot(), DEFAULT_FILTERS, NOW)
  assert.equal(s.viewState, "empty")
  assert.equal(s.totalRows, 0)
  assert.equal(s.runCount, 0)
  assert.equal(s.outcomeDenominator, 0)
  assert.equal(s.successRate, null)
  assert.equal(s.elapsed.avgMs, null)
  assert.equal(s.elapsed.maxMs, null)
  assert.equal(s.failures.length, 0)
  assert.equal(s.usage.length, 0)
  assert.equal(s.buckets.length, 8)
}

// 2. Active work visible across window, retries kept distinct, duplicate IDs deduplicated,
//    Angel role label, waits separate from run denominators, stopped/lost distinct from failed.
{
  const snap = makeSnapshot({
    partial: true,
    rows: [
      {
        id: "r-running-old",
        project: "p1",
        quest: "q1",
        task: 1,
        role: "builder",
        state: "running",
        model: "gemini-helium",
        provider: "google",
        server: "delta",
        started: NOW - 48 * HOUR, // Older than 1h window, still visible!
        ended: null,
        reason: null,
        usage: [{ label: "tokens", value: 0, unit: "tok" }], // Valid zero!
      },
      {
        id: "r-wait",
        project: "p1",
        quest: "q2",
        task: null,
        role: "judge",
        state: "waiting",
        model: "claude-opus",
        provider: "anthropic",
        server: null,
        started: NOW - 10 * MIN,
        ended: null,
        reason: null,
        usage: [],
      },
      {
        id: "r-retry-1",
        project: "p1",
        quest: "q1",
        task: 2,
        role: "builder",
        state: "failed",
        model: "gemini-helium",
        provider: "google",
        server: "delta",
        started: NOW - 30 * MIN,
        ended: NOW - 25 * MIN,
        reason: "Timeout",
        usage: [{ label: "tokens", value: 1200, unit: "tok" }],
      },
      {
        id: "r-retry-2",
        project: "p1",
        quest: "q1",
        task: 2,
        role: "builder",
        state: "completed",
        model: "gemini-helium",
        provider: "google",
        server: "delta",
        started: NOW - 20 * MIN,
        ended: NOW - 15 * MIN,
        reason: null,
        usage: [
          { label: "tokens", value: 800, unit: "tok" },
          { label: "cost", value: 0.25, unit: "USD" },
        ],
      },
      // Duplicate ID with older timestamp must be deduplicated
      {
        id: "r-retry-2",
        project: "p1",
        quest: "q1",
        task: 2,
        role: "builder",
        state: "running",
        model: "gemini-helium",
        provider: "google",
        server: "delta",
        started: NOW - 20 * MIN,
        ended: null,
        reason: null,
        usage: [{ label: "tokens", value: 9999, unit: "tok" }],
      },
      {
        id: "r-lost",
        project: "p2",
        quest: "q3",
        task: 1,
        role: "tester",
        state: "lost",
        model: null,
        provider: null,
        server: "husk",
        started: NOW - 40 * MIN,
        ended: NOW - 35 * MIN,
        reason: "Worker gone",
        usage: [],
      },
      {
        id: "r-stopped",
        project: "p2",
        quest: "q3",
        task: 2,
        role: "judge",
        state: "stopped",
        model: "claude-opus",
        provider: "anthropic",
        server: "husk",
        started: null, // missing start
        ended: NOW - 5 * MIN,
        reason: "Cancelled by owner",
        usage: [],
      },
      {
        id: "r-unbucketed",
        project: "p1",
        quest: "q4",
        task: 1,
        role: "scout",
        state: "failed",
        model: "gemini-flash",
        provider: "google",
        server: "husk",
        started: NOW - 10 * MIN,
        ended: null, // terminal missing end time
        reason: null, // unknown reason
        usage: [],
      },
      {
        id: "r-outside",
        project: "p1",
        quest: "q0",
        task: 1,
        role: "builder",
        state: "completed",
        model: "gemini-helium",
        provider: "google",
        server: "delta",
        started: NOW - 90 * MIN,
        ended: NOW - 61 * MIN, // strictly outside 1h window
        reason: null,
        usage: [{ label: "tokens", value: 5000, unit: "tok" }],
      },
    ],
    servers: [
      { id: "delta", online: true, at: NOW - HEARTBEAT_STALE_MS, load: 0, freeGiB: 0, totalGiB: 100 }, // exact boundary = fresh, valid 0s!
      { id: "husk", online: true, at: NOW - HEARTBEAT_STALE_MS - 1, load: 1.5, freeGiB: 40, totalGiB: 80 }, // 60_001 ms = stale
      { id: "gamma", online: false, at: NOW - 5_000, load: null, freeGiB: null, totalGiB: null }, // offline
      { id: "ghost", online: true, at: null, load: null, freeGiB: null, totalGiB: null }, // unavailable heartbeat
    ],
  })

  const s = summarizeOverview(snap, { ...DEFAULT_FILTERS, window: "1h" }, NOW)
  assert.equal(s.viewState, "ready")
  assert.equal(s.coverage.partial, true)
  assert.equal(s.counts.running, 1)
  assert.equal(s.counts.waiting, 1)
  assert.equal(s.counts.completed, 1)
  assert.equal(s.counts.failed, 2) // r-retry-1 + r-unbucketed (lost/stopped NOT included)
  assert.equal(s.counts.lost, 1)
  assert.equal(s.counts.stopped, 1)
  assert.equal(s.totalRows, 7)
  assert.equal(s.runCount, 6) // waits excluded
  assert.equal(s.outcomeDenominator, 3) // completed(1) + failed(2)
  assert.ok(s.successRate !== null && Math.abs(s.successRate - 1 / 3) < 1e-9)

  // Ordering: running first, waiting second
  assert.equal(s.rows[0]!.id, "r-running-old")
  assert.equal(s.rows[1]!.id, "r-wait")
  assert.equal(s.rows[1]!.roleLabel, "Angel")

  // Unbucketed & missing coverage
  assert.equal(s.coverage.unbucketedOutcomes, 1)
  assert.equal(s.coverage.rowsMissingStart, 1)
  assert.equal(s.coverage.rowsMissingServer, 1)
  assert.equal(s.coverage.rowsMissingModel, 1)

  // Usage totals grouped strictly by label+unit, valid zero preserved
  assert.equal(s.usage.length, 2)
  const tok = s.usage.find(u => u.label === "tokens" && u.unit === "tok")
  assert.deepEqual(tok && { total: tok.total, rows: tok.rows }, { total: 2000, rows: 3 })
  const cost = s.usage.find(u => u.label === "cost" && u.unit === "USD")
  assert.deepEqual(cost && { total: cost.total, rows: cost.rows }, { total: 0.25, rows: 1 })
  assert.equal(s.coverage.rowsWithUsage, 3)
  assert.equal(s.coverage.rowsWithoutUsage, 4)

  // Ranked failures
  assert.deepEqual(
    s.failures.map(f => [f.reason, f.count]),
    [["Timeout", 1], ["Unknown reason", 1]],
  )

  // Server heartbeat states and valid zero
  const byId = new Map(s.servers.map(sv => [sv.id, sv]))
  assert.equal(byId.get("delta")?.status, "fresh")
  assert.equal(byId.get("delta")?.load, 0)
  assert.equal(byId.get("delta")?.freeGiB, 0)
  assert.equal(byId.get("delta")?.usedGiB, 100)
  assert.equal(byId.get("delta")?.usedRatio, 1)
  assert.equal(byId.get("husk")?.status, "stale")
  assert.equal(byId.get("husk")?.usedGiB, 40)
  assert.equal(byId.get("gamma")?.status, "offline")
  assert.equal(byId.get("gamma")?.load, null)
  assert.equal(byId.get("ghost")?.status, "unavailable")

  // Filter intersection: project=p1 + model=gemini-helium + server=delta + status=failed
  const filtered = summarizeOverview(
    snap,
    { window: "1h", project: "p1", model: "gemini-helium", server: "delta", status: "failed" },
    NOW,
  )
  assert.equal(filtered.viewState, "ready")
  assert.equal(filtered.counts.running, 1)
  assert.equal(filtered.counts.completed, 1)
  assert.equal(filtered.counts.failed, 1)
  assert.deepEqual(filtered.rows.map(r => r.id), ["r-retry-1"])

  // Filtered-empty state
  const emptyFiltered = summarizeOverview(
    snap,
    { window: "1h", project: "p2", model: "gemini-helium", server: "", status: "" },
    NOW,
  )
  assert.equal(emptyFiltered.viewState, "filtered-empty")
  assert.equal(emptyFiltered.totalRows, 0)

  // Unknown model/server filters work cleanly
  const unknownServer = summarizeOverview(
    snap,
    { ...DEFAULT_FILTERS, window: "1h", server: UNKNOWN_KEY },
    NOW,
  )
  assert.deepEqual(unknownServer.rows.map(r => r.id), ["r-wait"])
  assert.equal(unknownServer.servers.length, 0)
}

// 3. Exact bucket boundaries (ended === start and ended === end)
{
  const start = NOW - HOUR
  const snap = makeSnapshot({
    rows: [
      {
        id: "at-start",
        project: "p1",
        quest: null,
        task: null,
        role: "builder",
        state: "completed",
        model: "m1",
        provider: "prov",
        server: "s1",
        started: start - 5_000,
        ended: start,
        reason: null,
        usage: [],
      },
      {
        id: "at-end",
        project: "p1",
        quest: null,
        task: null,
        role: "builder",
        state: "failed",
        model: "m1",
        provider: "prov",
        server: "s1",
        started: NOW - 5_000,
        ended: NOW,
        reason: "Boom",
        usage: [],
      },
      {
        id: "before-start",
        project: "p1",
        quest: null,
        task: null,
        role: "builder",
        state: "completed",
        model: "m1",
        provider: "prov",
        server: "s1",
        started: start - 10_000,
        ended: start - 1,
        reason: null,
        usage: [],
      },
      {
        id: "after-end",
        project: "p1",
        quest: null,
        task: null,
        role: "builder",
        state: "completed",
        model: "m1",
        provider: "prov",
        server: "s1",
        started: NOW,
        ended: NOW + 1,
        reason: null,
        usage: [],
      },
    ],
  })
  const s = summarizeOverview(snap, { ...DEFAULT_FILTERS, window: "1h" }, NOW)
  assert.equal(s.totalRows, 2)
  assert.equal(s.buckets[0]!.completed, 1)
  assert.equal(s.buckets[s.buckets.length - 1]!.failed, 1)
  assert.equal(s.elapsed.avgMs, 5_000)
  assert.equal(s.elapsed.maxMs, 5_000)
  assert.equal(s.elapsed.measured, 2)
  assert.equal(s.elapsed.missing, 0)
}

console.log("PASS agents-dashboard fixtures: filters, retries, buckets, elapsed, heartbeats, valid zero, nulls, coverage")
