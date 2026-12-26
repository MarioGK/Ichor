/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, t3, scenario, passCheck, TINY_PNG } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("judge pictures are kept up to 8 total and finish cleans parked refs and -parked branches", async c => {
  const p = c.project({ push: "alone" })
  const mkShot = (name: string) => {
    const path = `${root}/ichor/shots/${name}.png`
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, TINY_PNG)
    return path
  }
  let judgeSawShotHint = false, judgeThread = ""
  c.agent(byRole({
    leader: json({
      summary: "Two visual tasks.",
      hard: 1,
      tasks: [
        { n: 1, title: "Visual one", brief: "Write v1.txt", role: "builder", done_means: "v1.txt exists", files: ["v1.txt"], after: [] },
        { n: 2, title: "Visual two", brief: "Write v2.txt", role: "builder", done_means: "v2.txt exists", files: ["v2.txt"], after: [1] },
      ],
      tests: ["v1.txt and v2.txt exist"],
      ask: false,
    }),
    builder: t => {
      const idx = t.title.includes("one") ? 1 : 2
      t.write(`v${idx}.txt`, `v${idx}\n`)
      t.ship(`Add v${idx}`)
      return json({
        done: true,
        summary: `Built visual ${idx}`,
        checks: [{ what: `cat v${idx}.txt`, passed: true, saw: `v${idx}` }],
        shots: [
          { file: mkShot(`b${idx}-a`), what: `Builder ${idx} shot A` },
          { file: mkShot(`b${idx}-b`), what: `Builder ${idx} shot B` },
          { file: mkShot(`b${idx}-c`), what: `Builder ${idx} shot C` },
        ],
      })
    },
    check: passCheck,
    judge: t => {
      judgeSawShotHint = t.message.includes("$HOME/ichor/shots/") && t.message.includes('"shots"')
      judgeThread = t.thread
      // Seed a parked ref and a -parked branch on origin to verify finish() removes both.
      const head = t.git("rev-parse", "HEAD").trim()
      t.git("push", "-q", "origin", `${head}:${t3.parkedRef({ thread: t.thread })}`)
      t.git("push", "-q", "origin", `${head}:refs/heads/ichor/q${q.n}-1-extra-parked`)
      return json({
        passed: true,
        evidence: ["v1.txt and v2.txt verified visually"],
        problems: [],
        shots: [
          { file: "/etc/passwd", what: "Invalid shot must not block" },
          { file: mkShot("judge-1"), what: "Judge shot 1" },
          { file: mkShot("judge-2"), what: "Judge shot 2" },
          { file: mkShot("judge-3"), what: "Judge shot 3" },
          { file: mkShot("judge-4"), what: "Judge shot 4 (over cap of 8)" },
          { file: mkShot("judge-5"), what: "Judge shot 5 (over cap of 8)" },
        ],
      })
    },
  }))

  const q = c.post(p, { title: "Judge pictures and parked cleanup", goal: "Visual check with shots" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(judgeSawShotHint, "prompts.judge must mention $HOME/ichor/shots/ and shots.")
  need(done.shots && done.shots.length === 8, `Expected exactly 8 shots total (5 builder + 3 judge), got ${done.shots?.length}.`)
  const byBuilder = done.shots.filter(s => s.by === "builder")
  const byJudge = done.shots.filter(s => s.by === "judge")
  need(byBuilder.length === 5 && byJudge.length === 3, `Expected 5 builder and 3 judge shots, got ${byBuilder.length} and ${byJudge.length}.`)
  need(byJudge.every(s => s.n === undefined && s.what.startsWith("Judge shot ") && c.store.get("media", s.id)?.type === "image/png"), `Unexpected judge shots: ${JSON.stringify(byJudge)}`)

  const leftoverParked = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", t3.parkedRef({ thread: judgeThread }), `refs/heads/ichor/q${q.n}-*-parked`]).trim()
  need(!leftoverParked, `Expected parked refs and -parked branches to be removed by finish(), still found: ${leftoverParked}`)
})
