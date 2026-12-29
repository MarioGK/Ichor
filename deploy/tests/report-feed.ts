/**
 * Proves full report bodies and duplicate scout summaries stay out of the live connection
 * across initial payloads, legacy whole and patch updates, changed-access resyncs, fresh and
 * marked reconnects, while stored originals and server-side citation checks remain intact.
 */
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import type { Docs, Kind, Message, Project, Quest, Task, User } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-report-feed-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const utf8Bytes = (s: string) => Buffer.byteLength(s, "utf8")
const pad2 = (n: number) => String(n).padStart(2, "0")
const FAKE_TOKEN = "ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"
const HIDDEN_PATH = "/home/alice/.ssh/id_rsa"
const VISIBLE_ANS_CITE = "Visible passage in harbor answer alpha-cite-00"
const VISIBLE_PART_CITE = "Visible passage in harbor part two beta-cite-00"
const VISIBLE_SCOUT_CITE = "Visible passage in scout summary gamma-cite-00"

const BODY_LEN = 20_000
const QUEST_COUNT = 30

function makeBody(marker: string, extra = ""): string {
  const head = `# Report ${marker}\n\n${extra ? `${extra}\n\n` : ""}`
  const tail = `\n\nEND-${marker}`
  const fill = `Detailed analysis for ${marker}: checked every caller and edge case carefully. `
  const midLen = BODY_LEN - head.length - tail.length
  need(midLen > 0, `Body header/tail too long for ${marker}`)
  const mid = fill.repeat(Math.ceil(midLen / fill.length)).slice(0, midLen)
  const out = head + mid + tail
  need(out.length === BODY_LEN, `Expected ${BODY_LEN} chars for ${marker}, got ${out.length}`)
  return out
}

type Frame = Record<string, unknown>
type SharedMod = typeof import("../../src/shared.ts")

type Client = {
  conn: ReturnType<SharedMod["connect"]>
  raw: string[]
  frames: Frame[]
  docs: Map<string, Record<string, unknown>>
  clearFrames: () => void
  off: () => void
}

let sharedMod!: SharedMod

function applyStart(docs: Map<string, Record<string, unknown>>, start: Record<string, unknown>) {
  if (!start.more) docs.clear()
  const byKind = (start.docs ?? {}) as Partial<Record<Kind, Record<string, unknown>[]>>
  for (const [k, list] of Object.entries(byKind)) {
    for (const d of list ?? []) docs.set(`${k} ${String(d.id)}`, d)
  }
  for (const g of (start.gone as { kind: Kind; id: string }[] | undefined) ?? []) {
    docs.delete(`${g.kind} ${g.id}`)
  }
}

function applyFrame(docs: Map<string, Record<string, unknown>>, frame: Frame) {
  const kind = frame.kind as Kind | undefined
  if (!kind) return
  if (typeof frame.gone === "string") {
    docs.delete(`${kind} ${frame.gone}`)
  } else if (frame.set && typeof frame.id === "string") {
    const key = `${kind} ${frame.id}`
    const old = docs.get(key)
    need(old, `Patch frame arrived for unknown doc ${key}`)
    const next: Record<string, unknown> = { ...old, ...(frame.set as Record<string, unknown>) }
    for (const dropKey of (frame.drop as string[] | undefined) ?? []) delete next[dropKey]
    docs.set(key, next)
  } else if (frame.doc && typeof (frame.doc as { id?: unknown }).id === "string") {
    const d = frame.doc as Record<string, unknown>
    docs.set(`${kind} ${String(d.id)}`, d)
  }
}

function openClient(me: Me, since?: string | null): Client {
  const raw: string[] = []
  const frames: Frame[] = []
  const docs = new Map<string, Record<string, unknown>>()
  const conn = sharedMod.connect(
    me,
    text => {
      raw.push(text)
      const parsed = JSON.parse(text) as Frame
      frames.push(parsed)
      applyFrame(docs, parsed)
    },
    () => {},
    since,
  )
  applyStart(docs, conn.start as Record<string, unknown>)
  return {
    conn,
    raw,
    frames,
    docs,
    clearFrames: () => { raw.length = 0; frames.length = 0 },
    off: () => conn.off(),
  }
}

let code = 0
const clients: Client[] = []

try {
  const store = await import("../../src/store.ts")
  sharedMod = await import("../../src/shared.ts")
  const { forOwner } = await import("../../src/owner-view.ts")
  const { seen } = await import("../../src/member.ts")
  const { kinds } = await import("../../src/schema.ts")

  const models = { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" }
  const meOwner: Me = { id: "owner", owner: true, session: "" }
  const meMem: Me = { id: "mem", owner: false, session: "" }

  store.save("user", { id: "owner", name: "Boss", email: "owner@example.invalid", role: "owner", at: 1 } as User)
  store.save("user", { id: "mem", name: "Mem", email: "mem@example.invalid", role: "guest", at: 1 } as User)
  store.save("project", { id: "harbor", name: "Harbor", url: "https://example.invalid/harbor.git", branch: "main", rule: "any", servers: [], push: "ask", models } as Project)
  store.save("project", { id: "quarry", name: "Quarry", url: "https://example.invalid/quarry.git", branch: "main", rule: "any", servers: [], push: "ask", models } as Project)
  store.savePeople("harbor", ["mem"], [])

  const NOW = Date.now()
  const DAY = 24 * 60 * 60_000
  const allMarkers: string[] = []
  const seededAnswers = new Map<string, string>()
  const seededParts = new Map<string, string[]>()

  for (let i = 0; i < QUEST_COUNT; i++) {
    const tag = pad2(i)
    const qId = `q-${tag}`
    const ansMarker = `BODY-ANS-${tag}`
    const partMarkers = [1, 2, 3].map(p => `BODY-PART-${tag}-${p}`)
    allMarkers.push(ansMarker, `END-${ansMarker}`, ...partMarkers, ...partMarkers.map(m => `END-${m}`))

    const ansExtra = i === 0
      ? `${VISIBLE_ANS_CITE}. ${VISIBLE_SCOUT_CITE}. Secret ${FAKE_TOKEN} at ${HIDDEN_PATH} about Quarry.`
      : ""
    const ansBody = makeBody(ansMarker, ansExtra)
    const partsBodies = partMarkers.map((m, idx) =>
      makeBody(m, i === 0 && idx === 1 ? VISIBLE_PART_CITE : ""),
    )
    seededAnswers.set(qId, ansBody)
    seededParts.set(qId, partsBodies)

    const short = `Short answer for quest ${i + 1}.`
    const quest: Quest = {
      id: qId,
      n: i + 1,
      project: "harbor",
      title: `Review area ${i + 1}`,
      goal: `Investigate area ${i + 1} thoroughly and explain every risk in plain language.`,
      words: [`Please review area ${i + 1} in Harbor and report what you find.`],
      state: "delivered",
      round: 1,
      at: NOW - 60_000 + i,
      ended: NOW - 30_000 + i,
      by: "mem",
      built: short,
      events: [{ at: NOW - 60_000 + i, what: "posted" }, { at: NOW - 30_000 + i, what: "delivered" }],
      report: {
        short,
        text: ansBody,
        suggests: [
          { title: `Open suggestion ${i + 1}`, goal: `Improve area ${i + 1} part A.` },
          { title: `Made suggestion ${i + 1}`, goal: `Improve area ${i + 1} part B.`, quest: 100 + i },
        ],
        parts: partsBodies.map((text, idx) => ({
          title: `Part ${i + 1}.${idx + 1}`,
          model: `provider/scout-${idx + 1}:medium`,
          text,
        })),
      },
    }
    store.save("quest", quest)

    for (let p = 0; p < 3; p++) {
      const task: Task = {
        id: `t-${tag}-${p + 1}`,
        quest: qId,
        n: p + 1,
        title: `Part ${i + 1}.${p + 1}`,
        brief: `Inspect slice ${p + 1} of area ${i + 1} and summarize every finding.`,
        role: "scout",
        model: `provider/scout-${p + 1}:medium`,
        after: [],
        state: "done",
        tries: 1,
        result: `Scout result ${i + 1}.${p + 1}`,
        summary: partsBodies[p]!,
      }
      store.save("task", task)
    }

    const finalScout: Task = {
      id: `t-${tag}-4`,
      quest: qId,
      n: 4,
      title: `Join answers ${i + 1}`,
      brief: `Join the scout findings for area ${i + 1} into one complete answer.`,
      role: "scout",
      model: "provider/scout-join:medium",
      after: [1, 2, 3],
      state: "done",
      tries: 1,
      result: `Final scout result ${i + 1}`,
      summary: ansBody,
      suggests: quest.report!.suggests,
    }
    store.save("task", finalScout)
  }

  // Non-scout task on q-00: its summary must remain untouched.
  const builderTask: Task = {
    id: "t-builder-00",
    quest: "q-00",
    n: 5,
    title: "Builder note",
    brief: "Regular builder task.",
    role: "builder",
    after: [],
    state: "done",
    tries: 1,
    result: "Builder finished cleanly.",
    summary: "BUILDER-KEEP-SUMMARY-00",
  }
  store.save("task", builderTask)

  // Second God (Quarry) quest with 20k bodies for changed-access resync tests.
  const quarryAnsMarker = "QUARRY-ANS-00"
  const quarryPartMarkers = [1, 2, 3].map(p => `QUARRY-PART-00-${p}`)
  allMarkers.push(quarryAnsMarker, `END-${quarryAnsMarker}`, ...quarryPartMarkers, ...quarryPartMarkers.map(m => `END-${m}`))
  const quarryAnsBody = makeBody(quarryAnsMarker)
  const quarryPartBodies = quarryPartMarkers.map(m => makeBody(m))
  const quarryQuest: Quest = {
    id: "qq-00",
    n: 1,
    project: "quarry",
    title: "Quarry audit",
    goal: "Audit Quarry storage layout and list follow-up work.",
    words: ["Audit Quarry storage."],
    state: "delivered",
    round: 1,
    at: NOW - 25_000,
    ended: NOW - 20_000,
    built: "Quarry short answer.",
    events: [{ at: NOW - 25_000, what: "posted" }, { at: NOW - 20_000, what: "delivered" }],
    report: {
      short: "Quarry short answer.",
      text: quarryAnsBody,
      suggests: [{ title: "Quarry follow-up", goal: "Compact Quarry blocks." }],
      parts: quarryPartBodies.map((text, idx) => ({
        title: `Quarry slice ${idx + 1}`,
        model: `provider/quarry-${idx + 1}:low`,
        text,
      })),
    },
  }
  store.save("quest", quarryQuest)
  for (let p = 0; p < 3; p++) {
    store.save("task", {
      id: `tq-${p + 1}`,
      quest: "qq-00",
      n: p + 1,
      title: `Quarry slice ${p + 1}`,
      brief: `Inspect Quarry slice ${p + 1}.`,
      role: "scout",
      after: [],
      state: "done",
      tries: 1,
      result: `Quarry scout result ${p + 1}`,
      summary: quarryPartBodies[p]!,
    } as Task)
  }
  store.save("task", {
    id: "tq-4",
    quest: "qq-00",
    n: 4,
    title: "Quarry final scout",
    brief: "Join Quarry findings.",
    role: "scout",
    after: [1, 2, 3],
    state: "done",
    tries: 1,
    result: "Quarry final scout result",
    summary: quarryAnsBody,
  } as Task)

  // --- 1. Comparable full filtered docs vs actual compact connect() start ---
  function fullFilteredDocs(me: Me): { [K in Kind]: Docs[K][] } {
    const s = me.owner ? undefined : seen(me)
    return Object.fromEntries(kinds.map(k => {
      let docs: Docs[Kind][] = store.all(k)
      if (k === "message") docs = (docs as Message[]).filter(m => !m.wake)
      if (s) docs = docs.flatMap(d => (sharedMod.partOf(s, k, d) as Docs[Kind] | undefined) ?? [])
      else docs = docs.map(d => forOwner(k, d))
      return [k, docs]
    })) as unknown as { [K in Kind]: Docs[K][] }
  }

  const ownerFullJson = JSON.stringify({ docs: fullFilteredDocs(meOwner) })
  const memFullJson = JSON.stringify({ docs: fullFilteredDocs(meMem) })

  const ownerPatch = openClient(meOwner, "")
  const ownerWhole = openClient(meOwner, undefined)
  const memPatch = openClient(meMem, "")
  const memWhole = openClient(meMem, undefined)
  clients.push(ownerPatch, ownerWhole, memPatch, memWhole)

  const ownerCompactJson = JSON.stringify(ownerPatch.conn.start)
  const memCompactJson = JSON.stringify(memPatch.conn.start)

  const ownerFullBytes = utf8Bytes(ownerFullJson)
  const ownerCompactBytes = utf8Bytes(ownerCompactJson)
  const ownerReduction = ((ownerFullBytes - ownerCompactBytes) / ownerFullBytes) * 100

  const memFullBytes = utf8Bytes(memFullJson)
  const memCompactBytes = utf8Bytes(memCompactJson)
  const memReduction = ((memFullBytes - memCompactBytes) / memFullBytes) * 100

  console.log(`owner initial payload: full=${ownerFullBytes} B, compact=${ownerCompactBytes} B, reduction=${ownerReduction.toFixed(2)}%`)
  console.log(`member initial payload: full=${memFullBytes} B, compact=${memCompactBytes} B, reduction=${memReduction.toFixed(2)}%`)

  need(ownerFullBytes > 4_800_000 && memFullBytes > 4_700_000, `Fixture too small: owner=${ownerFullBytes}, member=${memFullBytes}`)
  need(ownerReduction >= 90, `Owner payload reduction must be >= 90%, got ${ownerReduction.toFixed(2)}%`)
  need(memReduction >= 90, `Member payload reduction must be >= 90%, got ${memReduction.toFixed(2)}%`)

  const assertNoMarkers = (payload: string, where: string, extraMarkers: string[] = []) => {
    for (const marker of [...allMarkers, ...extraMarkers]) {
      need(!payload.includes(marker), `${where} leaked full body marker "${marker}"`)
    }
  }

  assertNoMarkers(ownerCompactJson, "owner initial start")
  assertNoMarkers(JSON.stringify(ownerWhole.conn.start), "owner legacy initial start")
  assertNoMarkers(memCompactJson, "member initial start")
  assertNoMarkers(JSON.stringify(memWhole.conn.start), "member legacy initial start")

  // --- 2. Verify bodyRef and preview data on initial snapshots ---
  const { bodyRef, previewDoc } = await import("../../src/report-preview.ts")

  need(bodyRef("") === "", "bodyRef('') must return empty string")
  const sampleA = makeBody("SAMPLE-A")
  const sampleB = makeBody("SAMPLE-B")
  need(sampleA.length === sampleB.length, "Sample bodies must have equal length")
  const refA = bodyRef(sampleA)
  const refB = bodyRef(sampleB)
  need(refA.length > 0 && refA.length <= 32, `bodyRef must be compact, got length ${refA.length}`)
  need(refA === bodyRef(sampleA), "bodyRef must be deterministic")
  need(refA !== refB, "bodyRef must distinguish same-length bodies")
  need(!refA.includes("SAMPLE") && !refA.includes("Report"), `bodyRef must not embed body content: ${refA}`)

  // Verify owner and member initial previews preserve metadata and match bodyRef(visibleBody).
  const ownerQ0 = ownerPatch.docs.get("quest q-00") as unknown as Quest
  const memQ0 = memPatch.docs.get("quest q-00") as unknown as Quest
  const fullOwnerQ0 = forOwner("quest", store.get("quest", "q-00")!)
  const fullMemQ0 = sharedMod.partOf(seen(meMem), "quest", store.get("quest", "q-00")!) as Quest

  need(ownerQ0.report?.short === "Short answer for quest 1.", "Owner q-00 report.short lost")
  need(ownerQ0.report?.text === "", "Owner q-00 report.text must be empty string in preview")
  need(ownerQ0.report?.ref === bodyRef(fullOwnerQ0.report!.text), "Owner q-00 report.ref mismatch")
  need(memQ0.report?.short === "Short answer for quest 1.", "Member q-00 report.short lost")
  need(memQ0.report?.text === "", "Member q-00 report.text must be empty string in preview")
  need(memQ0.report?.ref === bodyRef(fullMemQ0.report!.text), "Member q-00 report.ref mismatch")
  need(ownerQ0.report!.ref !== memQ0.report!.ref, "Owner and member refs on redacted q-00 must differ because visible bodies differ")
  need(ownerQ0.report!.suggests.length === 2 && ownerQ0.report!.suggests[1]?.quest === 100, "Owner suggests with quest number lost")
  need(memQ0.report!.suggests.length === 2 && memQ0.report!.suggests[1]?.quest === 100, "Member suggests with quest number lost")
  need(
    ownerQ0.report!.parts?.map(p => `${p.title}|${p.model}`).join(",") ===
      "Part 1.1|provider/scout-1:medium,Part 1.2|provider/scout-2:medium,Part 1.3|provider/scout-3:medium",
    "Report parts titles/models/order not preserved",
  )
  for (let p = 0; p < 3; p++) {
    need(ownerQ0.report!.parts![p]!.text === "", `Owner q-00 part ${p} text not stripped`)
    need(ownerQ0.report!.parts![p]!.ref === bodyRef(fullOwnerQ0.report!.parts![p]!.text), `Owner q-00 part ${p} ref mismatch`)
    need(memQ0.report!.parts![p]!.text === "", `Member q-00 part ${p} text not stripped`)
    need(memQ0.report!.parts![p]!.ref === bodyRef(fullMemQ0.report!.parts![p]!.text), `Member q-00 part ${p} ref mismatch`)
  }

  for (const [label, client, isOwner] of [["owner", ownerPatch, true], ["member", memPatch, false]] as const) {
    const tScout = client.docs.get("task t-00-4") as unknown as Task
    const fullScout = isOwner
      ? forOwner("task", store.get("task", "t-00-4")!)
      : sharedMod.partOf(seen(meMem), "task", store.get("task", "t-00-4")!) as Task
    need(!("summary" in tScout), `${label} scout task must omit summary`)
    need(tScout.result === "Final scout result 1", `${label} scout task result lost`)
    need(tScout.summaryRef === bodyRef(fullScout.summary!), `${label} scout task summaryRef mismatch`)

    const tBuilder = client.docs.get("task t-builder-00") as unknown as Task
    need(tBuilder.summary === "BUILDER-KEEP-SUMMARY-00", `${label} non-scout task summary was stripped`)
    need(tBuilder.summaryRef === undefined, `${label} non-scout task must not have summaryRef`)
  }

  // Projection idempotency check.
  need(JSON.stringify(previewDoc("quest", ownerQ0)) === JSON.stringify(ownerQ0), "previewDoc(quest) must be idempotent")
  const ownerScout0 = ownerPatch.docs.get("task t-00-4") as unknown as Task
  need(JSON.stringify(previewDoc("task", ownerScout0)) === JSON.stringify(ownerScout0), "previewDoc(task) must be idempotent")

  // --- 3. Same-length body replacement on live whole & patch feeds ---
  const v2Markers = ["BODY-ANS-01-V2", "END-BODY-ANS-01-V2", "BODY-PART-01-1-V2", "END-BODY-PART-01-1-V2"]
  const oldQ1Ref = (ownerPatch.docs.get("quest q-01") as unknown as Quest).report!.ref!
  const oldQ1Part0Ref = (ownerPatch.docs.get("quest q-01") as unknown as Quest).report!.parts![0]!.ref!
  const oldQ1Part1Ref = (ownerPatch.docs.get("quest q-01") as unknown as Quest).report!.parts![1]!.ref!
  const oldT14Ref = (ownerPatch.docs.get("task t-01-4") as unknown as Task).summaryRef!

  const newQ1Ans = makeBody("BODY-ANS-01-V2")
  const newQ1Part0 = makeBody("BODY-PART-01-1-V2")
  need(newQ1Ans.length === seededAnswers.get("q-01")!.length, "Replacement answer must be exact same length")
  need(newQ1Part0.length === seededParts.get("q-01")![0]!.length, "Replacement part must be exact same length")

  for (const c of clients) c.clearFrames()
  const storedQ1 = store.get("quest", "q-01")!
  store.save("quest", {
    ...storedQ1,
    report: {
      ...storedQ1.report!,
      text: newQ1Ans,
      parts: storedQ1.report!.parts!.map((p, idx) => idx === 0 ? { ...p, text: newQ1Part0 } : p),
    },
  })
  const storedT14 = store.get("task", "t-01-4")!
  store.save("task", { ...storedT14, summary: newQ1Ans })

  for (const [label, c, isPatch] of [
    ["ownerPatch", ownerPatch, true],
    ["ownerWhole", ownerWhole, false],
    ["memPatch", memPatch, true],
    ["memWhole", memWhole, false],
  ] as const) {
    const qFrames = c.frames.filter(f => f.kind === "quest" && (f.id === "q-01" || (f.doc as { id?: string } | undefined)?.id === "q-01"))
    const tFrames = c.frames.filter(f => f.kind === "task" && (f.id === "t-01-4" || (f.doc as { id?: string } | undefined)?.id === "t-01-4"))
    need(qFrames.length === 1, `${label}: expected 1 quest update on same-length replacement, got ${qFrames.length}`)
    need(tFrames.length === 1, `${label}: expected 1 task update on same-length replacement, got ${tFrames.length}`)
    if (isPatch) {
      need("set" in qFrames[0]!, `${label}: expected patch frame for q-01`)
      need("set" in tFrames[0]!, `${label}: expected patch frame for t-01-4`)
    } else {
      need("doc" in qFrames[0]! && !("set" in qFrames[0]!), `${label}: expected legacy whole frame for q-01`)
      need("doc" in tFrames[0]! && !("set" in tFrames[0]!), `${label}: expected legacy whole frame for t-01-4`)
    }
    assertNoMarkers(c.raw.join("\n"), `${label} same-length replacement`, v2Markers)
    const qNow = c.docs.get("quest q-01") as unknown as Quest
    const tNow = c.docs.get("task t-01-4") as unknown as Task
    need(qNow.report!.ref === bodyRef(newQ1Ans) && qNow.report!.ref !== oldQ1Ref, `${label}: q-01 report.ref did not update`)
    need(qNow.report!.parts![0]!.ref === bodyRef(newQ1Part0) && qNow.report!.parts![0]!.ref !== oldQ1Part0Ref, `${label}: q-01 part[0].ref did not update`)
    need(qNow.report!.parts![1]!.ref === oldQ1Part1Ref, `${label}: unchanged part[1].ref changed`)
    need(qNow.report!.text === "" && qNow.report!.parts![0]!.text === "", `${label}: q-01 preview text non-empty`)
    need(!("summary" in tNow) && tNow.summaryRef === bodyRef(newQ1Ans) && tNow.summaryRef !== oldT14Ref, `${label}: t-01-4 summaryRef did not update`)
  }

  // --- 4. Suggestion change on live feeds ---
  const oldQ2Ref = (ownerPatch.docs.get("quest q-02") as unknown as Quest).report!.ref!
  for (const c of clients) c.clearFrames()
  const storedQ2 = store.get("quest", "q-02")!
  store.save("quest", {
    ...storedQ2,
    report: {
      ...storedQ2.report!,
      suggests: storedQ2.report!.suggests.map((s, idx) => idx === 0 ? { ...s, quest: 777 } : s),
    },
  })
  for (const [label, c] of [["ownerPatch", ownerPatch], ["ownerWhole", ownerWhole], ["memPatch", memPatch], ["memWhole", memWhole]] as const) {
    assertNoMarkers(c.raw.join("\n"), `${label} suggestion update`, v2Markers)
    const q2Now = c.docs.get("quest q-02") as unknown as Quest
    need(q2Now.report!.suggests[0]?.quest === 777, `${label}: q-02 suggestion quest number not updated`)
    need(q2Now.report!.ref === oldQ2Ref && q2Now.report!.text === "", `${label}: q-02 ref/text broken after suggestion update`)
  }

  // --- 5. Scout completing before report creation ---
  const preMarker = "PRE-DELIVERY-SCOUT-01"
  const preBody = makeBody(preMarker)
  for (const c of clients) c.clearFrames()
  store.save("quest", {
    id: "q-working",
    n: 31,
    project: "harbor",
    title: "In-progress review",
    goal: "Review before report exists.",
    words: ["Review in progress."],
    state: "working",
    round: 1,
    at: 8_000,
    by: "mem",
  } as Quest)
  store.save("task", {
    id: "t-pre-1",
    quest: "q-working",
    n: 1,
    title: "Early scout",
    brief: "Inspect before delivery.",
    role: "scout",
    after: [],
    state: "running",
    tries: 1,
  } as Task)
  for (const c of clients) {
    const tRun = c.docs.get("task t-pre-1") as unknown as Task
    need(!("summary" in tRun) && tRun.summaryRef === undefined, "Running scout task should have neither summary nor summaryRef")
    c.clearFrames()
  }
  store.save("task", {
    ...store.get("task", "t-pre-1")!,
    state: "done",
    result: "Early scout short answer.",
    summary: preBody,
  })
  for (const [label, c, isPatch] of [
    ["ownerPatch", ownerPatch, true],
    ["ownerWhole", ownerWhole, false],
    ["memPatch", memPatch, true],
    ["memWhole", memWhole, false],
  ] as const) {
    assertNoMarkers(c.raw.join("\n"), `${label} pre-delivery scout completion`, [preMarker, `END-${preMarker}`])
    const tFrame = c.frames.find(f => f.kind === "task" && (f.id === "t-pre-1" || (f.doc as { id?: string } | undefined)?.id === "t-pre-1"))
    need(tFrame, `${label}: missing pre-delivery scout task frame`)
    if (isPatch) need("set" in tFrame && !("summary" in (tFrame.set as Record<string, unknown>)), `${label}: patch must omit summary`)
    const tDone = c.docs.get("task t-pre-1") as unknown as Task
    need(!("summary" in tDone), `${label}: completed pre-delivery scout must omit summary`)
    need(tDone.result === "Early scout short answer.", `${label}: completed pre-delivery scout result lost`)
    need(tDone.summaryRef === bodyRef(preBody), `${label}: completed pre-delivery scout summaryRef mismatch`)
  }
  // Deliver q-working with the report created from the scout summary.
  for (const c of clients) c.clearFrames()
  store.save("quest", {
    ...store.get("quest", "q-working")!,
    state: "delivered",
    ended: 8_200,
    built: "Early scout short answer.",
    report: { short: "Early scout short answer.", text: preBody, suggests: [] },
  })
  for (const [label, c] of [["ownerPatch", ownerPatch], ["ownerWhole", ownerWhole], ["memPatch", memPatch], ["memWhole", memWhole]] as const) {
    assertNoMarkers(c.raw.join("\n"), `${label} report creation`, [preMarker, `END-${preMarker}`])
    const qDel = c.docs.get("quest q-working") as unknown as Quest
    need(qDel.report?.short === "Early scout short answer.", `${label}: delivered q-working report.short missing`)
    need(qDel.report.text === "" && qDel.report.ref === bodyRef(preBody), `${label}: delivered q-working report preview wrong`)
  }

  // --- 6. Empty report/part/scout body edge case ---
  store.save("quest", {
    id: "q-empty",
    n: 32,
    project: "harbor",
    title: "Empty body edge",
    goal: "Check empty bodies.",
    state: "delivered",
    round: 1,
    at: 8_500,
    ended: 8_600,
    built: "Only short.",
    report: { short: "Only short.", text: "", suggests: [], parts: [{ title: "Empty part", text: "" }] },
  } as Quest)
  store.save("task", {
    id: "t-empty-scout",
    quest: "q-empty",
    n: 1,
    title: "Empty scout",
    brief: "Empty.",
    role: "scout",
    after: [],
    state: "done",
    tries: 1,
    summary: "",
  } as Task)
  for (const c of [ownerPatch, memPatch]) {
    const qe = c.docs.get("quest q-empty") as unknown as Quest
    need(qe.report?.text === "" && qe.report.ref === undefined, "Empty report text must not set ref")
    need(qe.report?.parts?.[0]?.text === "" && qe.report.parts[0].ref === undefined, "Empty part text must not set ref")
    const te = c.docs.get("task t-empty-scout") as unknown as Task
    need(!("summary" in te) && te.summaryRef === undefined, "Empty scout summary must be omitted without summaryRef")
  }

  // --- 7. Changed-access resyncs (grant then revoke Quarry access for member) ---
  const memQ0RefBeforeAccess = (memPatch.docs.get("quest q-00") as unknown as Quest).report!.ref!
  for (const c of clients) c.clearFrames()
  store.savePeople("quarry", ["mem"], [])

  for (const [label, c] of [["memPatch", memPatch], ["memWhole", memWhole]] as const) {
    assertNoMarkers(c.raw.join("\n"), `${label} access-grant resync`, [...v2Markers, preMarker])
    const qq = c.docs.get("quest qq-00") as unknown as Quest | undefined
    need(qq?.report?.short === "Quarry short answer.", `${label}: granted Quarry quest missing preview`)
    need(qq.report.text === "" && qq.report.ref === bodyRef(quarryAnsBody), `${label}: granted Quarry quest ref wrong`)
    need(qq.report.parts?.length === 3 && qq.report.parts.every((p, idx) => p.text === "" && p.ref === bodyRef(quarryPartBodies[idx]!)), `${label}: granted Quarry parts wrong`)
    const tq4 = c.docs.get("task tq-4") as unknown as Task | undefined
    need(tq4 && !("summary" in tq4) && tq4.summaryRef === bodyRef(quarryAnsBody), `${label}: granted Quarry scout task wrong`)
    // q-00 mentions "Quarry", which is no longer unnamed once mem belongs to Quarry, so its visible ref updates.
    const q0Now = c.docs.get("quest q-00") as unknown as Quest
    const fullMemQ0WithQuarry = sharedMod.partOf(seen(meMem), "quest", store.get("quest", "q-00")!) as Quest
    need(q0Now.report!.ref === bodyRef(fullMemQ0WithQuarry.report!.text), `${label}: q-00 ref did not match updated visible text`)
    need(q0Now.report!.ref !== memQ0RefBeforeAccess, `${label}: q-00 ref should change when Quarry becomes visible`)
  }

  for (const c of clients) c.clearFrames()
  store.savePeople("quarry", [], [])
  for (const [label, c] of [["memPatch", memPatch], ["memWhole", memWhole]] as const) {
    assertNoMarkers(c.raw.join("\n"), `${label} access-revoke resync`, [...v2Markers, preMarker])
    need(!c.docs.has("quest qq-00") && !c.docs.has("task tq-4"), `${label}: revoked Quarry docs must be gone`)
    const q0Back = c.docs.get("quest q-00") as unknown as Quest
    need(q0Back.report!.ref === memQ0RefBeforeAccess, `${label}: q-00 ref did not revert after revoking Quarry`)
  }

  // --- 8. Marked reconnect (missed) and fresh reconnect ---
  const ownerMark = ownerPatch.conn.mark()
  const memMark = memPatch.conn.mark()
  const reconMarker = "BODY-ANS-03-RECONNECT"
  const reconBody = makeBody(reconMarker)
  const storedQ3 = store.get("quest", "q-03")!
  store.save("quest", { ...storedQ3, report: { ...storedQ3.report!, text: reconBody } })
  store.save("task", { ...store.get("task", "t-03-4")!, summary: reconBody })

  for (const [label, me, mark] of [["owner", meOwner, ownerMark], ["member", meMem, memMark]] as const) {
    const marked = openClient(me, mark)
    clients.push(marked)
    const start = marked.conn.start as { more?: true; docs: Partial<Record<Kind, Record<string, unknown>[]>> }
    need(start.more === true, `${label}: marked reconnect must use missed (more: true)`)
    const startJson = JSON.stringify(start)
    assertNoMarkers(startJson, `${label} marked reconnect`, [...v2Markers, preMarker, reconMarker, `END-${reconMarker}`])
    const qList = (start.docs.quest ?? []) as unknown as Quest[]
    const tList = (start.docs.task ?? []) as unknown as Task[]
    need(qList.length === 1 && qList[0]!.id === "q-03", `${label}: marked reconnect should contain only changed quest q-03`)
    need(qList[0]!.report!.text === "" && qList[0]!.report!.ref === bodyRef(reconBody), `${label}: marked reconnect q-03 ref wrong`)
    need(tList.length === 1 && tList[0]!.id === "t-03-4", `${label}: marked reconnect should contain only changed task t-03-4`)
    need(!("summary" in tList[0]!) && tList[0]!.summaryRef === bodyRef(reconBody), `${label}: marked reconnect t-03-4 summaryRef wrong`)

    const fresh = openClient(me, "000000000000.1.bad")
    clients.push(fresh)
    const freshStart = fresh.conn.start as { more?: true; docs: Record<Kind, Record<string, unknown>[]> }
    need(!freshStart.more, `${label}: stale mark must fall back to full fresh snapshot`)
    const freshJson = JSON.stringify(freshStart)
    assertNoMarkers(freshJson, `${label} fresh reconnect`, [...v2Markers, preMarker, reconMarker, `END-${reconMarker}`])
    const fullNow = utf8Bytes(JSON.stringify({ docs: fullFilteredDocs(me) }))
    const freshBytes = utf8Bytes(freshJson)
    const freshReduction = ((fullNow - freshBytes) / fullNow) * 100
    need(freshReduction >= 90, `${label}: fresh reconnect reduction ${freshReduction.toFixed(2)}% < 90%`)
    const fq3 = fresh.docs.get("quest q-03") as unknown as Quest
    need(fq3.report!.text === "" && fq3.report!.ref === bodyRef(reconBody), `${label}: fresh reconnect q-03 preview wrong`)
  }

  // --- 9. Stored originals and full server-side views remain unmutated ---
  const storedQ0After = store.get("quest", "q-00")!
  need(storedQ0After.report!.text === seededAnswers.get("q-00"), "Stored q-00 report.text was mutated")
  need(storedQ0After.report!.ref === undefined, "Stored q-00 report must not gain ref")
  need(storedQ0After.report!.parts![1]!.text === seededParts.get("q-00")![1], "Stored q-00 part[1].text was mutated")
  need(storedQ0After.report!.parts![1]!.ref === undefined, "Stored q-00 part must not gain ref")

  const storedT04After = store.get("task", "t-00-4")!
  need(storedT04After.summary === seededAnswers.get("q-00"), "Stored scout task summary was mutated")
  need(storedT04After.summaryRef === undefined, "Stored scout task must not gain summaryRef")

  const storedPreAfter = store.get("task", "t-pre-1")!
  need(storedPreAfter.summary === preBody && storedPreAfter.summaryRef === undefined, "Stored pre-delivery scout task was mutated")

  const viewOwnerQ0 = sharedMod.view(meOwner, "quest", storedQ0After)!
  const viewMemQ0 = sharedMod.view(meMem, "quest", storedQ0After)!
  const partMemT04 = sharedMod.partOf(seen(meMem), "task", storedT04After) as Task
  const resolvedMemQ0 = sharedMod.resolveTarget(meMem, { quest: "q-00" }, "harbor", sharedMod.BAD_CITE)
  need(viewOwnerQ0.report!.text === seededAnswers.get("q-00") && viewOwnerQ0.report!.ref === undefined, "view(owner) must stay full")
  need(viewMemQ0.report!.text.includes(VISIBLE_ANS_CITE) && !viewMemQ0.report!.text.includes(FAKE_TOKEN) && viewMemQ0.report!.ref === undefined, "view(member) must stay full and redacted")
  need(partMemT04.summary?.includes(VISIBLE_SCOUT_CITE) && !partMemT04.summary.includes(FAKE_TOKEN) && partMemT04.summaryRef === undefined, "partOf(member, task) must stay full and redacted")
  need(resolvedMemQ0.kind === "quest" && resolvedMemQ0.visible.report!.text.includes(VISIBLE_ANS_CITE), "resolveTarget(member) must stay full")

  // --- 10. Server-side member citation matching and rejection of hidden passages ---
  const citeAns = await sharedMod.resolveCites(meMem, [{ quest: "q-00", part: "report", text: VISIBLE_ANS_CITE }], "harbor")
  need(citeAns?.length === 1 && citeAns[0]!.text === VISIBLE_ANS_CITE && citeAns[0]!.where.includes("report"), "Member citation on full report answer failed")

  const citePart = await sharedMod.resolveCites(meMem, [{ quest: "q-00", part: "report", text: VISIBLE_PART_CITE }], "harbor")
  need(citePart?.length === 1 && citePart[0]!.text === VISIBLE_PART_CITE, "Member citation on full report part failed")

  const citeScout = await sharedMod.resolveCites(meMem, [{ quest: "q-00", task: "t-00-4", text: VISIBLE_SCOUT_CITE }], "harbor")
  need(citeScout?.length === 1 && citeScout[0]!.text === VISIBLE_SCOUT_CITE && citeScout[0]!.task === "t-00-4", "Member citation on scout summary failed")

  const citeOwner = await sharedMod.resolveCites(meOwner, [{ quest: "q-00", part: "report", text: VISIBLE_ANS_CITE }], "harbor")
  need(citeOwner?.length === 1 && citeOwner[0]!.text === VISIBLE_ANS_CITE, "Owner citation on report failed")

  const mustReject = async (label: string, fn: () => unknown) => {
    let err = ""
    try { await fn() } catch (e) { err = (e as Error).message }
    need(err === sharedMod.BAD_CITE, `${label}: expected "${sharedMod.BAD_CITE}", got "${err || "no error"}"`)
  }
  await mustReject("hidden token in report", () => sharedMod.resolveCites(meMem, [{ quest: "q-00", part: "report", text: FAKE_TOKEN }], "harbor"))
  await mustReject("hidden secret path in report", () => sharedMod.resolveCites(meMem, [{ quest: "q-00", part: "report", text: HIDDEN_PATH }], "harbor"))
  await mustReject("redacted other-God name in report", () => sharedMod.resolveCites(meMem, [{ quest: "q-00", part: "report", text: "Quarry" }], "harbor"))
  await mustReject("hidden token in scout summary", () => sharedMod.resolveCites(meMem, [{ quest: "q-00", task: "t-00-4", text: FAKE_TOKEN }], "harbor"))
  await mustReject("invented passage in report", () => sharedMod.resolveCites(meMem, [{ quest: "q-00", part: "report", text: "Invented passage that never stood here" }], "harbor"))
  await mustReject("out-of-scope Quarry quest", () => sharedMod.resolveCites(meMem, [{ quest: "qq-00", part: "report", text: quarryAnsMarker }], "harbor"))

  // --- 11. Deferred older report quests: on-demand olderQuests() & live promotion stay compact and patch-safe ---
  const oldMarker = "DEFERRED-ANS-00"
  const oldPartMarker = "DEFERRED-PART-00"
  const oldBody = makeBody(oldMarker)
  const oldPartBody = makeBody(oldPartMarker)
  const oldUpdatedMarker = "DEFERRED-ANS-00-V2"
  const oldUpdatedBody = makeBody(oldUpdatedMarker)
  const deferredMarkers = [oldMarker, `END-${oldMarker}`, oldPartMarker, `END-${oldPartMarker}`, oldUpdatedMarker, `END-${oldUpdatedMarker}`]

  store.save("quest", {
    id: "q-old-report",
    n: 99,
    project: "harbor",
    title: "Older deferred report",
    goal: "Check deferred report handling.",
    state: "delivered",
    round: 1,
    at: NOW - 10 * DAY - 60_000,
    ended: NOW - 10 * DAY,
    by: "mem",
    built: "Deferred short answer.",
    events: [{ at: NOW - 10 * DAY - 60_000, what: "posted" }, { at: NOW - 10 * DAY, what: "delivered" }],
    report: {
      short: "Deferred short answer.",
      text: oldBody,
      suggests: [{ title: "Deferred follow-up", goal: "Keep older reports compact." }],
      parts: [{ title: "Deferred part 1", model: "provider/scout-1:medium", text: oldPartBody }],
    },
  } as Quest)
  store.save("task", {
    id: "t-old-report-1",
    quest: "q-old-report",
    n: 1,
    title: "Deferred scout",
    brief: "Summarize older area.",
    role: "scout",
    after: [],
    state: "done",
    tries: 1,
    result: "Deferred scout short result.",
    summary: oldBody,
  } as Task)

  const defOwner = openClient(meOwner, "")
  const defMem = openClient(meMem, "")
  clients.push(defOwner, defMem)
  need(!defOwner.docs.has("quest q-old-report") && !defOwner.docs.has("task t-old-report-1"), "Older finished report quest should be deferred from initial hello")
  need(!defMem.docs.has("quest q-old-report") && !defMem.docs.has("task t-old-report-1"), "Member older finished report quest should be deferred from initial hello")
  assertNoMarkers(JSON.stringify(defOwner.conn.start), "deferred owner hello", deferredMarkers)
  assertNoMarkers(JSON.stringify(defMem.conn.start), "deferred member hello", deferredMarkers)

  // On-demand olderQuests() returns compact previewed docs and enforces workspace privacy
  const olderOwner = await sharedMod.olderQuests(meOwner, { id: "q-old-report", project: "harbor" })
  const olderMem = await sharedMod.olderQuests(meMem, { id: "q-old-report", project: "harbor" })
  assertNoMarkers(JSON.stringify(olderOwner), "owner olderQuests", deferredMarkers)
  assertNoMarkers(JSON.stringify(olderMem), "member olderQuests", deferredMarkers)
  need(olderOwner.quests[0]?.report?.text === "" && olderOwner.quests[0]?.report?.ref === bodyRef(oldBody), "owner olderQuests report preview wrong")
  need(olderOwner.quests[0]?.report?.parts?.[0]?.text === "" && olderOwner.quests[0]?.report?.parts?.[0]?.ref === bodyRef(oldPartBody), "owner olderQuests part preview wrong")
  need(olderOwner.tasks[0] && !("summary" in olderOwner.tasks[0]) && olderOwner.tasks[0].summaryRef === bodyRef(oldBody), "owner olderQuests scout preview wrong")
  need(olderMem.quests[0]?.report?.text === "" && olderMem.quests[0]?.report?.ref === bodyRef(oldBody), "member olderQuests report preview wrong")
  const memQuarryOlder = await sharedMod.olderQuests(meMem, { id: "qq-00" })
  need(memQuarryOlder.quests.length === 0, "member must not load Quarry quest via olderQuests")

  // Updating a still-deferred finished report quest promotes it AND its scout task cleanly so a follow-up task edit patches without crashing
  defOwner.clearFrames()
  defMem.clearFrames()
  const storedOld = store.get("quest", "q-old-report")!
  store.save("quest", { ...storedOld, report: { ...storedOld.report!, text: oldUpdatedBody } })
  store.save("task", { ...store.get("task", "t-old-report-1")!, summary: oldUpdatedBody })
  for (const [label, c] of [["defOwner", defOwner], ["defMem", defMem]] as const) {
    assertNoMarkers(c.raw.join("\n"), `${label} deferred promotion + task update`, deferredMarkers)
    const promotedQ = c.docs.get("quest q-old-report") as unknown as Quest
    const promotedT = c.docs.get("task t-old-report-1") as unknown as Task
    need(promotedQ?.report?.text === "" && promotedQ.report.ref === bodyRef(oldUpdatedBody), `${label}: promoted deferred quest ref wrong`)
    need(promotedT && !("summary" in promotedT) && promotedT.summaryRef === bodyRef(oldUpdatedBody), `${label}: promoted deferred scout task summaryRef wrong`)
  }

  console.log("Report feed projection: all checks passed.")
} catch (e) {
  console.error(e)
  code = 1
} finally {
  for (const c of clients) c.off()
  rmSync(home, { recursive: true, force: true })
}
process.exit(code)
