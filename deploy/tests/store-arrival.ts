/**
 * Repeatable local benchmark and regression check measuring actual storage arrival latency
 * across interrupted TerraScale transactions for both the main (`src/store.ts`) and private
 * (`src/private-store.ts`) write queues using `deploy/fake-ts.ts` and the unmodified vendored
 * `@terrascale/sdk`.
 *
 * Modes:
 * - `bun deploy/tests/store-arrival.ts`: runs 3 isolated trials per case for both queues against
 *   the current checkout, prints raw samples, medians, SDK error flags, interruption phases, and
 *   duplicate counts, and fails if any unrelated repaired arrival is >= 250 ms.
 * - `bun deploy/tests/store-arrival.ts --compare bbfb0ddca`: runs the identical harness and
 *   fixture against the historical revision and current store sources in isolated temporary
 *   directories with the same SDK (without touching git checkout or HOME), reporting historical
 *   failures as baseline and enforcing the repaired threshold on current.
 */
import assert from "node:assert/strict"
import { once } from "node:events"
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import type { SdkError } from "@terrascale/sdk"
import { fakeTs, type FakeTsMutation } from "../fake-ts.ts"

type QueueName = "main" | "private"
type CaseName = "healthy" | "pre-submit-reset" | "lost-commit-response" | "persistent-failure"
type RunMode = "repaired" | "baseline"

type RecordedSdkError = {
  kind: string
  code: string
  status: number | null
  retryable?: boolean
  outcomeUnknown?: boolean
  message: string
}

type TrialResult = {
  queue: QueueName
  caseName: CaseName
  trial: number
  mode: RunMode
  localVisible: boolean
  localVisibleMs: number
  secondArrivalMs: number | null
  timedOut: boolean
  phase: "none" | "pre-submit-reset" | "post-commit-drop" | "persistent-pre-submit-reset"
  preSubmitResets: number
  postCommitDrops: number
  forwardedTxs: number
  txAttempts: number
  interruptedBeforeSubmit: boolean
  interruptedAfterCommit: boolean
  firstUnresolvedAtSecondArrival: boolean
  firstMutations: number
  secondMutations: number
  firstDuplicates: number
  secondDuplicates: number
  sdkErrors: RecordedSdkError[]
  proxyErrors: string[]
}

type CaseSummary = {
  rev: string
  mode: RunMode
  queue: QueueName
  caseName: CaseName
  trials: TrialResult[]
  arrivalMedianMs: number | null
  arrivalMaxMs: number | null
  localMedianMs: number
  timedOutCount: number
  firstDuplicatesTotal: number
  secondDuplicatesTotal: number
  sdkFlagSummaries: string[]
  passed: boolean
}

const QUEUES: readonly QueueName[] = ["main", "private"]
const CASES: readonly CaseName[] = ["healthy", "pre-submit-reset", "lost-commit-response", "persistent-failure"]
const TRIALS = 3
const SECOND_ENQUEUE_DELAY_MS = 80
const REPAIRED_THRESHOLD_MS = 250
const REPORTED_HEALTHY_LOW_MS = 17
const REPORTED_HEALTHY_HIGH_MS = 18
const REPORTED_STALL_MS = 9940
const FAKE_API_KEY = "fake-ts-key"
const FAKE_DATABASE = "main"
const PRIVATE_NS = "arrival_bench"
const WORKER_PREFIX = "TRIAL_JSON "

const ARRIVAL_DEADLINE_MS: Record<CaseName, number> = {
  healthy: 5_000,
  "pre-submit-reset": 15_000,
  "lost-commit-response": 15_000,
  "persistent-failure": 12_000,
}

function round2(n: number): number {
  return +n.toFixed(2)
}

function median(values: number[]): number | null {
  if (!values.length) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const val = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
  return round2(val)
}

function formatMs(val: number | null): string {
  return val === null ? "TIMEOUT" : `${val.toFixed(1)}ms`
}

function formatSdkErrorFlags(err: RecordedSdkError): string {
  return `${err.kind}/${err.code}(status=${err.status ?? "null"},retryable=${String(err.retryable)},outcomeUnknown=${String(err.outcomeUnknown)})`
}

function uniqueSdkFlags(trials: TrialResult[]): string[] {
  const seen = new Set<string>()
  for (const t of trials) {
    for (const e of t.sdkErrors) seen.add(formatSdkErrorFlags(e))
  }
  return [...seen]
}

function hasExpectedUnknownNetworkError(errors: RecordedSdkError[]): boolean {
  return errors.some(e => e.kind === "network" && e.retryable === false && e.outcomeUnknown === true)
}

function isQueueName(x: string | undefined): x is QueueName {
  return x === "main" || x === "private"
}

function isCaseName(x: string | undefined): x is CaseName {
  return x === "healthy" || x === "pre-submit-reset" || x === "lost-commit-response" || x === "persistent-failure"
}

function isRunMode(x: string | undefined): x is RunMode {
  return x === "repaired" || x === "baseline"
}

type TxOp = { op: string; collection: string; id: string; data?: Record<string, unknown> }

async function runTrialWorker(queue: QueueName, caseName: CaseName, trial: number, mode: RunMode): Promise<void> {
  const isPrivate = queue === "private"
  const targetCollection = isPrivate ? "private_kv" : "rooms"
  const firstId = `first-${queue}-${caseName}-${trial}`
  const secondId = `second-${queue}-${caseName}-${trial}`
  const firstDocId = isPrivate ? `${PRIVATE_NS}__k_${firstId}` : firstId
  const secondDocId = isPrivate ? `${PRIVATE_NS}__k_${secondId}` : secondId

  let secondFirstMutation: FakeTsMutation | undefined
  let firstUnresolvedAtSecondArrival = false
  const secondArrived = Promise.withResolvers<FakeTsMutation>()

  const ts = fakeTs({
    apiKey: FAKE_API_KEY,
    database: FAKE_DATABASE,
    trackMutations: true,
    onMutation(ev) {
      if (ev.collection === targetCollection && ev.id === secondDocId && !secondFirstMutation) {
        secondFirstMutation = ev
        firstUnresolvedAtSecondArrival = ts.mutationCount(targetCollection, firstDocId) === 0
        secondArrived.resolve(ev)
      }
    },
  })

  let txAttempts = 0
  let forwardedTxs = 0
  let preSubmitResets = 0
  let postCommitDrops = 0
  let interruptedBeforeSubmit = false
  let interruptedAfterCommit = false
  const proxyErrors: string[] = []
  let closing = false
  const sseAbort = new AbortController()

  async function handleProxy(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET"
    const path = req.url ?? "/"
    const cleanPath = path.split("?")[0] ?? "/"
    let body = ""
    req.setEncoding("utf8")
    for await (const chunk of req) body += chunk

    const isTx = method === "POST" && cleanPath === `/databases/${encodeURIComponent(FAKE_DATABASE)}/transactions`
    let ops: TxOp[] = []
    if (isTx) {
      txAttempts++
      try {
        const parsed = JSON.parse(body) as { operations?: TxOp[] }
        ops = Array.isArray(parsed.operations) ? parsed.operations : []
      } catch {
        ops = []
      }
    }

    const touchesFirst = isTx && ops.some(o => o.collection === targetCollection && o.id === firstDocId)

    // Pre-submit interruption: destroy the loopback connection before forwarding to fakeTs.
    if (touchesFirst && ((caseName === "pre-submit-reset" && preSubmitResets === 0) || caseName === "persistent-failure")) {
      const beforeCount = ts.mutationCount(targetCollection, firstDocId)
      preSubmitResets++
      res.destroy()
      req.socket?.destroy()
      if (ts.mutationCount(targetCollection, firstDocId) === beforeCount) interruptedBeforeSubmit = true
      return
    }

    const beforeCommitCount = touchesFirst ? ts.mutationCount(targetCollection, firstDocId) : 0
    if (isTx) forwardedTxs++

    const isEvents = method === "GET" && cleanPath === `/databases/${encodeURIComponent(FAKE_DATABASE)}/events`
    const upstream = await fetch(ts.env.TS_URL + path, {
      method,
      body: body || undefined,
      redirect: "error",
      signal: isEvents ? sseAbort.signal : undefined,
      headers: {
        "content-type": req.headers["content-type"] ?? "application/json",
        authorization: `Bearer ${ts.env.TS_KEY}`,
      },
    })

    const contentType = upstream.headers.get("content-type") ?? "application/json"
    if (contentType.startsWith("text/event-stream")) {
      res.writeHead(upstream.status, { "content-type": contentType, "cache-control": "no-cache" })
      const reader = upstream.body?.getReader()
      if (!reader) {
        res.end()
        return
      }
      res.on("close", () => void reader.cancel().catch(() => {}))
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        if (closing || res.destroyed) break
        res.write(next.value)
      }
      if (!res.destroyed) res.end()
      return
    }

    const reply = await upstream.text()

    // Post-commit drop: fakeTs has already committed; destroy connection before sending response to SDK.
    if (touchesFirst && caseName === "lost-commit-response" && postCommitDrops === 0 && upstream.ok) {
      const afterCommitCount = ts.mutationCount(targetCollection, firstDocId)
      if (afterCommitCount > beforeCommitCount) interruptedAfterCommit = true
      postCommitDrops++
      res.destroy()
      req.socket?.destroy()
      return
    }

    if (!res.destroyed) {
      res.writeHead(upstream.status, { "content-type": contentType })
      res.end(reply)
    }
  }

  const proxy = createServer((req, res) => {
    void handleProxy(req, res).catch(err => {
      if (!closing && !res.destroyed) proxyErrors.push(err instanceof Error ? err.message : String(err))
      if (!res.destroyed) res.destroy()
    })
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  const addr = proxy.address()
  if (!addr || typeof addr === "string") throw new Error("Proxy failed to bind loopback port")
  const proxyUrl = `http://127.0.0.1:${addr.port}`

  try {
    // Configure explicit fake credentials pointing through the isolated loopback proxy.
    delete process.env.TS_KEY_FILE
    process.env.TS_URL = proxyUrl
    process.env.TS_KEY = FAKE_API_KEY
    process.env.TS_DATABASE = FAKE_DATABASE

    const store = await import("../../src/store.ts")
    const { privateTable, settledPrivate } = await import("../../src/private-store.ts")

    const sdkErrors: RecordedSdkError[] = []
    const dbClient = store.db
    if (!dbClient) throw new Error("store.db was not initialized with explicit TS_KEY")

    // Read-only observer around db.runTransaction to capture exact SdkError flags from unmodified SDK.
    const origRunTx = dbClient.runTransaction.bind(dbClient)
    dbClient.runTransaction = async (request, options) => {
      const res = await origRunTx(request, options)
      if (!res.ok) {
        const err: SdkError = res.error
        sdkErrors.push({
          kind: err.kind,
          code: err.code,
          status: err.status,
          retryable: err.retryable,
          outcomeUnknown: err.outcomeUnknown,
          message: err.message,
        })
      }
      return res
    }

    const table = privateTable<{ id: string; name: string; members: string[]; gods: string[] }>(PRIVATE_NS)
    await store.openStore()
    // Let flush loops park cleanly on their idle wake promises before trial timing begins.
    await Bun.sleep(20)

    const makeDoc = (id: string, name: string) => ({ id, name, members: [] as string[], gods: [] as string[] })

    // 1. Enqueue first document (which will be healthy or interrupted depending on caseName).
    if (isPrivate) table.set(firstId, makeDoc(firstId, "first"))
    else store.save("room", makeDoc(firstId, "first"))

    // 2. Wait exactly 80 ms, then enqueue an unrelated second document.
    await Bun.sleep(SECOND_ENQUEUE_DELAY_MS)

    let notifiedSync = false
    let leakedPublic = false
    const unlisten = store.listen(c => {
      if (isPrivate) {
        leakedPublic = true
      } else if (c.kind === "room" && "doc" in c && c.doc.id === secondId) {
        notifiedSync = true
      }
    })

    const secondEnqueueAt = performance.now()
    if (isPrivate) table.set(secondId, makeDoc(secondId, "second"))
    else store.save("room", makeDoc(secondId, "second"))

    const localDoc = isPrivate ? table.get(secondId) : store.get("room", secondId)
    const localVisibleMs = round2(performance.now() - secondEnqueueAt)
    const localVisible = isPrivate
      ? Boolean(localDoc && localDoc.name === "second" && !leakedPublic)
      : Boolean(localDoc && localDoc.name === "second" && notifiedSync)
    unlisten()

    // 3. Wait for the unrelated second document to reach actual storage mutation in fakeTs.
    const deadlineMs = ARRIVAL_DEADLINE_MS[caseName]
    let timedOut = false
    let arrivalTimer: ReturnType<typeof setTimeout> | undefined
    const arrivalOutcome = await Promise.race([
      secondArrived.promise.then(ev => ({ ok: true as const, ev })),
      new Promise<{ ok: false }>(resolveTimeout => {
        arrivalTimer = setTimeout(() => resolveTimeout({ ok: false }), deadlineMs)
      }),
    ])
    if (arrivalTimer) clearTimeout(arrivalTimer)

    let secondArrivalMs: number | null = null
    if (arrivalOutcome.ok) {
      secondArrivalMs = round2(Math.max(0, arrivalOutcome.ev.atMs - secondEnqueueAt))
    } else {
      timedOut = true
    }

    // 4. Short post-arrival observation window to catch immediate duplicates or settle healthy runs.
    if (caseName === "healthy" && !timedOut) {
      await (isPrivate ? settledPrivate(1_000) : store.settled(1_000))
    } else if (!timedOut) {
      await Bun.sleep(150)
    }

    const firstMutations = ts.mutationCount(targetCollection, firstDocId)
    const secondMutations = ts.mutationCount(targetCollection, secondDocId)
    const phase: TrialResult["phase"] =
      caseName === "healthy"
        ? "none"
        : caseName === "pre-submit-reset"
          ? "pre-submit-reset"
          : caseName === "lost-commit-response"
            ? "post-commit-drop"
            : "persistent-pre-submit-reset"

    const result: TrialResult = {
      queue,
      caseName,
      trial,
      mode,
      localVisible,
      localVisibleMs,
      secondArrivalMs,
      timedOut,
      phase,
      preSubmitResets,
      postCommitDrops,
      forwardedTxs,
      txAttempts,
      interruptedBeforeSubmit,
      interruptedAfterCommit,
      firstUnresolvedAtSecondArrival,
      firstMutations,
      secondMutations,
      firstDuplicates: Math.max(0, firstMutations - 1),
      secondDuplicates: Math.max(0, secondMutations - 1),
      sdkErrors,
      proxyErrors,
    }

    console.log(WORKER_PREFIX + JSON.stringify(result))
  } finally {
    closing = true
    sseAbort.abort()
    proxy.close()
    proxy.closeAllConnections()
    await ts.close()
  }

  process.exit(0)
}

function findNodeModules(startDir: string): string {
  let dir = resolve(startDir)
  for (;;) {
    const candidate = join(dir, "node_modules")
    if (existsSync(candidate)) return candidate
    const parent = dirname(dir)
    if (parent === dir) throw new Error(`Could not locate node_modules starting from ${startDir}`)
    dir = parent
  }
}

function prepareSandbox(repoRoot: string, nodeModulesPath: string, rev: string | null): { dir: string; label: string } {
  const tag = rev ? `rev-${rev.replace(/[^A-Za-z0-9._-]/g, "_")}` : "current"
  const dir = mkdtempSync(join(tmpdir(), `ichor-store-arrival-${tag}-`))
  try {
    let label = "current"
    if (rev) {
      const check = Bun.spawnSync(["git", "rev-parse", "--verify", `${rev}^{commit}`], {
        cwd: repoRoot,
        stdout: "pipe",
        stderr: "pipe",
      })
      if (check.exitCode !== 0) {
        const stderr = new TextDecoder().decode(check.stderr).trim()
        throw new Error(`Invalid git revision ${rev}: ${stderr || `exit ${check.exitCode}`}`)
      }
      const sha = new TextDecoder().decode(check.stdout).trim()
      label = `${rev} (${sha.slice(0, 9)})`

      const archive = Bun.spawnSync(["git", "archive", "--format=tar", sha, "src"], {
        cwd: repoRoot,
        stdout: "pipe",
        stderr: "pipe",
      })
      if (archive.exitCode !== 0) {
        const stderr = new TextDecoder().decode(archive.stderr).trim()
        throw new Error(`git archive failed for ${rev}: ${stderr || `exit ${archive.exitCode}`}`)
      }
      const extract = Bun.spawnSync(["tar", "-xf", "-", "-C", dir], {
        stdin: archive.stdout,
        stdout: "pipe",
        stderr: "pipe",
      })
      if (extract.exitCode !== 0) {
        const stderr = new TextDecoder().decode(extract.stderr).trim()
        throw new Error(`tar extract failed for ${rev}: ${stderr || `exit ${extract.exitCode}`}`)
      }
    } else {
      cpSync(join(repoRoot, "src"), join(dir, "src"), { recursive: true })
    }

    symlinkSync(nodeModulesPath, join(dir, "node_modules"), "dir")
    copyFileSync(join(repoRoot, "package.json"), join(dir, "package.json"))
    if (existsSync(join(repoRoot, "tsconfig.json"))) {
      copyFileSync(join(repoRoot, "tsconfig.json"), join(dir, "tsconfig.json"))
    }
    mkdirSync(join(dir, "deploy", "tests"), { recursive: true })
    copyFileSync(join(repoRoot, "deploy", "fake-ts.ts"), join(dir, "deploy", "fake-ts.ts"))
    copyFileSync(join(repoRoot, "deploy", "tests", "store-arrival.ts"), join(dir, "deploy", "tests", "store-arrival.ts"))
    return { dir, label }
  } catch (err) {
    rmSync(dir, { recursive: true, force: true })
    throw err
  }
}

async function spawnTrial(
  workDir: string,
  scriptPath: string,
  queue: QueueName,
  caseName: CaseName,
  trial: number,
  mode: RunMode,
): Promise<TrialResult> {
  const trialHome = mkdtempSync(join(tmpdir(), `ichor-arrival-home-${queue}-${trial}-`))
  const hardTimeoutMs = ARRIVAL_DEADLINE_MS[caseName] + 8_000
  try {
    const proc = Bun.spawn([process.execPath, scriptPath, "--worker", queue, caseName, String(trial), mode], {
      cwd: workDir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: trialHome,
        ICHOR_HOME: trialHome,
        ICHOR_TEST: "1",
      },
      stdout: "pipe",
      stderr: "pipe",
    })

    let killedByDeadline = false
    const timer = setTimeout(() => {
      killedByDeadline = true
      try { proc.kill("SIGKILL") } catch {}
    }, hardTimeoutMs)

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    clearTimeout(timer)

    if (killedByDeadline) {
      throw new Error(`Trial ${queue}/${caseName}#${trial} (${mode}) exceeded hard deadline (${hardTimeoutMs}ms)`)
    }
    if (exitCode !== 0) {
      throw new Error(`Trial ${queue}/${caseName}#${trial} (${mode}) exited ${exitCode}:\n${stderr || stdout}`)
    }

    const line = stdout.split(/\r?\n/).find(l => l.startsWith(WORKER_PREFIX))
    if (!line) {
      throw new Error(`Trial ${queue}/${caseName}#${trial} (${mode}) produced no ${WORKER_PREFIX} output:\n${stdout}\n${stderr}`)
    }
    return JSON.parse(line.slice(WORKER_PREFIX.length)) as TrialResult
  } finally {
    rmSync(trialHome, { recursive: true, force: true })
  }
}

function summarizeCase(rev: string, mode: RunMode, queue: QueueName, caseName: CaseName, trials: TrialResult[]): CaseSummary {
  const arrivalSamples = trials.map(t => t.secondArrivalMs).filter((x): x is number => x !== null)
  const arrivalMedianMs = median(arrivalSamples)
  const arrivalMaxMs = arrivalSamples.length ? round2(Math.max(...arrivalSamples)) : null
  const localMedianMs = median(trials.map(t => t.localVisibleMs)) ?? 0
  const timedOutCount = trials.filter(t => t.timedOut).length
  const firstDuplicatesTotal = trials.reduce((sum, t) => sum + t.firstDuplicates, 0)
  const secondDuplicatesTotal = trials.reduce((sum, t) => sum + t.secondDuplicates, 0)
  const sdkFlagSummaries = uniqueSdkFlags(trials)

  const passed = trials.every(t =>
    t.localVisible
    && t.secondArrivalMs !== null
    && t.secondArrivalMs < REPAIRED_THRESHOLD_MS
    && t.secondDuplicates === 0
    && (caseName !== "lost-commit-response" || t.firstDuplicates === 0)
    && (caseName !== "persistent-failure" || (t.firstUnresolvedAtSecondArrival && t.firstMutations === 0)),
  )

  return {
    rev,
    mode,
    queue,
    caseName,
    trials,
    arrivalMedianMs,
    arrivalMaxMs,
    localMedianMs,
    timedOutCount,
    firstDuplicatesTotal,
    secondDuplicatesTotal,
    sdkFlagSummaries,
    passed,
  }
}

async function runSuite(revLabel: string, workDir: string, scriptPath: string, mode: RunMode): Promise<CaseSummary[]> {
  console.log(`\n=== SUITE rev=${revLabel} mode=${mode} ===`)
  const summaries: CaseSummary[] = []

  // Run one main trial and one private trial concurrently to keep latency jitter minimal while
  // keeping baseline 10s-stall runs well inside check deadlines.
  for (const caseName of CASES) {
    const byQueue: Record<QueueName, TrialResult[]> = { main: [], private: [] }
    for (let trial = 1; trial <= TRIALS; trial++) {
      const [mainRes, privateRes] = await Promise.all([
        spawnTrial(workDir, scriptPath, "main", caseName, trial, mode),
        spawnTrial(workDir, scriptPath, "private", caseName, trial, mode),
      ])
      byQueue.main.push(mainRes)
      byQueue.private.push(privateRes)
    }

    for (const queue of QUEUES) {
      const trials = byQueue[queue]
      const summary = summarizeCase(revLabel, mode, queue, caseName, trials)
      summaries.push(summary)

      for (const t of trials) {
        const flags = t.sdkErrors.length ? t.sdkErrors.map(formatSdkErrorFlags).join(";") : "none"
        console.log(
          `  TRIAL rev=${revLabel} queue=${t.queue} case=${t.caseName} trial=${t.trial}/${TRIALS}`
          + ` arrival=${formatMs(t.secondArrivalMs)} local=${t.localVisibleMs.toFixed(2)}ms(ok=${t.localVisible})`
          + ` phase=${t.phase} pre_resets=${t.preSubmitResets} post_drops=${t.postCommitDrops}`
          + ` before_submit=${t.interruptedBeforeSubmit} after_commit=${t.interruptedAfterCommit}`
          + ` first_muts=${t.firstMutations} second_muts=${t.secondMutations}`
          + ` first_dups=${t.firstDuplicates} second_dups=${t.secondDuplicates}`
          + ` first_unresolved=${t.firstUnresolvedAtSecondArrival}`
          + ` sdk_err=${flags}`,
        )
      }

      const samplesStr = trials.map(t => formatMs(t.secondArrivalMs)).join(", ")
      const status = summary.passed ? "PASS" : mode === "baseline" ? "BASELINE_FAIL" : "FAIL"
      console.log(
        `  MEDIAN rev=${revLabel} queue=${queue} case=${caseName}`
        + ` arrival_median=${formatMs(summary.arrivalMedianMs)} arrival_max=${formatMs(summary.arrivalMaxMs)}`
        + ` local_median=${summary.localMedianMs.toFixed(2)}ms`
        + ` samples=[${samplesStr}] timeouts=${summary.timedOutCount}`
        + ` first_dups_total=${summary.firstDuplicatesTotal} second_dups_total=${summary.secondDuplicatesTotal}`
        + ` sdk_flags=[${summary.sdkFlagSummaries.join("; ") || "none"}] status=${status}`,
      )
    }
  }

  return summaries
}

function assertSuiteInvariants(summaries: CaseSummary[], enforceRepairedThreshold: boolean): void {
  for (const summary of summaries) {
    for (const t of summary.trials) {
      const tag = `${summary.rev} ${t.queue}/${t.caseName}#${t.trial}`
      assert.deepEqual(t.proxyErrors, [], `${tag}: unexpected proxy errors`)
      assert.equal(t.localVisible, true, `${tag}: synchronous local visibility failed`)

      if (t.caseName === "healthy") {
        assert.equal(t.preSubmitResets, 0, `${tag}: healthy case must not inject pre-submit resets`)
        assert.equal(t.postCommitDrops, 0, `${tag}: healthy case must not inject post-commit drops`)
        assert.equal(t.sdkErrors.length, 0, `${tag}: healthy case must not see SDK errors`)
        assert.equal(t.firstMutations, 1, `${tag}: first document must commit once`)
        assert.equal(t.secondMutations, 1, `${tag}: second document must commit once`)
      } else if (t.caseName === "pre-submit-reset") {
        assert.equal(t.preSubmitResets, 1, `${tag}: expected exactly 1 pre-submit reset`)
        assert.equal(t.interruptedBeforeSubmit, true, `${tag}: reset must happen before fixture commit`)
        assert.equal(t.postCommitDrops, 0, `${tag}: pre-submit-reset must not drop after commit`)
        assert.ok(
          hasExpectedUnknownNetworkError(t.sdkErrors),
          `${tag}: expected SDK error with kind=network, retryable=false, outcomeUnknown=true; got ${JSON.stringify(t.sdkErrors)}`,
        )
      } else if (t.caseName === "lost-commit-response") {
        assert.equal(t.postCommitDrops, 1, `${tag}: expected exactly 1 post-commit response drop`)
        assert.equal(t.interruptedAfterCommit, true, `${tag}: fixture must commit before response drop`)
        assert.equal(t.preSubmitResets, 0, `${tag}: lost-commit-response must not reset before submit`)
        assert.ok(
          hasExpectedUnknownNetworkError(t.sdkErrors),
          `${tag}: expected SDK error with kind=network, retryable=false, outcomeUnknown=true; got ${JSON.stringify(t.sdkErrors)}`,
        )
      } else if (t.caseName === "persistent-failure") {
        assert.ok(t.preSubmitResets >= 1, `${tag}: expected at least 1 persistent pre-submit reset`)
        assert.equal(t.interruptedBeforeSubmit, true, `${tag}: persistent reset must happen before fixture commit`)
        assert.equal(t.firstMutations, 0, `${tag}: persistently failing document must remain unmutated in fixture`)
        assert.ok(
          hasExpectedUnknownNetworkError(t.sdkErrors),
          `${tag}: expected SDK error with kind=network, retryable=false, outcomeUnknown=true; got ${JSON.stringify(t.sdkErrors)}`,
        )
      }

      if (enforceRepairedThreshold) {
        assert.equal(t.timedOut, false, `${tag}: unrelated write timed out waiting for storage`)
        assert.ok(t.secondArrivalMs !== null, `${tag}: missing storage arrival timestamp`)
        assert.ok(
          t.secondArrivalMs < REPAIRED_THRESHOLD_MS,
          `${tag}: unrelated storage arrival ${t.secondArrivalMs}ms >= ${REPAIRED_THRESHOLD_MS}ms`,
        )
        assert.equal(t.secondDuplicates, 0, `${tag}: unrelated document had duplicate mutations (${t.secondMutations})`)
        if (t.caseName === "lost-commit-response") {
          assert.equal(t.firstDuplicates, 0, `${tag}: lost commit response caused duplicate mutation (${t.firstMutations})`)
        }
        if (t.caseName === "persistent-failure") {
          assert.equal(
            t.firstUnresolvedAtSecondArrival,
            true,
            `${tag}: unrelated write must arrive while failed item remains unresolved`,
          )
        }
      }
    }
  }
}

function parseCompareArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--compare") {
      const next = argv[i + 1]
      if (!next || next.startsWith("--")) throw new Error("--compare requires a git revision (e.g. --compare bbfb0ddca)")
      return next
    }
    if (arg.startsWith("--compare=")) {
      const value = arg.slice("--compare=".length)
      if (!value) throw new Error("--compare requires a git revision (e.g. --compare bbfb0ddca)")
      return value
    }
  }
  return undefined
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2)

  // Internal isolated child-trial entry point.
  if (argv[0] === "--worker") {
    const queue = argv[1]
    const caseName = argv[2]
    const trialNum = Number(argv[3])
    const mode = argv[4]
    if (!isQueueName(queue) || !isCaseName(caseName) || !Number.isInteger(trialNum) || trialNum < 1 || !isRunMode(mode)) {
      throw new Error(`Invalid --worker arguments: ${argv.join(" ")}`)
    }
    await runTrialWorker(queue, caseName, trialNum, mode)
    return
  }

  const compareRev = parseCompareArg(argv)
  const repoRoot = resolve(import.meta.dir, "../..")

  console.log(
    `STORE ARRIVAL BENCHMARK trials=${TRIALS} second_delay_ms=${SECOND_ENQUEUE_DELAY_MS}`
    + ` repaired_threshold_ms=${REPAIRED_THRESHOLD_MS}`
    + ` reference_healthy_ms=${REPORTED_HEALTHY_LOW_MS}-${REPORTED_HEALTHY_HIGH_MS}`
    + ` reference_stall_ms=${REPORTED_STALL_MS}`
    + (compareRev ? ` compare=${compareRev}` : ""),
  )

  if (!compareRev) {
    const currentSummaries = await runSuite("current", repoRoot, import.meta.path, "repaired")

    console.log("\n=== REFERENCE COMPARISON (current vs reported baseline) ===")
    for (const s of currentSummaries) {
      const ref = s.caseName === "healthy"
        ? `reported_healthy=${REPORTED_HEALTHY_LOW_MS}-${REPORTED_HEALTHY_HIGH_MS}ms`
        : `reported_stall=${REPORTED_STALL_MS}ms threshold=<${REPAIRED_THRESHOLD_MS}ms`
      console.log(`  ${s.queue.padEnd(7)} ${s.caseName.padEnd(21)} median=${formatMs(s.arrivalMedianMs).padEnd(9)} max=${formatMs(s.arrivalMaxMs).padEnd(9)} ${ref}`)
    }

    assertSuiteInvariants(currentSummaries, true)
    console.log(`\nPASS: all ${currentSummaries.length * TRIALS} trials arrived under ${REPAIRED_THRESHOLD_MS}ms with verified interruption phases and SDK error flags.`)
    return
  }

  // --compare <rev>: materialize both historical and current sources in isolated temp directories with the same SDK.
  const nodeModulesPath = findNodeModules(repoRoot)
  const baselineBox = prepareSandbox(repoRoot, nodeModulesPath, compareRev)
  const currentBox = prepareSandbox(repoRoot, nodeModulesPath, null)

  try {
    const baselineSummaries = await runSuite(
      baselineBox.label,
      baselineBox.dir,
      join(baselineBox.dir, "deploy", "tests", "store-arrival.ts"),
      "baseline",
    )
    const currentSummaries = await runSuite(
      currentBox.label,
      currentBox.dir,
      join(currentBox.dir, "deploy", "tests", "store-arrival.ts"),
      "repaired",
    )

    console.log(`\n=== COMPARISON (${baselineBox.label} vs current | reported healthy ${REPORTED_HEALTHY_LOW_MS}-${REPORTED_HEALTHY_HIGH_MS}ms, reported stall ${REPORTED_STALL_MS}ms) ===`)
    for (const cur of currentSummaries) {
      const base = baselineSummaries.find(b => b.queue === cur.queue && b.caseName === cur.caseName)!
      const baseStatus = base.passed ? "PASS" : "BASELINE_FAIL"
      const curStatus = cur.passed ? "PASS" : "FAIL"
      console.log(
        `  ${cur.queue.padEnd(7)} ${cur.caseName.padEnd(21)}`
        + ` baseline=${formatMs(base.arrivalMedianMs).padEnd(9)}(${baseStatus.padEnd(13)})`
        + ` current=${formatMs(cur.arrivalMedianMs).padEnd(9)}(${curStatus})`
        + ` dups(base=${base.firstDuplicatesTotal}/${base.secondDuplicatesTotal}, cur=${cur.firstDuplicatesTotal}/${cur.secondDuplicatesTotal})`,
      )
    }

    // Verify baseline harness integrity (faults & SDK flags observed) without failing on old stalls.
    assertSuiteInvariants(baselineSummaries, false)
    // Enforce repaired threshold and invariants on current store sources.
    assertSuiteInvariants(currentSummaries, true)
    console.log(`\nPASS: baseline ${baselineBox.label} recorded and current passed all ${currentSummaries.length * TRIALS} trials under ${REPAIRED_THRESHOLD_MS}ms.`)
  } finally {
    rmSync(baselineBox.dir, { recursive: true, force: true })
    rmSync(currentBox.dir, { recursive: true, force: true })
  }
}

await main()
