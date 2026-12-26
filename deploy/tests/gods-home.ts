/**
 * The server that is kept for the Gods, with a made-up T3 Code: all Gods work there and nothing else does, also when every other server
 * is full. A God moves there with its chat and memory, no message is lost on the way, and its token opens repositories only.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
if (!process.env.ICHOR_GODS) {
  const dir = mkdtempSync(join(tmpdir(), "ichor-gods-"))
  const p = Bun.spawn([process.execPath, import.meta.path], { stdout: "inherit", stderr: "inherit", env: { PATH: `${dir}/bin:${process.env.PATH}`, HOME: dir, ICHOR_HOME: join(dir, "ichor-data"), T3CODE_HOME: join(dir, "none"), ICHOR_TEST: "1", ICHOR_EMPTY: "1", ICHOR_GODS: dir, GIT_CONFIG_NOSYSTEM: "1" } })
  const c = await p.exited
  rmSync(dir, { recursive: true, force: true })
  process.exit(c)
}
const tmp = process.env.ICHOR_GODS
let code = 0
try {
  // A made-up T3 Code: it keeps what a thread is told, and answers a start and a message at once.
  mkdirSync(join(tmp, "bin"))
  writeFileSync(join(tmp, "bin", "t3"), `#!/usr/bin/env bash
echo "$*" >> ${tmp}/asked
case "$1 $2" in
  "thread start") n=$(( $(cat ${tmp}/n 2>/dev/null || echo 0) + 1 )); echo $n > ${tmp}/n; cat > ${tmp}/told-$n; [ -e ${tmp}/slow ] && sleep 1; [ -e ${tmp}/broken ] && { echo "it is broken" >&2; exit 1; }; echo "{\\"threadId\\":\\"t$n\\"}" ;;
  "thread send") cat > ${tmp}/sent-$3; echo '{}' ;;
  "thread list") if [ -f ${tmp}/imports ]; then cat ${tmp}/imports; else echo '[]'; fi ;;
  "thread show") if [ "$3" = thread:import:new ]; then echo '{"thread":{"status":"completed","branch":"ichor/god-moved","link":"new"},"messages":[]}'; exit 0; fi; echo '{"thread":{"status":"completed","link":"http://t3/x","branch":"b","updatedAt":"2026-01-01T00:00:00Z","runCount":1},"messages":[{"role":"assistant","text":"{\\"reply\\":\\"Yes.\\"}"}]}' ;;
  *) echo '{}' ;;
esac
`, { mode: 0o755 })
  writeFileSync(join(tmp, ".bash_profile"), `export PATH="${tmp}/bin:$PATH"\n`)
  const sh = (c: string) => { const r = Bun.spawnSync(["bash", "-c", c], { env: process.env }); need(r.exitCode === 0, `${c}: ${r.stderr}`) }
  sh(`git init -q -b main ${tmp}/repo && git -C ${tmp}/repo -c user.name=a -c user.email=a@b commit -q --allow-empty -m x`)

  const store = await import("../../src/store.ts")
  const servers = await import("../../src/servers.ts")
  const spread = await import("../../src/spread.ts")
  const home = await import("../../src/gods-home.ts")
  const god = await import("../../src/god.ts")
  const relay = await import("../../src/relay.ts")
  const { sha } = await import("../../src/auth.ts")
  await store.openStore()

  const models = { god: "claudeAgent/x", leader: "claudeAgent/x", party: "claudeAgent/x", judge: "claudeAgent/x", helper: "claudeAgent/x" }
  store.save("settings", { id: "main", rent: { on: false } } as never)
  const kept = store.save("project", { id: "p", name: "Pallas", url: `${tmp}/repo`, branch: "main", rule: "only", servers: ["gamma"], push: "ask", models, memory: [{ id: "m1", text: "The owner likes green doors.", from: "the owner", at: 1 }] } as never) as import("../../src/types.ts").Project
  const p = () => store.get("project", "p")! as typeof kept
  const load = (freeGb: number, online = true) => ({ at: Date.now(), online, cores: 6, load1: 0.5, freeGb, totalGb: 4, diskGb: 100 })
  const big = (freeGb: number) => ({ at: Date.now(), online: true, cores: 46, load1: 4, freeGb, totalGb: 39, diskGb: 100 })
  const gamma = (freeGb = 30) => store.save("server", { id: "gamma", ssh: null, on: true, load: big(freeGb) })
  const beta = (freeGb = 3.5, online = true, on = true) => store.save("server", { id: "beta-gods", ssh: null, on, only: "gods", load: load(freeGb, online) })
  const any = () => true
  const id = (s: ReturnType<typeof home.placeGod>) => "full" in s ? s.full : s.id

  // --- Nothing but Gods ---
  gamma(1); beta()
  for (const rule of [{ rule: "any", servers: [] }, { rule: "only", servers: ["beta-gods"] }, { rule: "but", servers: ["gamma"] }] as const) {
    const q = { ...p(), rule: rule.rule, servers: [...rule.servers] }
    const got = servers.place(q, "q1", "claudeAgent/x")
    need("full" in got, `Other work goes to the home of the Gods while all others are full (${rule.rule}).`)
    need(!servers.takes(q, store.get("server", "beta-gods")!) && servers.agentsFit(q) === 0, `The home of the Gods counts as room for builders (${rule.rule}).`)
  }
  need(!(await import("../../src/suggest.ts")).ownServers().some(s => s.id === "beta-gods"), "The home of the Gods is offered for other work.")
  store.save("quest", { id: "q1", n: 1, project: "p", title: "", goal: "", state: "working", round: 1, at: 0 } as never)
  need(!spread.leaves({ ...p(), rule: "any", servers: [] }, { run: { server: "gamma", thread: "x", link: "", model: "claudeAgent/x", started: 1 } }, "q1"), "A part moves to the home of the Gods.")

  // --- Where a God goes ---
  gamma()
  const waits = (why: string, can: (s: import("../../src/types.ts").Server) => boolean = any) => need("full" in home.placeGod(p(), models.god, can), `God escaped beta while ${why}`)
  waits("preparing the repository")
  for (const id of ["beta", "beta-gods"]) {
    need(!servers.allowed({ ...p(), rule: "any" }, { id, ssh: null, on: true }), `Work can run on ${id} without its flag`)
  }
  const other = store.save("server", { id: "delta", ssh: null, on: true, only: "gods", load: big(30) })
  need(!home.takesGod(p(), other), "An extra flag can redirect God threads away from beta.")
  const t3 = await import("../../src/t3.ts")
  const reserved = store.get("server", "beta-gods")!
  const rejected = async (start: Promise<unknown>) => {
    const reason = await start.then(() => "", e => String(e))
    need(/cannot run|cannot continue|need a worker/.test(reason), `Missing T3 routing guard: ${reason}`)
  }
  const start = { title: "[GOD] Pallas", message: "test", model: models.god, base: "main", branch: "ichor/god-test" }
  await rejected(t3.start(gamma(), p(), start))
  await rejected(t3.start(gamma(), p(), { ...start, title: "[Q1][ANGEL R1] Review" }))
  await rejected(t3.start(reserved, p(), { ...start, title: "[Q1][T1][BUILDER] Merge" }))
  await rejected(t3.start(reserved, p(), { ...start, title: "[CARE] Pallas" }))
  await rejected(t3.startScratch(reserved, { ...start, attachments: [] }))
  const run = { server: "gamma", thread: "old", model: models.god, link: "", started: 0 }
  await rejected(t3.send({ ...run, branch: "ichor/q1-judge-1" }, "Angel follow-up"))
  await t3.send({ ...run, server: reserved.id, branch: "ichor/q1-judge-1" }, "Angel follow-up")
  need(existsSync(`${tmp}/sent-old`), "The Angel could not continue on beta.")
  await rejected(t3.send(run, "God follow-up", { god: true }))
  await rejected(t3.send({ ...run, server: reserved.id }, "Quest follow-up"))
  need(!servers.allowed({ ...p(), rule: "any" }, { id: "alias", on: true, ssh: "user@beta" }), "An alias sent work to beta.")
  need(!home.takesGod(p(), { ...reserved, ssh: "gamma" }), "A renamed worker took God threads.")
  console.log("T3 blocked misplaced starts, probes and follow-ups in both directions.")
  await home.prepare(store.get("server", "beta-gods")!)
  need(!store.get("server", "beta-gods")!.proxied, "A home with logins of its own is taken for one without.")
  need(existsSync(`${tmp}/ichor/projects/p/.git`), "The home does not get the code before it is needed.")
  need(id(home.placeGod(p(), models.god, any)) === "beta-gods", "A God does not go to its home, whatever the rule for other work says.")
  need(!home.staysAt(p(), store.get("server", "gamma")!, any), "A God stays on another server although its home is ready.")
  need(home.staysAt(p(), store.get("server", "beta-gods")!, any), "A God does not stay at home.")
  waits("the model is missing", s => s.id !== "beta-gods")
  beta(0.5)
  waits("out of memory")
  gamma(1)
  waits("all servers are full")
  gamma(); beta(3.5, true, false)
  waits("disabled")
  beta(3.5, false)
  waits("offline")
  need(!home.staysAt(p(), gamma(), any), "God reused a worker during an outage.")
  console.log("Gods wait for beta during preparation, missing model, memory pressure, disablement and outage.")

  // --- A God moves home, with everything ---
  beta()
  const say = (id: string, text: string, by?: string) => store.save("message", { id, project: "p", from: "you", text, at: Date.now(), note: "open", ...(by && { by }) } as never)
  store.save("message", { id: "old1", project: "p", from: "you", text: "Remember the violet lamp.", at: Date.now() - 9_000, note: "done" } as never)
  store.save("message", { id: "old2", project: "p", from: "god", text: "The violet lamp is noted.", at: Date.now() - 8_000 } as never)
  store.save("project", { ...p(), god: { server: "gamma", thread: "before", link: "l", model: models.god, branch: "b", started: 1, ended: 2, told: undefined } } as never)
  say("new1", "Which lamp was it?")
  writeFileSync(`${tmp}/slow`, "")
  const turn = god.godStep(p())
  await Bun.sleep(300)
  say("new2", "And which door?")
  await turn
  rmSync(`${tmp}/slow`)
  need(p().god?.server === "beta-gods", `The God did not move home: ${JSON.stringify(p().god)}`)
  const told = readFileSync(`${tmp}/told-${readFileSync(`${tmp}/n`, "utf8").trim()}`, "utf8")
  for (const part of ["Which lamp was it?", "Remember the violet lamp.", "The violet lamp is noted.", "The owner likes green doors."]) need(told.includes(part), `The God that moved does not know: ${part}`)
  for (const end = Date.now() + 5_000; !readFileSync(`${tmp}/asked`, "utf8").includes("thread settle before"); await Bun.sleep(50)) need(Date.now() < end, "The thread on the server before is not put away.")
  need(store.get("message", "new2")?.note === "open" && !(p() as { reading?: string[] }).reading?.includes("new2"), "A message that came while the God moved is lost.")

  // It finishes that answer, and the next message goes on in the same thread at home.
  store.save("message", { ...store.get("message", "new1")!, note: "done" } as never)
  store.save("project", { ...p(), reading: undefined, god: { ...p().god!, ended: Date.now() } } as never)
  const threads = readFileSync(`${tmp}/n`, "utf8")
  await god.godStep(p())
  need(readFileSync(`${tmp}/n`, "utf8") === threads && existsSync(`${tmp}/sent-${p().god!.thread}`) && readFileSync(`${tmp}/sent-${p().god!.thread}`, "utf8").includes("And which door?"), "The next message does not go on in the thread at home.")

  // A start that fails keeps the message open for the next try.
  store.save("message", { ...store.get("message", "new2")!, note: "done" } as never)
  store.save("project", { ...p(), reading: undefined, god: { server: "gamma", thread: "again", link: "l", model: models.god, branch: "b", started: 1, ended: 2 } } as never)
  say("new3", "Still there?")
  writeFileSync(`${tmp}/broken`, "")
  await god.godStep(p()).catch(() => {})
  rmSync(`${tmp}/broken`)
  need(store.get("message", "new3")?.note === "open", "A message is lost when the home does not start the thread.")

  // --- Every model, also where no login lies ---
  mkdirSync(`${tmp}/.ichor`, { recursive: true }); writeFileSync(`${tmp}/.ichor/wants-git`, "http://127.0.0.1:1")
  await home.prepare(store.get("server", "beta-gods")!)
  const { canRun } = await import("../../src/catalog.ts")
  need(store.get("server", "beta-gods")!.proxied, "A home does not say that it has no logins.")
  for (const m of ["claudeAgent/claude-opus-5-6:medium", "codex/gpt-6.3-astra:medium", "antigravity/gemini-4-neon:high", "opencode/cliproxy/opencode-go/deepseek-v4.1-flash"]) {
    need(canRun("beta-gods", m), `A God with ${m} has no place at home.`)
    need(id(home.placeGod(p(), m, s => canRun(s, m))) === "beta-gods", `A God with ${m} does not go home.`)
  }
  store.save("message", { ...store.get("message", "new3")!, note: "done" } as never)
  store.save("project", { ...p(), reading: undefined, god: undefined, models: { ...models, god: "antigravity/gemini-4-neon:high" } } as never)
  say("new4", "And with Neon?")
  await god.godStep(p())
  need(p().god?.server === "beta-gods" && readFileSync(`${tmp}/asked`, "utf8").includes("--provider opencode --model cliproxy/gemini-4-neon-high"), "A God with Neon does not begin at home under the name that is known there.")

  // A T3 move changes the ID. Only the matching branch can replace the old reference.
  const { adoptGodHandoff } = await import("../../src/god-handoff.ts")
  const moved = { ...p().god!, server: "gamma", thread: "old", ended: Date.now(), branch: "ichor/god-moved" }
  store.save("project", { ...p(), reading: undefined, god: moved, memberGod: { ...moved, thread: "member", branch: "ichor/god-member" } })
  writeFileSync(`${tmp}/imports`, JSON.stringify([{ threadId: "thread:import:new", title: "[GOD] Pallas", link: "new" }]))
  await adoptGodHandoff(beta(), p())
  need(p().god?.thread === "thread:import:new" && p().god?.server === "beta-gods" && p().memberGod?.thread === "member", "Handoff did not preserve separate conversations.")
  console.log("Native handoff matched the original branch and preserved the other conversation.")

  // --- Its token: repositories only, and only while it is a home ---
  const key = relay.homeKey(store.get("server", "beta-gods")!), token = relay.issue(key, "git", 60_000)
  const ask = (path: string, headers: Record<string, string>) => relay.relay(new Request(`http://i${path}`, { headers }), new URL(`http://i${path}`), "1.2.3.4", () => {})
  const basic = { authorization: `Basic ${btoa(`ichor:${token}`)}` }
  need((await ask("/relay/model/v1/models", { authorization: `Bearer ${token}` })).status === 401, "The token of the home opens the models.")
  const foreign = await ask("/relay/git/some/other/info/refs?service=git-upload-pack", basic)
  need(foreign.status === 403 && (await foreign.text()).includes("may not use"), "The token of the home opens a repository of no workspace.")
  need(relay.same(key, "git", sha(token), 60_000) && !relay.same(key, "git", sha("x"), 60_000), "The token of the home is not known again.")
  const { only: _, ...plain } = store.get("server", "beta-gods")!
  store.save("server", plain)
  need((await (await ask("/relay/git/some/other/info/refs?service=git-upload-pack", basic)).text()).includes("not good here"), "The token is good although the server is no home any more.")
  console.log("The Gods have their home for themselves.")
} catch (e) { console.error(e instanceof Error ? e.stack ?? e.message : e); code = 1 }
process.exit(code)
