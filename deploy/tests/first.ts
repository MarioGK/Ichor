/**
 * Unit tests for "This one first":
 * - pure logic in src/first.ts and line ordering in src/line.ts (14 waiting quests in 2 projects, 6 running)
 * - starting order before and after marking quest 14 (which waits on 2 others) as places open one by one
 * - single global mark across projects, switching mark (including to a quest behind the old one), duplicate marks
 * - delivery and stop clear first/firstFor (going keeps it), circles end, anyway ignores deps, stuck blocker yields room
 * - server place() claim in src/servers.ts (holds allowed servers, ignores disallowed & no-quest calls, clears on grant/end/timeout)
 * - plain sentences, length limits, canBeFirst(), act, and member/guest redaction in src/status.ts and src/member.ts
 */
import { HELP } from "../ichor.ts"
import {
  buildsOnNumbers,
  canMarkFirst,
  firstGroup,
  markFirstPlan,
  orderGroup,
  syncFirstPlan,
} from "../../src/first.ts"
import { decideLine, WAIT_PLACE, type LineQuest } from "../../src/line.ts"
import { act, reopenQuest, tick, type Kept } from "../../src/quests.ts"
import { member, seen } from "../../src/member.ts"
import { claimTiming, clearFirstClaim, firstClaimActive, place, SHORT_MEMORY } from "../../src/servers.ts"
import { canBeFirst, line as statusLine, say, type Status } from "../../src/status.ts"
import * as store from "../../src/store.ts"
import type { Project, Quest, Server, Task } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const NOW = 1_760_000_000_000
const FORBIDDEN = /\b(branch|branches|commit|commits|committed|merge|merges|merged|merging|push|pushes|pushed|pushing|main|origin|conflict|conflicts|worktree|worktrees|thread|threads|rebase|rebased|rebasing|judge|judging|undefined|nan)\b/i

function checkStatus(s: Status, label: string) {
  for (const [k, v] of [["now", s.now], ["next", s.next], ["you", s.you], ["line", statusLine(s)]] as const) {
    need(v.trim().length > 0, `${label}.${k} empty`)
    need(v.length <= 160, `${label}.${k} too long (${v.length}): ${v}`)
    const bad = FORBIDDEN.exec(v)
    need(!bad, `${label}.${k} has forbidden word "${bad?.[0]}": ${v}`)
  }
  need(s.now.length <= 115, `${label}.now over 115 chars (${s.now.length}): ${s.now}`)
}

function mkLine(n: number, over: Partial<LineQuest> = {}): LineQuest {
  return {
    id: `q-${n}`,
    n,
    project: "p1",
    state: "working",
    at: NOW - (100 - n) * 1_000,
    ready: NOW - (100 - n) * 1_000,
    files: [`src/f${n}.ts`],
    tasks: 2,
    hard: 2,
    begun: false,
    ...over,
  }
}

/** Simulates opening free places one by one: each step finishes the oldest running quest and admits the next candidate. */
function simulateStartOrder(initial: LineQuest[]): number[] {
  const qs = initial.map(q => ({ ...q, buildsOn: q.buildsOn ? [...q.buildsOn] : undefined, after: q.after ? [...q.after] : undefined, first: q.first ? { at: q.first.at, with: [...q.first.with] } : undefined }))
  const started: number[] = []
  for (let step = 0; step < 40; step++) {
    const waiting = qs.filter(q => q.state === "working" && !q.begun)
    if (!waiting.length) break
    const running = qs.filter(q => q.state === "working" && q.begun).sort((a, b) => a.at - b.at || a.n - b.n)
    // Open one place by delivering the oldest running quest (prefer finishing blockers of the marked quest once they are running? No: oldest running opens a slot realistically).
    const done = running[0]
    if (!done) break
    done.state = "delivered"
    done.ended = NOW + step * 1_000
    done.first = undefined
    done.firstFor = undefined

    // Refresh first.with / firstFor before deciding the line.
    const sync = syncFirstPlan(qs)
    for (const u of sync.updates) {
      const target = qs.find(x => x.id === u.id)!
      target.first = u.first
      target.firstFor = u.firstFor
    }

    const dec = decideLine(qs, { now: NOW + step * 1_000, agentsFit: () => 1 })
    const admitted = dec.filter(d => d.action === "admit")
    for (const a of admitted) {
      const q = qs.find(x => x.id === a.id)!
      q.begun = true
      q.liveAgent = true
      q.at = NOW + step * 1_000 + q.n
      started.push(q.n)
    }
  }
  return started
}

// 1. Full line of 14 waiting quests across two projects, 6 running, no more room; quest 20 waits for quests 17 and 18 (also waiting).
{
  const makeFullLine = (mark20: boolean): LineQuest[] => {
    const running6 = Array.from({ length: 6 }, (_, i) => mkLine(i + 1, {
      project: i < 3 ? "p1" : "p2",
      begun: true,
      liveAgent: true,
    }))
    // 14 waiting quests: n=7..20 split across p1 and p2; n=17, 18, 20 are in p1, and n=20 waits for 17 and 18.
    const waiting14 = Array.from({ length: 14 }, (_, i) => {
      const n = 7 + i
      const project = (n === 17 || n === 18 || n === 20 || n % 2 === 1) ? "p1" : "p2"
      return mkLine(n, {
        project,
        ...(n === 20 && { buildsOn: [17, 18] }),
        ...(mark20 && n === 20 && { first: { at: NOW, with: [17, 18] } }),
        ...(mark20 && (n === 17 || n === 18) && { firstFor: 20 }),
      })
    })
    return [...running6, ...waiting14]
  }

  // While 6 are running and agentsFit=0, nobody of the 14 is admitted yet; quest 20 is held as named behind 17 & 18.
  const markedLine = makeFullLine(true)
  const fullDec = decideLine(markedLine, { now: NOW, agentsFit: () => 0 })
  eq(fullDec.filter(d => d.action === "admit").length, 0, "0 admitted while 6 run and no more room")
  const d20 = fullDec.find(d => d.id === "q-20")
  need(d20?.action === "named" && d20.blockers.join(",") === "17,18", `quest 20 must still wait for 17 and 18: ${JSON.stringify(d20)}`)

  // Starting order BEFORE mark vs AFTER mark as places open one by one.
  const orderBefore = simulateStartOrder(makeFullLine(false))
  const orderAfter = simulateStartOrder(makeFullLine(true))
  eq(orderBefore.join(","), "7,8,9,10,11,12,13,14,15,16,17,18,19,20", "before mark: normal oldest-first order")
  // After mark: 17 and 18 take the VERY FIRST two free places; while 17 and 18 are still running, free places go to 7, 8, 9, 10;
  // the moment 17 and 18 have both finished (after step 7), quest 20 takes the very next free place ahead of 11..16 and 19!
  eq(orderAfter.slice(0, 2).join(","), "17,18", "after mark: blockers 17 and 18 take the first two free places")
  need(orderAfter.indexOf(20) > orderAfter.indexOf(17) && orderAfter.indexOf(20) > orderAfter.indexOf(18), "quest 20 starts only after both blockers")
  need(orderAfter.indexOf(20) < orderAfter.indexOf(13), `quest 20 must jump ahead of later waiting quests: ${orderAfter.join(",")}`)
  eq(orderAfter.length, 14, "all 14 waiting quests eventually start")
  console.log(`Order before mark: ${orderBefore.join(",")}`)
  console.log(`Order after  mark: ${orderAfter.join(",")}`)
}

// 2. Named dependencies inside the group never run together, free places unusable by group go to others, stuck blocker doesn't hold others forever.
{
  // 5 running (1 free place): marked q10 waits on running q1 -> q10 cannot use the place, so q6 gets it because it shares only infrastructure.
  const q1 = mkLine(1, { begun: true, liveAgent: true, files: ["src/shared.ts"] })
  const r2to5 = [2, 3, 4, 5].map(n => mkLine(n, { begun: true, liveAgent: true }))
  const q6 = mkLine(6, { files: ["src/shared.ts", "src/cart.ts"] })
  const history = [11, 12, 13, 14].map(n => mkLine(n, { state: "delivered", files: ["src/shared.ts", `src/feature-${n}.ts`] }))
  const q10 = mkLine(10, { buildsOn: [1], files: ["src/shared.ts"], first: { at: NOW, with: [] } })
  const dec1 = decideLine([q1, ...r2to5, q6, q10, ...history], { now: NOW, agentsFit: () => 1 })
  eq(dec1.find(d => d.id === "q-10")?.action, "named", "marked quest 10 still waits behind running blocker 1")
  eq(dec1.find(d => d.id === "q-6")?.action, "admit", "free place goes to q6 when sharing only a common file")

  // Once the marked quest's only remaining blocker is already pushing, hold the freed place for the marked quest.
  const q1Pushing = mkLine(1, { state: "pushing", begun: true, liveAgent: false })
  const decPushing = decideLine([q1Pushing, ...r2to5, mkLine(6), mkLine(10, { buildsOn: [1], first: { at: NOW, with: [] } })], { now: NOW, agentsFit: () => 1 })
  eq(decPushing.find(d => d.id === "q-10")?.action, "named", "marked quest 10 still waits while blocker 1 is pushing")
  eq(decPushing.find(d => d.id === "q-6")?.action, "room", "unrelated quest does not steal the place freed while blocker 1 is pushing")

  // Stuck blocker: marked q10 waits on stuck q9 -> q9 is not in movedUp, and q6 still gets the free place (nothing waits forever).
  const q9Stuck = mkLine(9, { state: "stuck", begun: true })
  const q10Stuck = mkLine(10, { buildsOn: [9], first: { at: NOW, with: [] } })
  const grpStuck = firstGroup([q9Stuck, q10Stuck, q6])
  eq(grpStuck.movedUpNums.join(","), "", "stuck blocker does not count as moved up")
  const decStuck = decideLine([...r2to5, q1, q9Stuck, q10Stuck, mkLine(6)], { now: NOW, agentsFit: () => 1 })
  const d10s = decStuck.find(d => d.id === "q-10")
  need(d10s?.action === "named" && d10s.stuck.join(",") === "9", `marked quest reports stuck blocker: ${JSON.stringify(d10s)}`)
  eq(decStuck.find(d => d.id === "q-6")?.action, "admit", "stuck blocker does not block other quests from taking free places")

  // Transitive chain: q14 -> q12 -> q10; even when q14 has 1 task (normally higher priority than multi-task q10/q12),
  // blockers q10 and q12 come strictly before q14 in orderGroup and decideLine.
  const q10Chain = mkLine(10, { tasks: 4 })
  const q12Chain = mkLine(12, { tasks: 4, buildsOn: [10] })
  const q14Chain = mkLine(14, { tasks: 1, buildsOn: [12], first: { at: NOW, with: [10, 12] } })
  const ordered = orderGroup([q14Chain, q12Chain, q10Chain], [q10Chain, q12Chain, q14Chain], (a, b) => a.tasks - b.tasks || a.n - b.n)
  eq(ordered.map(q => q.n).join(","), "10,12,14", "blockers strictly precede dependents even when dependent has 1 task")
  const decChain = decideLine([q1, ...r2to5, q10Chain, q12Chain, q14Chain], { now: NOW, agentsFit: () => 1 })
  eq(decChain.find(d => d.id === "q-10")?.action, "admit", "root blocker q10 admitted first")
  eq(decChain.find(d => d.id === "q-12")?.action, "named", "q12 waits for q10")
  eq(decChain.find(d => d.id === "q-14")?.action, "named", "q14 waits for q12")
}

// Priority cannot preempt running work or let another writer jump ahead.
{
  const files = ["checkout.ts"]
  const q1 = mkLine(1, { begun: true, liveAgent: true, files })
  const q6 = mkLine(6)
  const q7 = mkLine(7, { files })
  const q10 = mkLine(10, { files, first: { at: NOW, with: [] } })
  const opts = { now: NOW, agentsFit: () => 3 }
  const blocked = decideLine([q1, q10], opts)[0]
  need(blocked?.action === "files" && blocked.blockers.join() === "1", "marked quest waits for the checkout.ts builder")
  eq(decideLine([q1, q7], opts)[0]?.action, "files", "ordinary checkout writers also wait for the running builder")
  const released = decideLine([{ ...q1, state: "delivered" }, q7, q10], opts)
  eq(released.find(d => d.id === q10.id)?.action, "admit", "marked quest starts when the builder finishes")
  eq(released.find(d => d.id === q7.id)?.action, "files", "older waiter cannot start alongside the marked quest")

  const dep = mkLine(8, { files })
  const marked = mkLine(11, { buildsOn: [8], first: { at: NOW, with: [8] } })
  const waiting = decideLine([q1, q6, q7, dep, marked], opts)
  eq(waiting.find(d => d.id === dep.id)?.action, "files", "moved-up dependency waits for the builder")
  eq(waiting.find(d => d.id === q6.id)?.action, "admit", "unrelated work takes a free place")
  const next = decideLine([q7, dep, marked], opts)
  eq(next.find(d => d.id === dep.id)?.action, "admit", "dependency gets the file first")
  eq(next.find(d => d.id === q7.id)?.action, "files", "same-pass admission protects the dependency")
  const held = decideLine([q6, q7, { ...q10, buildsOn: [6] }], opts)
  eq(held.find(d => d.id === q7.id)?.action, "files", "waiting quest cannot jump ahead while the marked quest waits on another file")
}

// A resume cannot take the marked quest's files while all fourteen new quests wait for room.
{
  const files = ["checkout.ts", "tax.ts"]
  const resume = mkLine(1, { files, begun: true, resuming: true, open: 1 })
  const marked = mkLine(15, { files, first: { at: NOW, with: [] } })
  const line = [resume, ...Array.from({ length: 13 }, (_, i) => mkLine(i + 2)), marked]
  const full = decideLine(line, { now: NOW, agentsFit: () => 0 })
  need(!full.some(d => d.action === "admit"), "a resume needs a free place too")
  eq(full.find(d => d.id === marked.id)?.action, "room", "Q15 waits only for room")
  const held = full.find(d => d.id === resume.id)
  need(held?.action === "files" && held.blockers.join() === "15", "Q15 holds both files ahead of Q1")
  const next = decideLine(line, { now: NOW, agentsFit: () => 1 })
  eq(next.filter(d => d.action === "admit").map(d => d.id).join(), marked.id, "Q15 takes the first free place")
}

// A mark reserves special files, including while waiting and within a single admission pass.
{
  const files = ["checkout.ts"]
  const running = mkLine(1, { files, begun: true, liveAgent: true })
  const older = mkLine(2, { files, tasks: 1 })
  const first = mkLine(3, { files: ["./checkout.ts"], first: { at: NOW, with: [] } })
  const opts = { now: NOW, agentsFit: () => 9 }
  const paused = { ...running, state: "paused" as const }
  eq(decideLine([paused, older, first], opts)[0]?.action, "files", "paused builder still owns checkout")
  eq(decideLine([{ ...paused, liveAgent: false }, older, first], opts)[0]?.action, "admit", "paused builder releases checkout on exit")

  const writers = [older, first, mkLine(4, { files }), mkLine(5, { files })]
  const batch = decideLine(writers, opts)
  eq(batch[0]?.id, first.id, "marked writer leads the four checkout plans")
  eq(batch.map(d => d.action).join(), "admit,files,files,files", "four checkout plans cannot make checkout common")
  const after = decideLine(writers.map(q => q === first ? { ...q, state: "delivered" as const, ended: NOW } : q), opts)
  eq(after.map(d => d.action).join(), "admit,files,files", "finishing the marked writer still leaves one writer at a time")

  const held = decideLine([running, older, first, mkLine(4)], opts)
  const wait = held.find(d => d.id === first.id)
  need(wait?.action === "files" && wait.blockers.join() === "1", "marked checkout waits for the running writer")
  eq(held.find(d => d.id === older.id)?.action, "files", "older checkout cannot jump ahead")
  eq(held.find(d => d.id === "q-4")?.action, "admit", "unrelated work can start")
  const next = decideLine([older, first], opts)
  eq(next[0]?.id, first.id, "marked checkout comes first")
  eq(next[0]?.action, "admit", "marked checkout starts once the writer finishes")
  eq(next[1]?.action, "files", "same pass cannot admit two checkout writers")
  const chain = decideLine([older, { ...first, after: [4] }, mkLine(4)], opts)
  eq(chain.find(d => d.id === older.id)?.action, "files", "checkout stays reserved while its dependency runs")
  eq(decideLine([{ ...first, begun: true, liveAgent: true }, older], opts)[0]?.action, "files", "running mark keeps its files")
}

// 3. Circles terminate cleanly and `anyway: true` depends on nothing.
{
  const a = mkLine(1, { after: [2], first: { at: NOW, with: [] } })
  const b = mkLine(2, { after: [3] })
  const c = mkLine(3, { after: [1] })
  const grp = firstGroup([a, b, c])
  eq(grp.movedUpNums.join(","), "2,3", "3-node cycle terminates and finds 2 and 3")
  const ord = orderGroup([a, b, c], [a, b, c], (x, y) => x.n - y.n)
  eq(ord.length, 3, "orderGroup terminates on 3-node cycle")
  const decCycle = decideLine([a, b, c], { now: NOW, agentsFit: () => 0 })
  eq(decCycle.length, 3, "decideLine terminates on 3-node cycle")

  const fast = mkLine(2, { small: true, buildsOn: [1] })
  const priority = mkLine(3, { buildsOn: [2], first: { at: NOW, with: [] } })
  const line = [mkLine(1), fast, priority]
  eq(firstGroup(line).groupIds.size, 1, "fast lane quests never hold up the priority group")
  eq(decideLine(line, { now: NOW, agentsFit: () => 1 })[0]?.id, priority.id, "priority gets the free place")

  const campaign = { ...mkLine(4), first: { at: NOW, with: [] }, words: ["Depends on quest 1", "Depends on quest 2"], whole: 1, after: [3] }
  eq(firstGroup([mkLine(1), mkLine(2), mkLine(3), campaign]).movedUpNums.join(), "2,3", "only the part's own words and explicit dependencies move quests up")

  const anywayQ = mkLine(5, { buildsOn: [1, 2], after: [3], anyway: true, first: { at: NOW, with: [] } })
  const grpAnyway = firstGroup([mkLine(1), mkLine(2), mkLine(3), anywayQ])
  eq(grpAnyway.movedUpNums.join(","), "", "anyway:true quest depends on nothing")
  eq(grpAnyway.groupIds.size, 1, "anyway:true group contains only itself")
}

// 4. Store-backed act("first"): single mark across all projects, idempotency, switching mark (including to quest behind old one), duplicate cleanup, going vs delivered/stopped.
{
  const mkProj = (id: string, name: string, rule: Project["rule"] = "any", servers: string[] = []): Project => ({
    id, name, url: `https://example.invalid/${id}.git`, branch: "main", rule, servers, push: "alone",
    models: { god: "m/g:low", leader: "m/l:low", party: "m/p:low", judge: "m/j:low", helper: "m/h:low" },
  })
  const p1 = store.save("project", mkProj("proj-1", "One"))
  const p2 = store.save("project", mkProj("proj-2", "Two"))

  const saveQ = (n: number, project: string, over: Partial<Quest> = {}): Quest =>
    store.save("quest", {
      id: `sq-${n}`, n, project, title: `Quest ${n}`, goal: `Goal ${n}`,
      state: "working", round: 1, at: NOW + n * 1_000, ...over,
    })

  // Chain in p1: q101 -> q102 -> q103 (with stale behind on q102 pointing to q103 to prove behind is NEVER used!).
  const q101 = saveQ(101, p1.id)
  const q102 = saveQ(102, p1.id, { goal: `Build on quest 101`, behind: [103] })
  const q103 = saveQ(103, p1.id, { goal: `Build on quest 102`, behind: [102] })
  const q201 = saveQ(201, p2.id)
  const q202 = saveQ(202, p2.id, { goal: `Build on quest 201` })

  // Mark q103 -> synchronously sets q103.first.with = [101, 102] and firstFor = 103 on q101 & q102.
  act(q103, "first")
  const a103 = store.get("quest", q103.id)!
  eq(a103.first?.with.join(","), "101,102", "marking q103 pulls transitive deps 101 and 102")
  eq(store.get("quest", q101.id)!.firstFor, 103, "q101 moved up for 103")
  eq(store.get("quest", q102.id)!.firstFor, 103, "q102 moved up for 103")

  // Calling act("first") a second time on the same quest changes nothing (0 saves).
  let saves = 0
  const off = store.listen(ch => { if (ch.kind === "quest") saves++ })
  act(store.get("quest", q103.id)!, "first")
  off()
  eq(saves, 0, "second act('first') on same quest performs 0 saves")

  // Switch mark to q102 (which was itself waiting/moved-up for q103 and had stale behind:[103]):
  // moved-up numbers must follow q102 (only 101, NOT 103!).
  act(store.get("quest", q102.id)!, "first")
  eq(store.get("quest", q103.id)!.first, undefined, "old mark on q103 cleared")
  eq(store.get("quest", q103.id)!.firstFor, undefined, "q103 is not moved up for q102 despite stale behind")
  eq(store.get("quest", q102.id)!.first?.with.join(","), "101", "new mark on q102 moves up only 101")
  eq(store.get("quest", q102.id)!.firstFor, undefined, "q102 firstFor cleared when it became marked")
  eq(store.get("quest", q101.id)!.firstFor, 102, "q101 now moved up for 102")

  // Switch mark to q202 in the OTHER project (p2): only one mark exists across ALL projects!
  act(q202, "first")
  const markedAll = store.all("quest").filter(q => q.first !== undefined)
  eq(markedAll.length, 1, "exactly one marked quest exists across all projects")
  eq(markedAll[0]!.id, q202.id, "marked quest is now q202 in p2")
  eq(store.get("quest", q102.id)!.first, undefined, "p1 mark cleared")
  eq(store.get("quest", q101.id)!.firstFor, undefined, "p1 firstFor cleared")
  eq(store.get("quest", q201.id)!.firstFor, 202, "p2 dep q201 moved up for 202")
  eq(store.get("quest", q202.id)!.first?.with.join(","), "201", "q202.first.with = [201]")

  // Duplicate marks in store: newest wins and older is cleaned by syncFirstPlan / tick.
  store.save("quest", { ...store.get("quest", q103.id)!, first: { at: 10, with: [101, 102] } })
  const dupSync = syncFirstPlan(store.all("quest").map(q => ({ ...q, buildsOn: buildsOnNumbers(q), begun: false })))
  eq(dupSync.markedId, q202.id, "newest mark wins when two marks exist in store")
  need(dupSync.updates.some(u => u.id === q103.id && u.first === undefined), "older duplicate mark is cleaned")
  // Clean up the injected duplicate via sync updates.
  for (const u of dupSync.updates) store.save("quest", { ...store.get("quest", u.id)!, first: u.first, firstFor: u.firstFor })

  // Disallowed states: pushing, going, delivered, stopped ignore act("first").
  for (const st of ["pushing", "going", "delivered", "stopped"] as const) {
    const qDis = saveQ(300 + st.length, p1.id, { id: `sq-dis-${st}`, state: st })
    need(!canMarkFirst(qDis), `canMarkFirst false for ${st}`)
    act(qDis, "first")
    eq(store.get("quest", qDis.id)!.first, undefined, `act('first') ignored on ${st}`)
  }

  // `going` keeps `first` intact; `stop` clears `first` and all `firstFor`.
  store.save("quest", { ...store.get("quest", q202.id)!, state: "going" })
  need(!!store.get("quest", q202.id)!.first, "going keeps first mark until live/delivered")
  act(store.get("quest", q202.id)!, "stop")
  eq(store.get("quest", q202.id)!.first, undefined, "stop clears first mark")
  eq(store.get("quest", q201.id)!.firstFor, undefined, "stop clears firstFor on moved-up quests")

  // Reopening a previously started stuck quest (owner Try again or God repair) sets `resuming` so it reacquires its file reservation before dispatching.
  const runActive = { server: "srv-a", thread: "thr-active", link: "http://t3/a", model: "m/p:low", branch: "ichor/q402-1", started: NOW - 5_000 }
  const runEnded = { server: "srv-a", thread: "thr-old", link: "http://t3/old", model: "m/p:low", branch: "ichor/q401-1", started: NOW - 20_000, ended: NOW - 15_000 }
  const qOwnerRun = store.save("quest", {
    id: "sq-402", n: 402, project: p1.id, title: "Running checkout", goal: "Edit checkout.ts",
    state: "working", round: 1, at: NOW - 5_000, began: NOW - 5_000, files: ["checkout.ts"], first: { at: NOW, with: [] },
  } as Kept) as Kept
  store.save("task", {
    id: "sq-402-1", quest: qOwnerRun.id, n: 1, title: "Edit checkout", brief: "Edit", after: [], state: "running", tries: 1, run: runActive,
  })
  const qStuckRetry = store.save("quest", {
    id: "sq-401", n: 401, project: p1.id, title: "Stuck checkout", goal: "Edit checkout.ts",
    state: "stuck", round: 1, at: NOW - 20_000, began: NOW - 20_000, files: ["checkout.ts"],
    events: [{ at: NOW - 20_000, what: "begun", n: 1 }],
  } as Kept) as Kept
  store.save("task", {
    id: "sq-401-1", quest: qStuckRetry.id, n: 1, title: "Edit checkout", brief: "Edit", after: [], state: "stuck", tries: 2, run: runEnded,
  })
  const lineFromStore = (qs: Kept[]): LineQuest[] => qs.map(q => {
    const ts = store.all("task").filter(t => t.quest === q.id)
    const begun = !!q.replanned || q.round > 1 || q.began !== undefined
      || ts.some(t => t.state !== "waiting" || t.tries > 0 || !!t.run)
      || (q.events ?? []).some(e => e.what === "begun" || e.what === "done")
    const liveAgent = begun && (
      !!(q.leader && !q.leader.ended) || !!(q.judge && !q.judge.ended)
      || ts.some(t => t.state === "running" && ((!!t.run && !t.run.ended) || (!!t.check && !t.check.ended)))
    )
    return {
      id: q.id, n: q.n, project: q.project, state: q.state, at: q.at, ended: q.ended, ready: q.ready, pushed: q.pushed,
      files: q.files, tasks: ts.length, begun, liveAgent, resuming: q.resuming, replanned: !!q.replanned,
      anyway: q.anyway, behind: q.behind, first: q.first, firstFor: q.firstFor,
    }
  })

  act(qStuckRetry, "again")
  const retried = store.get("quest", qStuckRetry.id) as Kept
  eq(retried.state, "working", "Try again returns stuck quest to working")
  eq(retried.resuming, true, "Try again on previously started quest sets resuming")
  const retryDec = decideLine(lineFromStore([qOwnerRun, retried]), { now: NOW, agentsFit: () => 4 })
  need(retryDec[0]?.id === retried.id && retryDec[0].action === "files" && retryDec[0].blockers.join() === "402",
    `Try again must wait behind running checkout writer: ${JSON.stringify(retryDec)}`)
  const retryReleased = decideLine(lineFromStore([{ ...qOwnerRun, state: "delivered", ended: NOW }, retried]), { now: NOW, agentsFit: () => 4 })
  need(retryReleased[0]?.id === retried.id && retryReleased[0].action === "admit",
    `Try again admits once running writer finishes: ${JSON.stringify(retryReleased)}`)

  // God repair reopening a stuck rounds quest must also set resuming and wait for active writer.
  const qGodRepair = store.save("quest", {
    id: "sq-403", n: 403, project: p1.id, title: "Stuck rounds checkout", goal: "Edit checkout.ts",
    state: "stuck", round: 3, at: NOW - 30_000, began: NOW - 30_000, files: ["checkout.ts"],
    left: { findings: [1], files: ["checkout.ts"] },
    findings: [{ n: 1, text: "Fix checkout edge case", weight: "must", open: true, rounds: [3] }],
  } as Kept) as Kept
  store.save("task", {
    id: "sq-403-1", quest: qGodRepair.id, n: 1, title: "Initial build", brief: "Edit", after: [], state: "done", tries: 1, run: runEnded,
  })
  reopenQuest(p1, qGodRepair, { keepReplanned: true, parkStuck: true, repairText: "Fix checkout edge case", cause: "rounds" })
  const godReopened = store.get("quest", qGodRepair.id) as Kept
  eq(godReopened.state, "working", "God repair returns stuck quest to working")
  eq(godReopened.resuming, true, "God repair sets resuming before dispatch")
  const godDec = decideLine(lineFromStore([qOwnerRun, godReopened]), { now: NOW, agentsFit: () => 4 })
  need(godDec[0]?.id === godReopened.id && godDec[0].action === "files" && godDec[0].blockers.join() === "402",
    `God repair must wait behind running checkout writer: ${JSON.stringify(godDec)}`)

  // Stopping and retrying a quest that never started leaves resuming unset and still goes through normal file admission.
  const qUnbegun = store.save("quest", {
    id: "sq-404", n: 404, project: p1.id, title: "Unbegun checkout", goal: "Edit checkout.ts",
    state: "stopped", round: 1, at: NOW - 10_000, files: ["checkout.ts"],
  } as Kept) as Kept
  store.save("task", {
    id: "sq-404-1", quest: qUnbegun.id, n: 1, title: "Edit checkout", brief: "Edit", after: [], state: "waiting", tries: 0,
  })
  act(qUnbegun, "again")
  const unbegunRetried = store.get("quest", qUnbegun.id) as Kept
  eq(unbegunRetried.began, undefined, "unbegun Try again keeps began unset")
  eq(unbegunRetried.resuming, undefined, "unbegun Try again uses normal admission instead of resuming")
  const unbegunDec = decideLine(lineFromStore([qOwnerRun, unbegunRetried]), { now: NOW, agentsFit: () => 4 })
  need(unbegunDec[0]?.id === unbegunRetried.id && unbegunDec[0].action === "files" && unbegunDec[0].blockers.join() === "402",
    `unbegun Try again still waits behind running checkout writer: ${JSON.stringify(unbegunDec)}`)

  // Delivered multi-file history regression: four delivered [checkout.ts, tax.ts] quests must not let marked Q5 run beside identical running Q6.
  const pairFiles = ["checkout.ts", "tax.ts"]
  const hist4 = [411, 412, 413, 414].map(n => store.save("quest", {
    id: `sq-${n}`, n, project: p1.id, title: `Delivered ${n}`, goal: "Checkout + tax",
    state: "delivered", round: 1, at: NOW - 50_000 + n, ended: NOW - 40_000 + n, files: pairFiles,
  } as Kept) as Kept)
  const qRunPair = store.save("quest", {
    id: "sq-416", n: 416, project: p1.id, title: "Running pair", goal: "Checkout + tax",
    state: "working", round: 1, at: NOW - 2_000, began: NOW - 2_000, files: pairFiles,
  } as Kept) as Kept
  store.save("task", {
    id: "sq-416-1", quest: qRunPair.id, n: 1, title: "Pair work", brief: "Edit", after: [], state: "running", tries: 1, run: runActive,
  })
  const qMarkPair = store.save("quest", {
    id: "sq-415", n: 415, project: p1.id, title: "Marked pair", goal: "Checkout + tax",
    state: "working", round: 1, at: NOW - 1_000, files: pairFiles, first: { at: NOW, with: [] },
  } as Kept) as Kept
  store.save("task", {
    id: "sq-415-1", quest: qMarkPair.id, n: 1, title: "Pair work", brief: "Edit", after: [], state: "waiting", tries: 0,
  })
  const pairStoreDec = decideLine(lineFromStore([...hist4, qRunPair, qMarkPair]), { now: NOW, agentsFit: () => 4 })
  need(pairStoreDec[0]?.id === qMarkPair.id && pairStoreDec[0].action === "files" && pairStoreDec[0].blockers.join() === "416",
    `marked identical multi-file plan must wait behind running Q416 after delivered history: ${JSON.stringify(pairStoreDec)}`)

  // Clear store quests, tasks, leaders, and projects from section 4 before section 5.
  for (const t of store.all("task")) store.remove("task", t.id)
  for (const l of store.all("leader")) store.remove("leader", l.id)
  for (const q of store.all("quest")) store.remove("quest", q.id)
  for (const p of store.all("project")) store.remove("project", p.id)
}

// 5. Server claim in src/servers.ts place(): holds allowed servers for the group, ignores disallowed & no-quest calls, clears on grant, end, or timeout.
{
  const pGroup = store.save("project", {
    id: "sp-grp", name: "Group", url: "u", branch: "main", rule: "only", servers: ["srv-1"], push: "alone",
    models: { god: "m/g:low", leader: "m/l:low", party: "m/p:low", judge: "m/j:low", helper: "m/h:low" },
  })
  const pOther = store.save("project", {
    id: "sp-oth", name: "Other", url: "u", branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "m/g:low", leader: "m/l:low", party: "m/p:low", judge: "m/j:low", helper: "m/h:low" },
  })
  const makeServer = (id: string, busy: boolean): Server => ({
    id, ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: busy ? 10 : 0.2, freeGb: busy ? 4.2 : 16, totalGb: 32, diskGb: 50 },
  })
  store.show("server", makeServer("srv-1", true))
  store.show("server", makeServer("srv-2", true))

  const qDep = store.save("quest", {
    id: "sq-dep", n: 41, project: pGroup.id, title: "Dep", goal: "Dep",
    state: "working", round: 1, at: NOW,
  })
  const qMarked = store.save("quest", {
    id: "sq-mark", n: 42, project: pGroup.id, title: "Marked", goal: "Build on quest 41",
    state: "working", round: 1, at: NOW + 1_000, first: { at: NOW, with: [41] },
  })
  const qOther = store.save("quest", {
    id: "sq-other", n: 43, project: pOther.id, title: "Other", goal: "Other",
    state: "working", round: 1, at: NOW + 2_000,
  })

  clearFirstClaim()
  claimTiming.ms = 10_000

  // Group asks while srv-1 is full -> sets server claim.
  const fullRes = place(pGroup, qMarked.id)
  need("full" in fullRes && fullRes.full === SHORT_MEMORY, `expected full wait: ${JSON.stringify(fullRes)}`)
  need(firstClaimActive()?.markedId === qMarked.id, "server claim active for marked quest")

  // srv-1 frees up (srv-2 still full): other quest asking for srv-1 gets normal short-memory wait!
  store.show("server", makeServer("srv-1", false))
  const blockedOther = place(pOther, qOther.id)
  need("full" in blockedOther && blockedOther.full === SHORT_MEMORY,
    `other quest must wait while group holds claim on srv-1: ${JSON.stringify(blockedOther)}`)

  // Calls without a quest (God / routines) NEVER wait for the claim!
  const godPlace = place(pOther)
  need(!("full" in godPlace) && godPlace.id === "srv-1", `call without quest must not wait: ${JSON.stringify(godPlace)}`)
  need(!!firstClaimActive(), "no-quest call leaves group claim intact")

  // A server the group may NOT use (srv-2) IS given to other quest!
  store.show("server", makeServer("srv-2", false))
  const otherOnSrv2 = place(pOther, qOther.id)
  need(!("full" in otherOnSrv2) && otherOnSrv2.id === "srv-2", `other quest gets server outside group rule: ${JSON.stringify(otherOnSrv2)}`)

  // Group dependency asks for a place -> gets srv-1 AND clears the claim at once!
  const depPlace = place(pGroup, qDep.id)
  need(!("full" in depPlace) && depPlace.id === "srv-1", `group dependency gets claimed srv-1: ${JSON.stringify(depPlace)}`)
  eq(firstClaimActive(), undefined, "claim clears at once once group gets a place")

  // Now other quest CAN use srv-1 (when srv-2 is full again).
  store.show("server", makeServer("srv-2", true))
  const freeOther = place(pOther, qOther.id)
  need(!("full" in freeOther) && freeOther.id === "srv-1", `other quest uses srv-1 once claim cleared: ${JSON.stringify(freeOther)}`)

  // Claim ends by itself after claimTiming.ms (10s in production; 25ms here).
  store.show("server", makeServer("srv-1", true))
  claimTiming.ms = 25
  place(pGroup, qMarked.id)
  need(!!firstClaimActive(), "claim re-established")
  store.show("server", makeServer("srv-1", false))
  await Bun.sleep(40)
  eq(firstClaimActive(), undefined, "claim expires automatically after timeout")
  const afterTimeout = place(pOther, qOther.id)
  need(!("full" in afterTimeout) && afterTimeout.id === "srv-1", "other quest gets srv-1 after claim expires")

  // Claim ends at once when the mark ends.
  claimTiming.ms = 10_000
  store.show("server", makeServer("srv-1", true))
  place(pGroup, qMarked.id)
  need(!!firstClaimActive(), "claim active before stop")
  store.show("server", makeServer("srv-1", false))
  act(store.get("quest", qMarked.id)!, "stop")
  eq(firstClaimActive(), undefined, "claim clears immediately when mark ends")
  const afterStop = place(pOther, qOther.id)
  need(!("full" in afterStop) && afterStop.id === "srv-1", "other quest gets srv-1 after mark ended")
}

// 6. Sentences, length limits, canBeFirst(), act, guest redaction, and CLI help.
{
  const baseQ: Quest = {
    id: "qs-1", n: 35, project: "p1", title: "Priority quest", goal: "Goal",
    state: "working", round: 1, at: NOW,
    events: [{ at: NOW, what: "posted" }, { at: NOW + 1, what: "waits", cause: "quest" }],
  }
  const waitTask: Task = {
    id: "qs-1-1", quest: "qs-1", n: 1, title: "Part 1", brief: "Do it", after: [], state: "waiting", tries: 0,
  }
  const runTask: Task = { ...waitTask, state: "running", tries: 1 }

  // Marked and waiting for quests that all moved up.
  const sAllMoved = say({ ...baseQ, behind: [31, 32], first: { at: NOW, with: [31, 32] } }, [waitTask], { now: NOW })
  eq(sAllMoved.now, "First in line. Waits for quests 31 and 32, which moved up with it.", "all moved up sentence")
  eq(sAllMoved.you, "You have nothing to do.", "already first behind you")
  eq(sAllMoved.act, undefined, "already first has no act")
  checkStatus(sAllMoved, "first_all_moved")

  // Marked and waiting when only some moved up.
  const sSomeMoved = say({ ...baseQ, behind: [30, 31, 32], first: { at: NOW, with: [31, 32] } }, [waitTask], { now: NOW })
  eq(sSomeMoved.now, "First in line. Waits for quests 30, 31 and 32; 31 and 32 moved up with it.", "partial moved up sentence")
  eq(sSomeMoved.act, undefined, "already first partial has no act")
  checkStatus(sSomeMoved, "first_some_moved")

  // Marked and waiting when one blocker is stuck.
  const sFirstStuck = say(
    { ...baseQ, behind: [30, 31], behindStuck: [30], first: { at: NOW, with: [31] } },
    [waitTask],
    { now: NOW, title: n => n === 30 ? "Fix payment flow" : undefined },
  )
  need(sFirstStuck.now.includes("quest 30 is stuck") && sFirstStuck.now.includes("31 moved up with it"), `first stuck now: ${sFirstStuck.now}`)
  need(sFirstStuck.you.includes("Help quest 30") && !sFirstStuck.you.includes("Start anyway"), `first stuck you: ${sFirstStuck.you}`)
  checkStatus(sFirstStuck, "first_stuck")

  // Many numbers shorten sensibly under 115 chars while keeping stuck count.
  const many = Array.from({ length: 12 }, (_, i) => 100 + i)
  const sMany = say(
    { ...baseQ, behind: many, behindStuck: [100, 101], first: { at: NOW, with: many.slice(2) } },
    [waitTask],
    { now: NOW },
  )
  need(sMany.now.includes("12 quests") && sMany.now.includes("2 stuck") && sMany.now.includes("10 moved up"), `many shortened: ${sMany.now}`)
  checkStatus(sMany, "first_many")

  // Marked and waiting only for room (working & planning).
  const qFirstRoom: Quest = {
    ...baseQ, behind: undefined, why: WAIT_PLACE, first: { at: NOW, with: [] },
    events: [{ at: NOW, what: "waits", cause: "room", why: WAIT_PLACE }],
  }
  const sFirstRoom = say(qFirstRoom, [waitTask], { now: NOW })
  eq(sFirstRoom.now, "First in line. Gets the next free place.", "marked waiting for room now")
  eq(sFirstRoom.act, undefined, "marked waiting for room has no act")
  checkStatus(sFirstRoom, "first_room")

  const sFirstPlanRoom = say({ ...qFirstRoom, state: "planning" }, [], { now: NOW })
  eq(sFirstPlanRoom.now, "First in line. Gets the next free place.", "marked planning waiting for room now")
  eq(sFirstPlanRoom.act, undefined, "marked planning waiting for room has no act")
  checkStatus(sFirstPlanRoom, "first_plan_room")

  // Quest that moved up for quest N (room wait and behind wait).
  const qMovedRoom: Quest = {
    ...baseQ, n: 31, behind: undefined, why: WAIT_PLACE, firstFor: 35,
    events: [{ at: NOW, what: "waits", cause: "room", why: WAIT_PLACE }],
  }
  const sMovedRoom = say(qMovedRoom, [waitTask], { now: NOW })
  need(sMovedRoom.now.includes("moved up for quest 35") || sMovedRoom.now.includes("Moved up for quest 35"), `moved up room now: ${sMovedRoom.now}`)
  eq(sMovedRoom.act?.what, "first", "moved-up quest can still be chosen as first itself")
  checkStatus(sMovedRoom, "moved_room")

  const qMovedBehind: Quest = { ...baseQ, n: 31, behind: [30], firstFor: 35 }
  const sMovedBehind = say(qMovedBehind, [waitTask], { now: NOW })
  eq(sMovedBehind.now, "Comes after quest 30; moved up for quest 35.", "moved up behind now")
  eq(sMovedBehind.you, "You have nothing to do, or press This one first.", "moved up behind you")
  eq(sMovedBehind.act?.what, "first", "moved up behind act")
  checkStatus(sMovedBehind, "moved_behind")

  // Once the marked quest works, its normal sentences return.
  const qFirstWorking: Quest = { ...baseQ, behind: undefined, first: { at: NOW, with: [] }, events: [{ at: NOW, what: "begun", n: 1 }] }
  const sFirstWorking = say(qFirstWorking, [runTask], { now: NOW })
  eq(sFirstWorking.now, "1 task is being built.", "marked quest returns to normal sentence once working")
  eq(sFirstWorking.group, "run", "marked working quest group is run")
  eq(sFirstWorking.act, undefined, "marked working quest has no act")
  checkStatus(sFirstWorking, "first_working")

  // canBeFirst() helper checks.
  need(canBeFirst({ ...baseQ, behind: [30] }, [waitTask]), "canBeFirst true when working behind")
  need(canBeFirst({ ...baseQ, state: "planning", behind: [30] }, []), "canBeFirst true when planning behind")
  need(canBeFirst({ ...qFirstRoom, first: undefined }, [waitTask]), "canBeFirst true when waiting for a free place")
  need(canBeFirst({ ...qFirstRoom, state: "planning", first: undefined }, []), "canBeFirst true when planning waits for room")
  need(!canBeFirst(qFirstRoom, [waitTask]), "canBeFirst false when already first")
  need(!canBeFirst(qFirstWorking, [runTask]), "canBeFirst false when running")
  need(!canBeFirst({ ...baseQ, behind: [30] }, [waitTask], { guest: true }), "canBeFirst false for guest")
  need(!canBeFirst({ ...baseQ, behind: [30] }, [waitTask], { archived: true }), "canBeFirst false for archived")
  need(!canBeFirst({ ...baseQ, state: "delivered" }, []), "canBeFirst false when delivered")

  // Member & guest redaction: member() strips first & firstFor and excludes "first" from may; say(guest:true) hides them.
  store.save("project", {
    id: "p1", name: "One", url: "https://example.invalid/p1.git", branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "m/g:low", leader: "m/l:low", party: "m/p:low", judge: "m/j:low", helper: "m/h:low" },
    members: ["u-guest"],
  })
  const qMemberMarked: Quest = { ...qFirstRoom, firstFor: 99 }
  const mView = member(seen({ id: "u-guest" }), "quest", qMemberMarked) as Quest | undefined
  need(!!mView, "member sees quest in their shared God")
  eq(mView!.first, undefined, "member doc must not contain first")
  eq(mView!.firstFor, undefined, "member doc must not contain firstFor")
  need(!mView!.may?.includes("first"), "member may must not include first")
  const gStatus = say(qFirstRoom, [waitTask], { guest: true, now: NOW })
  need(!gStatus.now.includes("First in line") && gStatus.act === undefined, `guest status hides first: ${JSON.stringify(gStatus)}`)

  // CLI help includes `ichor first Q`.
  need(HELP.includes("ichor first Q"), "CLI HELP must list ichor first Q")
}

console.log("PASS deploy/tests/first.ts")
