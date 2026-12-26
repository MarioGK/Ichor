/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, scenario, passCheck } from "../trial-kit.ts"

await scenario("plain sentences and sigil of a quest", async c => {
  // (a) All fields: gets, valid sigil, task plain, must finding with plain, missing wish with plain, later finding with plain.
  {
    const p = c.project({ push: "alone" })
    const mustText = "src/greet.ts:12 returns 'helo' instead of 'hello'"
    const mustPlain = "The greeting has a spelling mistake."
    const wishPlain = "The greeting is missing its polite sign-off."
    const laterText = "Typo: greet.txt has an extra trailing space in formatGreet()"
    const laterPlain = "The greeting formatting has a tiny stray space."
    let repairPrompt = ""

    c.agent(byRole({
      leader: json({
        summary: "Create greet.txt with hello and a sign-off.",
        gets: "You see a polite hello greeting on the main page.",
        sigil: { subject: "scroll", act: "forge", ground: "tile" },
        hard: 1,
        tasks: [{
          n: 1,
          title: "Write greeting",
          plain: "Write the greeting message shown to visitors.",
          brief: "Create greet.txt with hello and a sign-off.",
          role: "builder",
          done_means: "greet.txt has hello and sign-off",
          files: ["greet.txt"],
          after: [],
        }],
        tests: ["greet.txt says hello"],
        ask: false,
      }),
      builder: t => {
        t.write("greet.txt", "helo\n")
        t.ship("Write greet.txt")
        return json({ done: true, summary: "Wrote greet.txt." })
      },
      check: passCheck,
      judge: [
        json({
          passed: false,
          evidence: ["greet.txt says helo and has no sign-off"],
          asked: [
            { of: 1, what: "greet.txt says hello", there: true, saw: "greet.txt exists" },
            { of: 2, what: "Keep a polite sign-off", there: false, saw: "no sign-off in greet.txt", was: 0, plain: wishPlain },
          ],
          findings: [
            { text: mustText, plain: mustPlain, stops: "must", was: 0 },
            { text: laterText, plain: laterPlain, stops: "later", was: 0 },
          ],
          gone: [],
        }),
        json({
          passed: true,
          built: "Added the hello greeting with a polite sign-off.",
          evidence: ["greet.txt says hello and cheers"],
          asked: [
            { of: 1, what: "greet.txt says hello", there: true, saw: "hello present" },
            { of: 2, what: "Keep a polite sign-off", there: true, saw: "cheers present" },
          ],
          findings: [],
          gone: [],
        }),
      ],
      repair: t => {
        repairPrompt = t.message
        t.write("greet.txt", "hello\ncheers\n")
        t.ship("Fix greeting and add sign-off")
        return json({ done: true, summary: "Fixed greeting and added sign-off." })
      },
    }))

    const q = c.post(p, { title: "Greeting message", goal: "greet.txt says hello", words: ["Keep a polite sign-off"] })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    const tasks = c.tasks(q.id)
    need(done.plan?.gets === "You see a polite hello greeting on the main page.", `Expected plan.gets, got ${JSON.stringify(done.plan)}`)
    need(
      done.plan?.sigil?.subject === "scroll"
      && done.plan.sigil.act === "forge"
      && done.plan.sigil.ground === "tile"
      && Object.keys(done.plan.sigil).length === 3,
      `Expected valid plan.sigil, got ${JSON.stringify(done.plan?.sigil)}`,
    )
    need(tasks[0]?.plain === "Write the greeting message shown to visitors.", `Expected task plain, got ${JSON.stringify(tasks[0]?.plain)}`)
    const fMust = done.findings?.find(f => f.text === mustText)
    const fWish = done.findings?.find(f => f.wishes?.includes(2))
    const fLater = done.findings?.find(f => f.text === laterText)
    need(fMust?.plain === mustPlain, `Expected must finding plain, got ${JSON.stringify(fMust)}`)
    need(fWish?.plain === wishPlain, `Expected missing-wish finding plain, got ${JSON.stringify(fWish)}`)
    need(fLater?.plain === laterPlain && fLater.weight === "later" && fLater.open, `Expected later finding plain, got ${JSON.stringify(fLater)}`)
    const repairTask = tasks.find(t => t.role === "repair")
    need(repairTask && repairTask.brief.includes(mustText) && !repairTask.brief.includes(mustPlain),
      `Repair brief must have exact finding text and not plain: ${JSON.stringify(repairTask?.brief)}`)
    need(!repairTask.brief.includes(wishPlain) && !repairPrompt.includes(mustPlain) && !repairPrompt.includes(wishPlain),
      `Repair prompt must not carry finding plain:\n${repairPrompt}`)
  }

  // (b) None of the fields: keys gets, sigil and plain do not exist anywhere on the stored quest, findings or task.
  {
    const p = c.project({ push: "alone" })
    c.agent(byRole({
      leader: json({
        summary: "Write bare.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write bare.txt", brief: "Write bare.txt", role: "builder", done_means: "bare.txt exists", files: ["bare.txt"], after: [] }],
        tests: ["bare.txt exists"],
        ask: false,
      }),
      builder: t => {
        t.write("bare.txt", "v1\n")
        t.ship("Write bare.txt")
        return json({ done: true, summary: "Wrote bare.txt." })
      },
      check: passCheck,
      judge: [
        json({
          passed: false,
          evidence: ["bare.txt needs v2"],
          asked: [
            { of: 1, what: "bare.txt says v2", there: false, saw: "says v1", was: 0 },
          ],
          findings: [
            { text: "bare.txt says v1 instead of v2", stops: "must", was: 0 },
            { text: "Header wording in bare.txt could be clearer", stops: "later", was: 0 },
          ],
          gone: [],
        }),
        json({
          passed: true,
          evidence: ["bare.txt says v2"],
          asked: [{ of: 1, what: "bare.txt says v2", there: true, saw: "v2" }],
          findings: [],
          gone: [],
        }),
      ],
      repair: t => {
        t.write("bare.txt", "v2\n")
        t.ship("Update bare.txt")
        return json({ done: true, summary: "Updated bare.txt." })
      },
    }))

    const q = c.post(p, { title: "Bare quest", goal: "bare.txt says v2" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    const tasks = c.tasks(q.id)
    need(done.plan && !("gets" in done.plan) && !("sigil" in done.plan), `Keys gets and sigil must be absent: ${JSON.stringify(done.plan)}`)
    need(tasks[0] && !("plain" in tasks[0]), `Task plain must be absent: ${JSON.stringify(tasks[0])}`)
    need((done.findings?.length ?? 0) >= 2 && done.findings!.every(f => !("plain" in f)),
      `Finding plain must be absent on all findings: ${JSON.stringify(done.findings)}`)
  }

  // (c) Nonsense: invalid gets, 300-char task plain, invalid sigils (loop + whole quest), finding plain as array/object/long.
  {
    for (const badSigil of [
      { subject: "unknown-thing", act: "forge", ground: "tile" },
      { subject: 123, act: "forge", ground: "tile" },
      "scroll",
      null,
    ]) {
      need(quests.readSigil(badSigil) === undefined, `readSigil must drop nonsense ${JSON.stringify(badSigil)}`)
    }

    const p = c.project({ push: "alone" })
    let leaderTurns = 0
    const longTaskPlain = "word ".repeat(60) // 300 chars
    const longFindingPlain = "detail ".repeat(45) // 315 chars
    c.agent(byRole({
      leader: () => {
        leaderTurns++
        return json({
          summary: "Write wild.txt.",
          gets: { bad: 123 },
          sigil: { subject: "not-in-catalogue", act: "forge", ground: "tile" },
          hard: 1,
          tasks: [{
            n: 1,
            title: "Write wild.txt",
            plain: longTaskPlain,
            brief: "Write wild.txt",
            role: "builder",
            done_means: "wild.txt exists",
            files: ["wild.txt"],
            after: [],
          }],
          tests: ["wild.txt exists"],
          ask: false,
        })
      },
      builder: t => {
        t.write("wild.txt", "v1\n")
        t.ship("Write wild.txt")
        return json({ done: true, summary: "Wrote wild.txt." })
      },
      check: passCheck,
      judge: [
        json({
          passed: false,
          evidence: ["wild.txt needs v2"],
          asked: [
            { of: 1, what: "wild.txt says v2", there: false, saw: "still v1", was: 0, plain: ["bad", "array"] },
          ],
          findings: [
            { text: "wild.txt has v1 in writeWild()", plain: ["not", "text"], stops: "must", was: 0 },
            { text: "wild.txt wording nit", plain: longFindingPlain, stops: "later", was: 0 },
          ],
          gone: [],
        }),
        json({
          passed: true,
          evidence: ["wild.txt says v2"],
          asked: [{ of: 1, what: "wild.txt says v2", there: true, saw: "v2" }],
          findings: [],
          gone: [],
        }),
      ],
      repair: t => {
        t.write("wild.txt", "v2\n")
        t.ship("Fix wild.txt")
        return json({ done: true, summary: "Fixed wild.txt." })
      },
    }))

    const q = c.post(p, { title: "Nonsense fields", goal: "wild.txt says v2" })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    const tasks = c.tasks(q.id)
    need(leaderTurns === 1, `Nonsense fields must need exactly 1 Leader turn, saw ${leaderTurns}`)
    need(done.plan && !("gets" in done.plan) && !("sigil" in done.plan), `Invalid gets and sigil must not be stored: ${JSON.stringify(done.plan)}`)
    need(typeof tasks[0]?.plain === "string" && tasks[0].plain.length > 0 && tasks[0].plain.length <= 90,
      `300-char task plain must be cut to <= 90 chars: ${JSON.stringify(tasks[0]?.plain)}`)
    const fMust = done.findings?.find(f => f.text === "wild.txt has v1 in writeWild()")
    const fLater = done.findings?.find(f => f.text === "wild.txt wording nit")
    need(fMust && !("plain" in fMust), `Array finding plain must not be stored: ${JSON.stringify(fMust)}`)
    need(fLater && typeof fLater.plain === "string" && fLater.plain.length > 0 && fLater.plain.length <= 90,
      `Long finding plain must be cut to <= 90 chars: ${JSON.stringify(fLater)}`)
  }
})
