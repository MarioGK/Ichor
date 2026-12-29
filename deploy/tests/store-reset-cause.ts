/** Deterministic local checks for transient socket reset classification and recovery:
 * wrapped ECONNRESET and UND_ERR_SOCKET match the SDK's isSocketReset contract,
 * retry at most once on a fresh socket for inconclusive reads, probe and shift
 * write framing after resets, and never duplicate a committed write. */
import assert from "node:assert/strict"
import type { DatabaseClient, SdkError } from "@terrascale/sdk"
import { terraStorage, writeQueue, type Storage, type Write } from "../../src/write-queue.ts"
import type { WriteRoute } from "../../src/write-recovery.ts"

const put = (rev: number, key = "k", text = "v" + rev): Write =>
  ({ collection: "test", key, id: key, rev, json: JSON.stringify({ rev, text }) })
const stored = (row: Write, updatedAt = "at-" + row.rev) =>
  ({ data: JSON.parse(row.json!), updatedAt })
const networkError = (cause: unknown): SdkError => ({
  kind: "network",
  category: "network",
  code: "network_error",
  message: "Network request failed",
  status: null,
  cause,
  outcomeUnknown: true,
  retryable: false,
  originHost: "127.0.0.1",
  responseHeadersReceived: false,
  elapsedMs: 1,
})

function wrapped(code: string, depth: number): unknown {
  let err: unknown = { code }
  for (let i = 0; i < depth; i++) err = new TypeError("fetch failed", { cause: err })
  return err
}

function fixture(storage: Storage) {
  let now = 0
  let timer: { at: number; run(): void } | undefined
  const queue = writeQueue(() => {}, {
    now: () => now,
    random: () => 0,
    alarm(ms, run) {
      timer = { at: now + ms, run }
      return () => { timer = undefined }
    },
  })
  queue.start(storage)
  async function advance(ms: number) {
    const end = now + ms
    for (let turns = 0; turns < 1000; turns++) {
      for (let i = 0; i < 12; i++) await Promise.resolve()
      if (!timer || timer.at > end) { now = end; return }
      const next = timer
      timer = undefined
      now = next.at
      next.run()
    }
    throw new Error("scheduler did not idle")
  }
  return { queue, advance }
}

const resetCauses: Array<[string, unknown]> = [
  ["UND_ERR_SOCKET", { code: "UND_ERR_SOCKET" }],
  ["wrapped ECONNRESET", wrapped("ECONNRESET", 1)],
  ["wrapped UND_ERR_SOCKET (depth 4)", wrapped("UND_ERR_SOCKET", 4)],
]

// 1. Inconclusive write whose reset used UND_ERR_SOCKET or wrapped ECONNRESET
//    must probe once at +30ms, confirm the committed row, and never resend.
for (const [label, cause] of resetCauses) {
  let sends = 0, reads = 0
  let remote: ReturnType<typeof stored> | null = null
  const { queue, advance } = fixture({
    async send([row]) {
      sends++
      remote = stored(row!)
      return networkError(cause)
    },
    async read() {
      reads++
      return { value: remote }
    },
  })
  queue.enqueue(put(1))
  await advance(80)
  assert.equal(reads, 1, `${label}: expected fast confirmation read before backoff`)
  assert.equal(sends, 1, `${label}: committed write must not be replayed`)
  assert.equal(queue.size, 0, `${label}: committed write should be confirmed`)
  const history = queue.history()
  assert.equal(history.incidents[0]?.failures["create:network_reset"], 1, `${label}: expected network_reset failure class`)
  assert.equal(history.incidents[0]?.lastReset?.route, "direct", `${label}: expected reset diagnostic`)
}

// 2. Repeated inconclusive replacements that did not land must rotate framing
//    direct -> padded -> transaction and commit exactly once.
{
  const routes: Array<WriteRoute | undefined> = []
  let commits = 0, reads = 0
  const seed = put(1)
  let remote: ReturnType<typeof stored> | null = stored(seed, "at-1")
  const { queue, advance } = fixture({
    async read() {
      reads++
      return { value: remote }
    },
    async send([row], guard, route) {
      routes.push(route)
      assert.equal(guard, "at-1")
      if (routes.length === 1) return networkError(wrapped("ECONNRESET", 1))
      if (routes.length === 2) return networkError({ code: "UND_ERR_SOCKET" })
      remote = stored(row!, "at-2")
      commits++
      return undefined
    },
  })
  queue.enqueue(put(2), 1)
  await advance(5_000)
  assert.deepEqual(routes, ["direct", "padded", "transaction"], "expected reset framing rotation")
  assert.equal(commits, 1)
  assert.equal(queue.size, 0)
  assert.ok(reads >= 3)
}

// 3. terraStorage.read() retries exactly once on a fresh socket (connection: close)
//    for UND_ERR_SOCKET and wrapped ECONNRESET, and never retries non-reset errors.
for (const [label, cause, expectedCalls] of [
  ["UND_ERR_SOCKET", { code: "UND_ERR_SOCKET" }, 2],
  ["wrapped ECONNRESET", wrapped("ECONNRESET", 1), 2],
  ["depth-5 wrapped ECONNRESET (outside SDK bound)", wrapped("ECONNRESET", 5), 1],
  ["ECONNREFUSED", { code: "ECONNREFUSED" }, 1],
] as const) {
  const seenOptions: Array<Record<string, unknown> | undefined> = []
  const fakeDb = {
    collection() {
      return {
        async get(id: string, opts?: Record<string, unknown>) {
          seenOptions.push(opts)
          if (seenOptions.length === 1) return { ok: false, error: networkError(cause) }
          return { ok: true, data: { id, updatedAt: "at-1", data: { rev: 1, text: "ok" } } }
        },
      }
    },
  } as unknown as DatabaseClient
  const storage = terraStorage(fakeDb)
  const result = await storage.read(put(1))
  assert.equal(seenOptions.length, expectedCalls, `${label}: unexpected read attempt count`)
  if (expectedCalls === 2) {
    assert.equal("value" in result, true, `${label}: retry should recover document`)
    assert.equal((seenOptions[1]?.headers as Record<string, string>)?.connection, "close")
    assert.equal(seenOptions[1]?.maxAttempts, 1)
    assert.equal(seenOptions[1]?.cache, "no-store")
  } else {
    assert.equal("error" in result, true, `${label}: non-reset must not retry`)
  }
}

// 4. Circular cause objects must terminate safely without classifying as a reset.
{
  const cyclic: Record<string, unknown> = { code: "OTHER" }
  cyclic.cause = cyclic
  let sends = 0
  const { queue, advance } = fixture({
    async send() { sends++; return networkError(cyclic) },
    async read() { return { value: null } },
  })
  queue.enqueue(put(1))
  await advance(80)
  assert.equal(sends, 1)
  assert.equal(queue.history().incidents[0]?.failures["create:network"], 1)
}

console.log("store-reset-cause: wrapped ECONNRESET, UND_ERR_SOCKET, fresh-socket read retry, framing rotation, cyclic cause, and zero duplicate writes passed.")
