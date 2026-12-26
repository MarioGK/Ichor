/** An agent that pauses in the middle of its work is not at its end: only a quiet time without the asked answer is. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { KeptRun } from "../../src/quests.ts"
// A second process whose environment holds only made-up places, so that nothing here can reach the real T3 Code.
if (!process.env.PAUSE_TMP) {
  const dir = mkdtempSync("/tmp/ichor-pause-")
  mkdirSync(join(dir, "home"))
  const p = Bun.spawn([process.execPath, import.meta.path], { env: { PATH: process.env.PATH!, HOME: join(dir, "home"), PAUSE_TMP: dir, ICHOR_HOME: join(dir, "ichor"), ICHOR_TEST: "1", T3CODE_HOME: join(dir, "t3") }, stdout: "inherit", stderr: "inherit" })
  const code = await p.exited
  rmSync(dir, { recursive: true, force: true })
  process.exit(code)
}
const T3 = process.env.T3CODE_HOME!, shown = join(process.env.PAUSE_TMP, "shown"), sent = join(process.env.PAUSE_TMP, "sent"), bin = join(T3, "runtime/versions/test/t3")
mkdirSync(join(T3, "userdata"), { recursive: true }); mkdirSync(join(T3, "runtime/versions/test"), { recursive: true })
writeFileSync(join(T3, "userdata/server-runtime.json"), JSON.stringify({ serverVersion: "test" }))
writeFileSync(bin, `#!/usr/bin/env bash\n[ "$2" = "send" ] && { cat >/dev/null; printf '%s\\n' "$3" >> "${sent}"; }\ncat "${shown}-$3"\n`); chmodSync(bin, 0o755)
const say = (id: string, status: string, runs: number, text: string) => writeFileSync(`${shown}-${id}`, JSON.stringify({ thread: { status, link: "l", updatedAt: "2020-01-01T00:00:00Z", runCount: runs, pendingRequestCount: 0 }, messages: [{ role: "assistant", text }] }))
const asked = (id: string) => existsSync(sent) ? readFileSync(sent, "utf8").trim().split("\n").filter(x => x === id).length : 0
const { save } = await import("../../src/store.ts")
const t3 = await import("../../src/t3.ts")
const { patient, patientAnswer, pauseTiming } = await import("../../src/quests.ts")
save("server", { id: "here", ssh: null, on: true })
let bad = 0
const ok = (what: string, yes: unknown, more: unknown = "") => { console.log(`${yes ? "ok  " : "FAIL"} ${what}${more === "" ? "" : `: ${more}`}`); if (!yes) bad++ }
const runs: Record<string, KeptRun> = {}
const run = (thread: string): KeptRun => runs[thread] ??= { server: "here", thread, link: "l", model: "m/m", branch: "b", started: Date.now() - 600_000 }
const answer = (text: string) => typeof t3.answer<{ done?: unknown }>(text)?.done === "boolean"
const look = async (id: string) => (await patientAnswer(run(id), { answer, keep: next => { runs[id] = next; return true } })).state, NEXT = 2_600
pauseTiming.ms = 4_000

say("goes", "completed", 1, "I look at the pictures now."); say("never", "completed", 1, "I am somewhere."); say("never2", "completed", 1, "No answer."); say("done", "completed", 1, 'All is done.\n```json\n{"done":true}\n```'); say("limit", "completed", 1, "You've hit your usage limit.")
const first = await Promise.all(["goes", "never", "done", "limit"].map(look))
ok("a turn that ends in the middle of the work is still at work", first[0] === "busy" && first[1] === "busy", first.join(", "))
ok("a turn with the asked answer is done at once", first[2] === "done")
ok("a model at its limit is seen at once", first[3] === "done")
ok("the God does not pause, because a person waits", (await patient(run("never2"))).state === "done")
await Bun.sleep(NEXT); say("goes", "running", 2, "I look at the pictures now.")
ok("the agent goes on by itself: at work", await look("goes") === "busy" && await look("never") === "busy")
await Bun.sleep(NEXT); say("goes", "completed", 2, "Another pause.")
ok("one that stays quiet without an answer is asked once", await look("never") === "busy" && asked("never") === 1, `asked=${asked("never")}`)
ok("its next pause counts from its own beginning", await look("goes") === "busy")
await Bun.sleep(NEXT)
ok("after asking it waits a second quiet time", await look("never") === "busy" && await look("goes") === "busy")
say("goes", "completed", 3, '```json\n{"done":true}\n```'); await Bun.sleep(NEXT)
ok("the answer after the pauses counts, without asking", await look("goes") === "done" && asked("goes") === 0, `asked=${asked("goes")}`)
ok("still within the second quiet time: not over yet", await look("never") === "busy" && asked("never") === 1, `asked=${asked("never")}`)
await Bun.sleep(NEXT)
ok("one that stays quiet without an answer is over in the end, asked once", await look("never") === "done" && asked("never") === 1, `asked=${asked("never")}`)
console.log(bad ? `FAIL: ${bad} wrong` : "Pauses work.")
process.exit(bad ? 1 : 0)
