/**
 * Tests for deploy/pace.ts (`within` and `started`):
 * - one slow sample followed by a quick one passes
 * - always slow fails with best value, limit, and try count in the error message
 * - 'at least' mode passes and fails properly
 * - errors thrown by `measure` propagate immediately and are never retried
 * - `started` succeeds after 503 -> 200, fails immediately on exited process, and fails clearly on timeout
 */
import { started, within } from "../pace.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

async function expectError(fn: () => Promise<unknown>, what: string): Promise<Error> {
  try {
    await fn()
  } catch (e) {
    return e instanceof Error ? e : new Error(String(e))
  }
  throw new Error(`Expected failure: ${what}`)
}

const tStart = Date.now()

// 1. One slow sample followed by a quick one passes.
{
  const samples = [82, 19.5]
  let calls = 0
  const got = await within("search latency", 50, () => samples[calls++]!, { waitMs: 20 })
  need(got === 19.5 && calls === 2, `Expected 19.5 after 2 tries, got ${got} in ${calls} tries`)
}

// 2. Always slow fails and the message names what, best value, limit, and number of tries.
{
  const samples = [92, 61.5, 74]
  let calls = 0
  const err = await expectError(
    () => within("broad search", 50, () => samples[calls++]!, { tries: 3, waitMs: 20 }),
    "always slow must fail",
  )
  need(calls === 3, `Expected 3 tries, got ${calls}`)
  need(
    err.message.includes("broad search")
      && err.message.includes("61.5")
      && err.message.includes("50")
      && err.message.includes("3"),
    `Unexpected error message: ${err.message}`,
  )
}

// 3. 'at least' works both ways (pass after slow sample, and fail with best + limit).
{
  const passSamples = [42.3, 58.2]
  let passCalls = 0
  const fps = await within(
    "card scroll",
    55,
    async () => passSamples[passCalls++]!,
    { mode: "at least", waitMs: 20 },
  )
  need(fps === 58.2 && passCalls === 2, `Expected 58.2 fps in 2 tries, got ${fps} in ${passCalls}`)

  const failSamples = [40.1, 51.4, 48.0]
  let failCalls = 0
  const err = await expectError(
    () => within("card scroll", 55, () => failSamples[failCalls++]!, { mode: "at least", tries: 3, waitMs: 20 }),
    "always below fps limit must fail",
  )
  need(failCalls === 3, `Expected 3 tries for fps fail, got ${failCalls}`)
  need(
    err.message.includes("card scroll")
      && err.message.includes("51.4")
      && err.message.includes("55")
      && err.message.includes("3"),
    `Unexpected fps error message: ${err.message}`,
  )
}

// 4. Errors thrown by `measure` (sync or async) go straight through and are never retried.
{
  let syncCalls = 0
  const syncErr = await expectError(
    () => within("strict sync check", 50, () => {
      syncCalls++
      throw new Error("wrong hit count")
    }, { tries: 5, waitMs: 20 }),
    "sync error must not be retried",
  )
  need(syncCalls === 1 && syncErr.message === "wrong hit count", `Sync error retried or altered: calls=${syncCalls}, msg=${syncErr.message}`)

  let asyncCalls = 0
  const asyncErr = await expectError(
    () => within("strict async check", 50, async () => {
      asyncCalls++
      throw new Error("bad object identity")
    }, { tries: 5, waitMs: 20 }),
    "async error must not be retried",
  )
  need(asyncCalls === 1 && asyncErr.message === "bad object identity", `Async error retried or altered: calls=${asyncCalls}, msg=${asyncErr.message}`)
}

// 5. `within` respects maxMs time cap.
{
  let calls = 0
  const err = await expectError(
    () => within("capped check", 10, () => {
      calls++
      return 99
    }, { tries: 50, maxMs: 120, waitMs: 40 }),
    "maxMs cap should stop retries",
  )
  need(calls >= 1 && calls <= 5, `Expected maxMs cap to stop early, got ${calls} calls`)
  need(err.message.includes("99") && err.message.includes("10"), `Unexpected capped error: ${err.message}`)
}

// 6. `started` succeeds with a server that answers 503 first and 200 later.
{
  let hits = 0
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      hits++
      return hits < 3 ? new Response("warming", { status: 503 }) : new Response("ok", { status: 200 })
    },
  })
  try {
    const never = new Promise<number>(() => {})
    await started(`http://127.0.0.1:${srv.port}/health`, never, { maxMs: 2_000, pollMs: 25 })
    need(hits === 3, `Expected 3 health requests (503, 503, 200), got ${hits}`)
  } finally {
    srv.stop(true)
  }
}

// 7. `started` fails at once for an exited process (both already-exited and exiting mid-wait).
{
  // Grab an unused local port by opening and immediately closing an ephemeral server.
  const tmpSrv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") })
  const deadPort = tmpSrv.port
  tmpSrv.stop(true)

  const proc = Bun.spawn([process.execPath, "-e", "process.exit(7)"], { stdout: "ignore", stderr: "ignore" })
  const t0 = Date.now()
  const err = await expectError(
    () => started(`http://127.0.0.1:${deadPort}/health`, proc.exited, { maxMs: 10_000, pollMs: 50 }),
    "exited process must fail started()",
  )
  const elapsed = Date.now() - t0
  need(elapsed < 1_000, `Exited process should fail at once, took ${elapsed} ms`)
  need(/exited/i.test(err.message) && err.message.includes("7"), `Unexpected exit message: ${err.message}`)
}

// 8. `started` fails clearly when the time is over (never returns silently).
{
  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("still starting", { status: 503 }),
  })
  try {
    const never = new Promise<number>(() => {})
    const t0 = Date.now()
    const err = await expectError(
      () => started(`http://127.0.0.1:${srv.port}/health`, never, { maxMs: 200, pollMs: 30 }),
      "timeout must throw",
    )
    const elapsed = Date.now() - t0
    need(elapsed >= 170 && elapsed < 1_500, `Unexpected timeout duration: ${elapsed} ms`)
    need(err.message.includes("200") && err.message.includes("/health"), `Unexpected timeout message: ${err.message}`)
  } finally {
    srv.stop(true)
  }
}

const totalMs = Date.now() - tStart
need(totalMs < 5_000, `pace.ts took ${totalMs} ms (must stay below 5,000 ms)`)
console.log(`All pace.ts checks passed in ${totalMs} ms.`)
