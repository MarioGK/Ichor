/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { type Turn, json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("missing wishes count as new when new or repeating a new finding, and stop at round three when repeated", async c => {
  const simpleLeader = (file: string) => json({
    summary: `Create ${file}.`,
    hard: 1,
    tasks: [{ n: 1, title: `Write ${file}`, brief: `Write ${file}`, role: "builder", done_means: `${file} works`, files: [file], after: [] }],
    tests: [`${file} works`],
    ask: false,
  })
  const simpleBuilder = (file: string) => (t: Turn) => {
    t.write(file, "v0\n")
    t.ship(`Write ${file}`)
    return json({ done: true, summary: `Wrote ${file}`, checks: [{ what: `cat ${file}`, passed: true, saw: "v0" }] })
  }
  const simpleRepair = (file: string, count: { n: number }) => (t: Turn) => {
    count.n++
    t.write(file, `r${count.n}\n`)
    t.ship(`Repair ${count.n}`)
    return json({ done: true, summary: `Repair ${count.n}`, checks: [{ what: `cat ${file}`, passed: true, saw: `r${count.n}` }] })
  }

  // Part A: wish 1 marked there:false (without was) repeating each round's new must finding goes past round 3 and delivers in round 5.
  {
    const p = c.project({ push: "alone" })
    let j = 0, firstPrompt = ""
    const rep = { n: 0 }
    const bugs = [
      { finding: "src/app.ts: parser crashes on empty input stream", saw: "parser crashes on empty input" },
      { finding: "src/sort.ts: wrong sort order when priorities tie", saw: "wrong sort order when priorities tie" },
      { finding: "src/save.ts: timeout during concurrent file write", saw: "timeout during concurrent file write" },
      { finding: "src/cli.ts: exit code is zero on invalid flag", saw: "exit code zero on invalid flag" },
    ]
    c.agent(byRole({
      leader: simpleLeader("repeat.txt"),
      builder: simpleBuilder("repeat.txt"),
      check: passCheck,
      repair: simpleRepair("repeat.txt", rep),
      judge: t => {
        if (!firstPrompt) firstPrompt = t.message
        j++
        if (j <= bugs.length) {
          const b = bugs[j - 1]!
          return json({
            passed: false,
            evidence: [`checked round ${j}`],
            asked: [{ of: 1, what: "repeat.txt works", there: false, saw: b.saw }],
            findings: [{ text: b.finding, stops: "must", was: 0 }],
            gone: [],
          })
        }
        return json({
          passed: true,
          built: "Fixed all four bugs in repeat.txt.",
          evidence: ["all four fixed"],
          asked: [{ of: 1, what: "repeat.txt works", there: true, saw: "all checks pass" }],
          findings: [],
          gone: [],
        })
      },
    }))
    const q = c.post(p, { title: "Goal false repeats new finding", goal: "repeat.txt works" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 60_000)
    need(firstPrompt.includes('When "there": false, set "was" as in "findings"'), `Judge prompt must explain was on asked:\n${firstPrompt}`)
    need(done.round === 5 && j === 5 && rep.n === 4, `Part A expected round=5 j=5 r=4, saw round=${done.round} j=${j} r=${rep.n}.`)
    need(done.findings?.length === 4 && done.findings.every(f => !f.open),
      `Part A expected 4 closed findings without duplicate Asked entries, got ${JSON.stringify(done.findings)}`)
  }

  // Part B: wish 1 marked there:false with explicit was:0 in rounds 1..4 (no findings array) goes past round 3 and delivers in round 5.
  {
    const p = c.project({ push: "alone" })
    let j = 0
    const rep = { n: 0 }
    c.agent(byRole({
      leader: simpleLeader("waszero.txt"),
      builder: simpleBuilder("waszero.txt"),
      check: passCheck,
      repair: simpleRepair("waszero.txt", rep),
      judge: () => {
        j++
        if (j <= 4) {
          return json({
            passed: false,
            evidence: [`round ${j}`],
            asked: [{ of: 1, what: "waszero.txt works", there: false, saw: `different problem number ${j}`, was: 0 }],
            findings: [],
            gone: [],
          })
        }
        return json({
          passed: true,
          built: "All four missing-wish problems resolved.",
          evidence: ["all resolved"],
          asked: [{ of: 1, what: "waszero.txt works", there: true, saw: "works now" }],
          findings: [],
          gone: [],
        })
      },
    }))
    const q = c.post(p, { title: "Asked was:0 each round", goal: "waszero.txt works" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 60_000)
    need(done.round === 5 && j === 5 && rep.n === 4, `Part B expected round=5 j=5 r=4, saw round=${done.round} j=${j} r=${rep.n}.`)
  }

  // Part C: different numbered wishes missing in rounds 1, 2, 3 (without was, findings: []) count as new and go on to round 4.
  {
    const p = c.project({ push: "alone" })
    let j = 0
    const rep = { n: 0 }
    c.agent(byRole({
      leader: simpleLeader("wishes.txt"),
      builder: simpleBuilder("wishes.txt"),
      check: passCheck,
      repair: simpleRepair("wishes.txt", rep),
      judge: () => {
        j++
        const missingOf = j <= 3 ? j + 1 : 0
        return json({
          passed: missingOf === 0,
          built: missingOf === 0 ? "All wishes delivered." : undefined,
          evidence: [`round ${j}`],
          asked: [
            { of: 1, what: "wishes.txt works", there: true, saw: "core works" },
            { of: 2, what: "Dark mode", there: missingOf !== 2, saw: missingOf === 2 ? "dark mode missing" : "dark mode ok" },
            { of: 3, what: "CSV export", there: missingOf !== 3, saw: missingOf === 3 ? "CSV export missing" : "CSV export ok" },
            { of: 4, what: "Keyboard shortcut", there: missingOf !== 4, saw: missingOf === 4 ? "shortcut missing" : "shortcut ok" },
          ],
          findings: [],
          gone: [],
        })
      },
    }))
    const q = c.post(p, { title: "Different missing wishes", goal: "wishes.txt works", words: ["Dark mode", "CSV export", "Keyboard shortcut"] })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 60_000)
    need(done.round === 4 && j === 4 && rep.n === 3, `Part C expected round=4 j=4 r=3, saw round=${done.round} j=${j} r=${rep.n}.`)
  }

  // Part D: same missing wish (of:2, reworded saw, no was) in 3 rounds alongside new findings each round -> stuck at round 3.
  {
    const p = c.project({ push: "alone" })
    let j = 0
    const rep = { n: 0 }
    const saws = ["footer missing from page", "footer still absent", "no version footer rendered"]
    c.agent(byRole({
      leader: simpleLeader("stuckwish.txt"),
      builder: simpleBuilder("stuckwish.txt"),
      check: passCheck,
      repair: simpleRepair("stuckwish.txt", rep),
      judge: () => {
        j++
        return json({
          passed: false,
          evidence: [`round ${j}`],
          asked: [
            { of: 1, what: "stuckwish.txt works", there: true, saw: "core works" },
            { of: 2, what: "Include version footer", there: false, saw: saws[j - 1] ?? "still missing" },
          ],
          findings: [{ text: `Unrelated new bug number ${j} in parser`, stops: "must", was: 0 }],
          gone: [],
        })
      },
    }))
    const q = c.post(p, { title: "Same missing wish three rounds", goal: "stuckwish.txt works", words: ["Include version footer"] })
    const stuck = await c.waitFor(q.id, x => x.state === "stuck", 45_000)
    need(stuck.round === 3 && j === 3 && rep.n === 2, `Part D expected stuck at round=3 j=3 r=2, saw round=${stuck.round} j=${j} r=${rep.n}.`)
    const footerFinding = stuck.findings?.find(f => f.wishes?.includes(2))
    need(footerFinding && footerFinding.rounds.join(",") === "1,2,3" && footerFinding.open,
      `Part D expected wish-2 finding across rounds 1,2,3, got ${JSON.stringify(stuck.findings)}`)
  }

  // Part E: same missing wish with explicit was:1 on asked -> stuck at round 3.
  {
    const p = c.project({ push: "alone" })
    let j = 0
    const rep = { n: 0 }
    c.agent(byRole({
      leader: simpleLeader("wasone.txt"),
      builder: simpleBuilder("wasone.txt"),
      check: passCheck,
      repair: simpleRepair("wasone.txt", rep),
      judge: () => {
        j++
        return json({
          passed: false,
          evidence: [`round ${j}`],
          asked: [{ of: 1, what: "wasone.txt works", there: false, saw: `still broken try ${j}`, was: j === 1 ? 0 : 1 }],
          findings: [],
          gone: [],
        })
      },
    }))
    const q = c.post(p, { title: "Asked was:1 three rounds", goal: "wasone.txt works" })
    const stuck = await c.waitFor(q.id, x => x.state === "stuck", 45_000)
    need(stuck.round === 3 && j === 3 && rep.n === 2, `Part E expected stuck at round=3 j=3 r=2, saw round=${stuck.round} j=${j} r=${rep.n}.`)
    need(stuck.findings?.length === 1 && stuck.findings[0]!.rounds.join(",") === "1,2,3",
      `Part E expected single finding across 1,2,3, got ${JSON.stringify(stuck.findings)}`)
  }

  // Part F: same missing wish with was:0 and equal normalized text in round 1 and round 3 -> stuck at round 3.
  {
    const p = c.project({ push: "alone" })
    let j = 0
    const rep = { n: 0 }
    c.agent(byRole({
      leader: simpleLeader("normasked.txt"),
      builder: simpleBuilder("normasked.txt"),
      check: passCheck,
      repair: simpleRepair("normasked.txt", rep),
      judge: () => {
        j++
        if (j === 2) {
          return json({
            passed: false,
            evidence: ["round 2"],
            asked: [{ of: 1, what: "normasked.txt works", there: false, saw: "different round 2 issue", was: 0 }],
            findings: [],
            gone: [],
          })
        }
        return json({
          passed: false,
          evidence: [`round ${j}`],
          asked: [{ of: 1, what: j === 1 ? "normasked.txt works" : "  NORMASKED.TXT   works ", there: false, saw: j === 1 ? "Export Missing" : "  export   missing ", was: 0 }],
          findings: [],
          gone: [],
        })
      },
    }))
    const q = c.post(p, { title: "Asked equal text with was:0", goal: "normasked.txt works" })
    const stuck = await c.waitFor(q.id, x => x.state === "stuck", 45_000)
    need(stuck.round === 3 && j === 3 && rep.n === 2, `Part F expected stuck at round=3 j=3 r=2, saw round=${stuck.round} j=${j} r=${rep.n}.`)
    need(stuck.findings?.length === 2 && stuck.findings[0]!.rounds.join(",") === "1,3" && stuck.findings[0]!.open,
      `Part F expected round 3 repeat to reopen #1, got ${JSON.stringify(stuck.findings)}`)
  }
})
