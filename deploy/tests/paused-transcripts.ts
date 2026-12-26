/** Offline proof that /agents/* serves saved transcripts while paused, with no worker calls or writes, and preserves normal live behavior when unpaused. */
import assert from "node:assert/strict"
import type { KeptAgent } from "../../src/agents/types.ts"
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

type StoredTranscript = {
  v: 1
  messages: Array<{ turn: number; who: "told" | "owner" | "agent"; text: string }>
  size: number
}

const mode = process.env.ICHOR_PAUSED_ROUTE_MODE
const root = process.env.ICHOR_PAUSED_ROUTE_ROOT

function makeTranscript(text: string): StoredTranscript {
  return {
    v: 1,
    messages: [
      { turn: 1, who: "told", text: "Prompt" },
      { turn: 1, who: "agent", text },
    ],
    size: text.length + 12,
  }
}

function writeGz(dir: string, id: string, data: StoredTranscript) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(join(dir, id), Bun.gzipSync(Buffer.from(JSON.stringify(data), "utf8")), { mode: 0o600 })
}

if (!mode || !root) {
  const tmp = `/tmp/ichor-paused-route-${process.pid}-${Date.now()}`
  const t3Dir = join(tmp, "fake-t3")
  const verDir = join(t3Dir, "runtime/versions/t1")
  const t3CallsFile = join(tmp, "t3-calls.txt")
  mkdirSync(join(t3Dir, "userdata"), { recursive: true })
  mkdirSync(verDir, { recursive: true })
  writeFileSync(join(t3Dir, "userdata/server-runtime.json"), JSON.stringify({ serverVersion: "t1" }))
  writeFileSync(join(verDir, "t3"), `#!/usr/bin/env bash
echo "$*" >> "${t3CallsFile}"
printf '{"thread":{"status":"running","link":"t3://x","updatedAt":"2026-01-01T00:00:00Z"},"messages":[{"role":"user","runId":"r:ordinal:1","text":"Prompt"},{"role":"assistant","runId":"r:ordinal:1","text":"Live reply"}]}'
`)
  chmodSync(join(verDir, "t3"), 0o755)

  const tsHits: string[] = []
  const fakeTs = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      tsHits.push(`${req.method} ${new URL(req.url).pathname}`)
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/tx-only-remote")) {
        return new Response(Bun.gzipSync(Buffer.from(JSON.stringify(makeTranscript("Saved in TerraScale")))))
      }
      return Response.json({ error: { code: "NOT_FOUND", message: "No saved copy." } }, { status: 404 })
    },
  })

  const runCase = async (name: string, opts: { paused: boolean; ts: boolean }) => {
    const home = join(tmp, name)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    if (opts.paused) writeFileSync(join(home, "automation-paused"), "")
    const callsBefore = (() => { try { return readFileSync(t3CallsFile, "utf8").trim().split("\n").filter(Boolean).length } catch { return 0 } })()
    const tsBefore = tsHits.length
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: {
        PATH: process.env.PATH!,
        HOME: home,
        ICHOR_HOME: home,
        T3CODE_HOME: t3Dir,
        ICHOR_PAUSED_ROUTE_MODE: name,
        ICHOR_PAUSED_ROUTE_ROOT: home,
        ...(opts.ts ? { TS_KEY: "test-key", TS_URL: fakeTs.url.toString().replace(/\/$/, ""), TS_DATABASE: "main" } : {}),
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    const callsAfter = (() => { try { return readFileSync(t3CallsFile, "utf8").trim().split("\n").filter(Boolean).length } catch { return 0 } })()
    const tsDelta = tsHits.length - tsBefore
    const t3Delta = callsAfter - callsBefore
    assert.equal(code, 0, `${name} failed (exit ${code}):\n${stdout}\n${stderr}`)
    return { t3Delta, tsDelta }
  }

  try {
    const pausedLocal = await runCase("paused-local", { paused: true, ts: false })
    assert.equal(pausedLocal.t3Delta, 0, `paused-local made ${pausedLocal.t3Delta} t3 call(s)`)
    assert.equal(pausedLocal.tsDelta, 0, `paused-local made ${pausedLocal.tsDelta} TerraScale call(s)`)

    const pausedTs = await runCase("paused-ts", { paused: true, ts: true })
    assert.equal(pausedTs.t3Delta, 0, `paused-ts made ${pausedTs.t3Delta} t3 call(s)`)
    assert.ok(pausedTs.tsDelta > 0)
    assert.ok(tsHits.every(hit => hit.startsWith("GET ") && hit.includes("/ichor_transcripts/") && !hit.includes("secret")), tsHits.join(", "))

    const liveLocal = await runCase("live-local", { paused: false, ts: false })
    assert.equal(liveLocal.t3Delta, 4, `live-local expected 4 t3 calls (2 live + 2 ended uncached), got ${liveLocal.t3Delta}`)
    assert.equal(liveLocal.tsDelta, 0, `live-local made ${liveLocal.tsDelta} TerraScale call(s)`)

    console.log("Paused transcripts: local and TerraScale reads made 0 worker calls and 0 writes; auth, pagination, and unpaused live paths preserved.")
  } finally {
    fakeTs.stop(true)
    rmSync(tmp, { recursive: true, force: true })
  }
} else {
  const { automationPaused, get, save } = await import("../../src/store.ts")
  const { agentsRoute, clearLiveCache } = await import("../../src/agents/route.ts")

  const owner = { id: "owner", owner: true, session: "s-owner" }
  const guest = { id: "guest", owner: false, session: "s-guest" }
  const txDir = join(root, "transcripts")
  const now = Date.now()
  const models = { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" }

  const getPage = async (path: string, me = owner, method = "GET") => {
    const url = new URL(`http://127.0.0.1${path}`)
    const res = await agentsRoute(new Request(url, { method }), url, me)
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }

  save("server", { id: "local", ssh: null, on: true })

  // Seed saved transcripts on disk for cached-only tests.
  writeGz(txDir, "tx-q-run", makeTranscript("Saved running quest reply"))
  writeGz(txDir, "tx-q-done", makeTranscript("Saved ended quest reply"))
  writeGz(txDir, "tx-q-miss", makeTranscript("Saved missing quest reply"))
  writeGz(txDir, "tx-q-nosrv", makeTranscript("Saved orphan server quest reply"))
  writeGz(txDir, "tx-g-run", makeTranscript("Saved running god reply"))
  writeGz(txDir, "tx-g-done", makeTranscript("Saved ended god reply"))
  // Outside directory file to prove path traversal guard holds while paused.
  writeFileSync(join(root, "secret"), Bun.gzipSync(Buffer.from(JSON.stringify(makeTranscript("LEAK")), "utf8")))

  const project = save("project", {
    id: "p1",
    name: "Sample",
    url: "https://example.invalid/sample.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
    godTurns: [
      { started: 1001, thread: "g-run-saved", server: "local", model: "p/m", state: "running", transcript: "tx-g-run", size: 20 },
      { started: 1002, thread: "g-run-empty", server: "local", model: "p/m", state: "running" },
      { started: 1003, ended: 1004, thread: "g-done-saved", server: "local", model: "p/m", state: "done", transcript: "tx-g-done", size: 20 },
      { started: 1005, ended: 1006, thread: "g-done-empty", server: "local", model: "p/m", state: "done" },
      { started: 1007, ended: 1008, thread: "g-done-remote-id", server: "local", model: "p/m", state: "done", transcript: "tx-only-remote", size: 20 },
    ],
  })

  const quest = save("quest", {
    id: "q1",
    n: 1,
    project: project.id,
    title: "Quest 1",
    goal: "Test",
    state: "working",
    round: 1,
    at: now,
    agents: [
      { thread: "q-run-saved", role: "leader", server: "local", model: "p/m", started: 2001, state: "running", transcript: "tx-q-run", size: 20 },
      { thread: "q-run-empty", role: "builder", n: 1, server: "local", model: "p/m", started: 2002, state: "running" },
      { thread: "q-done-saved", role: "builder", n: 2, server: "local", model: "p/m", started: 2003, ended: 2004, state: "done", transcript: "tx-q-done", size: 20 },
      { thread: "q-done-empty", role: "check", n: 2, server: "local", model: "p/m", started: 2005, ended: 2006, state: "done" },
      { thread: "q-done-miss", role: "judge", round: 1, server: "local", model: "p/m", started: 2007, ended: 2008, state: "done", transcript: "tx-q-miss", missing: true, size: 20 } as KeptAgent,
      { thread: "q-done-nosrv", role: "scout", n: 3, server: "gone-srv", model: "p/m", started: 2009, ended: 2010, state: "done", transcript: "tx-q-nosrv", size: 20 },
      { thread: "q-done-remote-id", role: "tester", n: 4, server: "local", model: "p/m", started: 2011, ended: 2012, state: "done", transcript: "tx-only-remote", size: 20 },
      { thread: "q-done-traversal", role: "repair", n: 5, server: "local", model: "p/m", started: 2013, ended: 2014, state: "done", transcript: "../secret", size: 20 },
    ],
  })

  // Auth & method checks hold in every mode.
  assert.equal((await getPage(`/agents/quest/${quest.id}/q-run-saved`, guest)).status, 404)
  assert.equal((await getPage(`/agents/quest/${quest.id}/q-run-saved`, owner, "POST")).status, 404)
  assert.equal((await getPage(`/agents/quest/${quest.id}/unknown`)).status, 404)
  assert.equal((await getPage(`/agents/god/${project.id}/99999`)).status, 404)

  // List endpoints still serve metadata.
  const qList = await getPage(`/agents/quest/${quest.id}`)
  assert.equal(qList.status, 200)
  assert.equal((qList.body.agents as unknown[]).length, 8)
  const gList = await getPage(`/agents/god/${project.id}`)
  assert.equal(gList.status, 200)
  assert.equal((gList.body.agents as unknown[]).length, 5)

  clearLiveCache()

  if (mode === "paused-local" || mode === "paused-ts") {
    assert.equal(automationPaused, true)
    const txFilesBefore = readdirSync(txDir).sort()

    // Running quest agent with saved local transcript: served cached, live=false, paused banner.
    const qRunSaved = await getPage(`/agents/quest/${quest.id}/q-run-saved`)
    assert.equal(qRunSaved.status, 200)
    assert.equal(qRunSaved.body.live, false)
    assert.match(String(qRunSaved.body.gone), /paused/)
    assert.equal((qRunSaved.body.messages as Array<{ text: string }>)[1]?.text, "Saved running quest reply")

    // Pagination / part / mark checks work on cached transcript while paused.
    const mark = String(qRunSaved.body.mark)
    const same = await getPage(`/agents/quest/${quest.id}/q-run-saved?have=${encodeURIComponent(mark)}`)
    assert.equal(same.body.same, true)
    const part = await getPage(`/agents/quest/${quest.id}/q-run-saved?message=1&part=0`)
    assert.equal(part.body.text, "Saved running quest reply")
    const before = await getPage(`/agents/quest/${quest.id}/q-run-saved?before=1`)
    assert.equal((before.body.messages as Array<{ text: string }>).length, 1)
    assert.equal((before.body.messages as Array<{ text: string }>)[0]?.text, "Prompt")

    // Running quest agent without saved transcript: empty, live=false, paused banner.
    const qRunEmpty = await getPage(`/agents/quest/${quest.id}/q-run-empty`)
    assert.equal(qRunEmpty.status, 200)
    assert.equal(qRunEmpty.body.live, false)
    assert.deepEqual(qRunEmpty.body.messages, [])
    assert.match(String(qRunEmpty.body.gone), /paused/)

    // Ended quest agent with saved local transcript: served cached, live=false, no gone banner.
    const qDoneSaved = await getPage(`/agents/quest/${quest.id}/q-done-saved`)
    assert.equal(qDoneSaved.status, 200)
    assert.equal(qDoneSaved.body.live, false)
    assert.equal(qDoneSaved.body.gone, undefined)
    assert.equal((qDoneSaved.body.messages as Array<{ text: string }>)[1]?.text, "Saved ended quest reply")

    // Ended quest agent marked missing / server gone keep their banners.
    const qDoneMiss = await getPage(`/agents/quest/${quest.id}/q-done-miss`)
    assert.equal(qDoneMiss.body.live, false)
    assert.match(String(qDoneMiss.body.gone), /gone from its server/)
    assert.equal((qDoneMiss.body.messages as Array<{ text: string }>)[1]?.text, "Saved missing quest reply")

    const qDoneNoSrv = await getPage(`/agents/quest/${quest.id}/q-done-nosrv`)
    assert.equal(qDoneNoSrv.body.live, false)
    assert.match(String(qDoneNoSrv.body.gone), /server is gone/)
    assert.equal((qDoneNoSrv.body.messages as Array<{ text: string }>)[1]?.text, "Saved orphan server quest reply")

    // Ended quest agent without saved copy: empty, live=false, paused banner, no store mutation.
    const qDoneEmpty = await getPage(`/agents/quest/${quest.id}/q-done-empty`)
    assert.equal(qDoneEmpty.status, 200)
    assert.equal(qDoneEmpty.body.live, false)
    assert.deepEqual(qDoneEmpty.body.messages, [])
    assert.match(String(qDoneEmpty.body.gone), /paused/)
    const qRec = get("quest", quest.id)?.agents?.find(a => a.thread === "q-done-empty") as { transcript?: string; capturedAt?: number } | undefined
    assert.equal(qRec?.transcript, undefined)
    assert.equal(qRec?.capturedAt, undefined)

    // Ended quest agent pointing to remote-only transcript id: available directly from storage when configured.
    const qDoneRemote = await getPage(`/agents/quest/${quest.id}/q-done-remote-id`)
    assert.equal(qDoneRemote.status, 200)
    assert.equal(qDoneRemote.body.live, false)
    if (mode === "paused-ts") {
      assert.equal((qDoneRemote.body.messages as Array<{ text: string }>)[1]?.text, "Saved in TerraScale")
    } else {
      assert.deepEqual(qDoneRemote.body.messages, [])
      assert.match(String(qDoneRemote.body.gone), /paused/)
    }

    // Path traversal id is refused.
    const qTraversal = await getPage(`/agents/quest/${quest.id}/q-done-traversal`)
    assert.equal(qTraversal.status, 200)
    assert.equal(qTraversal.body.live, false)
    assert.deepEqual(qTraversal.body.messages, [])

    // God turn checks mirror quest checks.
    const gRunSaved = await getPage(`/agents/god/${project.id}/1001`)
    assert.equal(gRunSaved.status, 200)
    assert.equal(gRunSaved.body.live, false)
    assert.match(String(gRunSaved.body.gone), /paused/)
    assert.equal((gRunSaved.body.messages as Array<{ text: string }>)[1]?.text, "Saved running god reply")

    const gRunEmpty = await getPage(`/agents/god/${project.id}/1002`)
    assert.equal(gRunEmpty.status, 200)
    assert.equal(gRunEmpty.body.live, false)
    assert.deepEqual(gRunEmpty.body.messages, [])
    assert.match(String(gRunEmpty.body.gone), /paused/)

    const gDoneSaved = await getPage(`/agents/god/${project.id}/1003`)
    assert.equal(gDoneSaved.status, 200)
    assert.equal(gDoneSaved.body.live, false)
    assert.equal(gDoneSaved.body.gone, undefined)
    assert.equal((gDoneSaved.body.messages as Array<{ text: string }>)[1]?.text, "Saved ended god reply")

    const gDoneEmpty = await getPage(`/agents/god/${project.id}/1005`)
    assert.equal(gDoneEmpty.status, 200)
    assert.equal(gDoneEmpty.body.live, false)
    assert.deepEqual(gDoneEmpty.body.messages, [])
    assert.match(String(gDoneEmpty.body.gone), /paused/)
    const gRec = get("project", project.id)?.godTurns?.find(t => t.started === 1005) as { transcript?: string; capturedAt?: number } | undefined
    assert.equal(gRec?.transcript, undefined)
    assert.equal(gRec?.capturedAt, undefined)

    const gDoneRemote = await getPage(`/agents/god/${project.id}/1007`)
    assert.equal(gDoneRemote.status, 200)
    assert.equal(gDoneRemote.body.live, false)
    if (mode === "paused-ts") {
      assert.equal((gDoneRemote.body.messages as Array<{ text: string }>)[1]?.text, "Saved in TerraScale")
    } else {
      assert.deepEqual(gDoneRemote.body.messages, [])
      assert.match(String(gDoneRemote.body.gone), /paused/)
    }

    assert.deepEqual(readdirSync(txDir).sort(), txFilesBefore)
  } else {
    assert.equal(automationPaused, false)

    // Unpaused running quest agent fetches live from t3.
    const qRun = await getPage(`/agents/quest/${quest.id}/q-run-saved`)
    assert.equal(qRun.status, 200)
    assert.equal(qRun.body.live, true)
    assert.equal((qRun.body.messages as Array<{ text: string }>)[1]?.text, "Live reply")

    // Unpaused ended quest agent missing saved copy fetches and caches to disk + store.
    const qDone = await getPage(`/agents/quest/${quest.id}/q-done-empty`)
    assert.equal(qDone.status, 200)
    assert.equal(qDone.body.live, false)
    assert.equal((qDone.body.messages as Array<{ text: string }>)[1]?.text, "Live reply")
    assert.ok(get("quest", quest.id)?.agents?.find(a => a.thread === "q-done-empty")?.transcript)

    // Unpaused running god turn fetches live from t3.
    const gRun = await getPage(`/agents/god/${project.id}/1001`)
    assert.equal(gRun.status, 200)
    assert.equal(gRun.body.live, true)
    assert.equal((gRun.body.messages as Array<{ text: string }>)[1]?.text, "Live reply")

    // Unpaused ended god turn missing saved copy fetches and caches to disk + store.
    const gDone = await getPage(`/agents/god/${project.id}/1005`)
    assert.equal(gDone.status, 200)
    assert.equal(gDone.body.live, false)
    assert.equal((gDone.body.messages as Array<{ text: string }>)[1]?.text, "Live reply")
    assert.ok(get("project", project.id)?.godTurns?.find(t => t.started === 1005)?.transcript)
  }
}
