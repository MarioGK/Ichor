/** Exercise the adapter against local commands only, including the sound upload and its fallback. */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Run } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-failures-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
process.env.TS_KEY = ""
const t3 = await import("../../src/t3.ts")
const { save, remove } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { limitHit, spent, limited } = await import("../../src/models.ts")

const server = save("server", { id: "north", ssh: null, on: true })
const run: Run = { server: server.id, thread: "abc", link: "local", model: "a/m", started: Date.now() }
const sound = { attachments: [{ path: join(home, "clip"), name: "clip", mimeType: "audio/wav", sizeBytes: 1 }], fallbackMessage: "words" }
const calls = () => readFileSync(join(home, "calls"), "utf8").trim().split("\n").filter(Boolean)
const shown = (fields = {}, error?: unknown) => JSON.stringify({
  thread: { status: "idle", link: run.link, runCount: 1, updatedAt: new Date().toISOString(), ...fields }, error,
})
const pending = { pendingRequestCount: 1, pendingQuestionRequestIds: ["q"], pendingRequests: [{ question: "Which?" }] }
const gone = "The thread is no longer available."
const noise = "T3 Code. Open the thread at https://example.invalid/ " + "x".repeat(400)
const rejected = "The server north did not take the message."
let env: Record<string, string>
function replies(show = shown(), send = "", after = show, soundError = "Upload failed") {
  writeFileSync(join(home, "calls"), "")
  env = { SHOW: show, SEND: send, AFTER: after, SOUND: JSON.stringify({ error: { message: soundError } }) }
}

writeFileSync(join(home, "clip"), "x")
writeFileSync(join(home, "t3"), `#!/bin/bash
case "$1 $2" in
  "thread show")
    if grep -q '^show' calls; then SHOW="$AFTER"; fi
    echo show >> calls
    if [[ $SHOW == '!'* ]]; then echo "${SHOW:1}" >&2; exit 1; fi
    echo "$SHOW" ;;
  "thread send")
    echo "send $(cat)" >> calls
    if [ -n "$SEND" ]; then echo "$SEND" >&2; exit 1; fi
    echo '{"ok":true}' ;;
  "auth session") echo '{"sessionId":"fake","token":"fake"}' ;;
  "mcp url") echo '{"url":"https://example.invalid/mcp"}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 })
writeFileSync(join(home, "curl"), `#!/bin/bash
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) shift; out=$1 ;;
    -D) shift; : > "$1" ;;
    --data-binary) shift; file=${1#@} ;;
  esac
  shift
done
if grep -q t3_attachment_prepare_upload "$file"; then
  echo '{"result":{"attachmentId":"a","uploadUrl":"https://example.invalid/upload"}}' > "$out"
elif grep -q t3_thread_send_attachments "$file"; then
  echo sound >> calls
  echo "$SOUND" > "$out"
else
  echo '{}' > "$out"
fi
printf 200
`, { mode: 0o700 })

byAgent.run = async (_, script, vars, input) => {
  const p = Bun.spawn(["bash", "-c", script], {
    cwd: home, env: { HOME: home, PATH: home + ":/usr/bin:/bin", ...env, ...vars },
    stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe",
  })
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()])
  return { ok: code === 0, out, err }
}

async function failure(p: Promise<unknown>, message?: string) {
  const e: unknown = await p.catch(e => e)
  assert(e instanceof t3.AgentFailure, String(e))
  if (message) assert.equal(e.message, message)
  assert.doesNotMatch(e.message, /T3|thread|https?:|command|provider/i)
  return e
}

try {
  for (const reason of [gone, 'Thread "abc" was not found.']) {
    replies("!" + reason)
    const l = await t3.look(run)
    assert.equal(l.why, "The agent is gone.")
    assert.equal(l.state, "failed")
    assert.equal(l.gone, "agent")
    assert.equal((await failure(t3.send(run, "hi"), l.why)).gone, "agent")
    replies(shown({ status: "failed" }, { message: noise + " " + reason }))
    const failed = await t3.look(run)
    assert.equal(failed.gone, "agent")
    assert.equal(failed.why, l.why)
    replies(shown(), noise + " " + reason)
    assert.equal((await failure(t3.send(run, "hi"), l.why)).gone, "agent")
    assert.deepEqual(calls(), ["show", "send hi"])
  }

  for (const reason of ["thread show: command not found", "Thread abc: file was not found", "Thread other was not found.",
    "The server is no longer available.", "The thread database was not found.", "SSH failed"]) {
    replies("!" + reason)
    const l = await t3.look(run)
    assert.equal(l.state, "unknown")
    assert.equal(l.gone, undefined)
    assert.equal(l.why, "The server north did not answer.")
    assert.equal((await failure(t3.send(run, "hi"), rejected)).gone, undefined)
    replies(shown(), reason)
    assert.equal((await failure(t3.send(run, "hi"), rejected)).gone, undefined)
    replies(shown({ status: "failed" }, reason))
    const failed = await t3.look(run)
    assert.equal(failed.state, "failed")
    assert.equal(failed.gone, undefined)
    assert.equal(failed.why, "The agent could not finish its work.")
  }
  for (const bad of ["{" + gone, '{"thread":{}}', "bad reply"]) {
    replies(bad)
    assert.equal((await t3.look(run)).state, "unknown")
    assert.equal((await failure(t3.send(run, "hi"), rejected)).gone, undefined)
  }

  replies(shown(pending))
  assert.equal((await t3.look(run)).state, "asks")
  for (const extra of [undefined, sound]) {
    await assert.rejects(t3.send(run, "hi", undefined, extra), e => {
      assert(e instanceof t3.Asking)
      assert.equal(e.pendingRequestCount, 1)
      assert.deepEqual(e.pendingQuestionRequestIds, ["q"])
      assert.deepEqual(e.pendingRequests, pending.pendingRequests)
      return true
    })
  }
  assert.deepEqual(calls(), ["show", "show", "show"])
  replies(shown({ ...pending, pendingApprovalCount: 1 }))
  await assert.rejects(t3.send(run, "hi"), e => e instanceof t3.Asking && e.approval === true)
  replies(shown(pending), noise + " Thread abc is waiting on a permission approval.")
  assert.equal((await failure(t3.send(run, "yes", { answers: true }))).refusal, "approval")
  replies(shown(pending), noise + " Thread abc is waiting on 5 questions.")
  const multi = await failure(t3.send(run, "yes", { answers: true }))
  assert.equal(multi.refusal, "questions")
  assert.equal(multi.questionCount, 5)

  // A turn started, or a question was answered, while the acknowledgement was lost.
  for (const after of [shown({ runCount: 2 }), shown(), shown({ ...pending, pendingQuestionRequestIds: ["new"] })]) {
    replies(shown(pending), "connection reset", after)
    await t3.send(run, "yes", { answers: true })
    assert.deepEqual(calls(), ["show", "send yes", "show"])
  }
  replies(shown(), "", shown({ runCount: 2 }))
  await t3.send(run, "hi", undefined, sound)
  assert.deepEqual(calls(), ["show", "sound", "show"])
  replies(shown(), "", shown(), noise + " " + gone)
  assert.equal((await failure(t3.send(run, "hi", undefined, sound), "The agent is gone.")).gone, "agent")
  assert.deepEqual(calls(), ["show", "sound"])
  replies(shown(), "", "!" + gone)
  assert.equal((await failure(t3.send(run, "hi", undefined, sound))).gone, "agent")
  replies(shown(), "", "!bad reply")
  assert.equal((await failure(t3.send(run, "hi", undefined, sound), rejected)).gone, undefined)
  assert.deepEqual(calls(), ["show", "sound", "show"])
  for (const error of [gone, noise]) {
    replies(shown(), error)
    const e = await failure(t3.send(run, "hi", undefined, sound), error === gone ? "The agent is gone." : rejected)
    assert.equal(e.gone, error === gone ? "agent" : undefined)
    assert.deepEqual(calls(), ["show", "sound", "show", "show", "send words"])
  }

  const until = Date.now() + 40 * 60_000
  replies(shown({ status: "failed" }, { message: noise + " quota reached. Resets at " + new Date(until).toISOString() }))
  const limitedTurn = await t3.look(run)
  assert(limitHit(limitedTurn))
  assert.doesNotMatch(limitedTurn.why!, /T3|thread|https?:/i)
  spent(run.model, limitedTurn.why)
  assert.equal(limited.get(run.model), until + 15_000)

  replies()
  remove("server", server.id)
  const removed = await t3.look(run)
  assert.equal(removed.state, "failed")
  assert.equal(removed.gone, "server")
  assert.equal(removed.why, "The server north is gone.")
  for (const extra of [undefined, sound])
    assert.equal((await failure(t3.send(run, "hi", undefined, extra), removed.why)).gone, "server")
  assert.deepEqual(calls(), [])
  console.log("Agent and server failures, refusals, delivery guards, sound fallback and model resets passed.")
} finally {
  delete byAgent.run
  rmSync(home, { recursive: true, force: true })
}
