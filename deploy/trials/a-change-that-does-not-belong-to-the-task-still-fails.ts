/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { Q36_BRIEF, Q36_DONE_MEANS, Q36_LINES, Q36_TITLE } from "../fixtures/follow.ts"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario } from "../trial-kit.ts"

await scenario("a change that does not belong to the task still fails", async c => {
  const p = c.project({ push: "alone" }, {
    "package.json": JSON.stringify({ name: "ichor", dependencies: { "@terrascale/sdk": "./vendor/ts.tgz", react: "^19.0.0", "react-dom": "^19.0.0" } }, null, 2) + "\n",
    "bun.lock": "lock-v1\n",
    "deploy/push.ts": `// check\n${Q36_LINES.pushBefore}\n`,
    "deploy/tests/kinds.ts": `// check\n${Q36_LINES.kindsBefore}\n`,
    "deploy/tests/samples/files/files.json": JSON.stringify(["a", "b", "c", "d", "e", "f", "g"], null, 2) + "\n",
    "src/web/style.css": "button { color: #111; }\n",
  })
  let builderThread = "", judged = 0
  c.agent(byRole({
    leader: json({
      summary: "Add pdfjs-dist and a password-protected PDF sample.",
      hard: 1,
      tasks: [
        { n: 1, title: Q36_TITLE, brief: Q36_BRIEF, role: "builder", done_means: Q36_DONE_MEANS, files: ["package.json", "bun.lock", "deploy/tests/samples/files/locked.pdf", "deploy/tests/samples/files/files.json"], after: [] },
        { n: 2, title: "Add helper note", brief: "Write notes/pdf.txt", role: "builder", done_means: "notes/pdf.txt exists", files: ["notes/pdf.txt"], after: [1] },
      ],
      tests: ["bun run check"],
      ask: false,
    }),
    builder: t => {
      if (t.title.includes("Add helper note")) {
        t.write("notes/pdf.txt", "ok\n")
        t.ship("Write notes/pdf.txt")
        return json({ done: true, summary: "Wrote notes/pdf.txt" })
      }
      if (t.turn === 1) {
        builderThread = t.thread
        t.write("package.json", JSON.stringify({ name: "ichor", dependencies: { "@terrascale/sdk": "./vendor/ts.tgz", "pdfjs-dist": "6.4.299", react: "^19.0.0", "react-dom": "^19.0.0" } }, null, 2) + "\n")
        t.write("bun.lock", "lock-v2-pdfjs\n")
        t.write("deploy/tests/samples/files/locked.pdf", "%PDF-1.4 locked\n")
        t.write("deploy/tests/samples/files/files.json", JSON.stringify(["a", "b", "c", "d", "e", "f", "g", "locked.pdf"], null, 2) + "\n")
        t.write("deploy/push.ts", `// check\n${Q36_LINES.pushAfter}\n`)
        t.write("deploy/tests/kinds.ts", `// check\n${Q36_LINES.kindsAfter}\n`)
        t.write("src/web/style.css", "button { color: #f00; }\n")
        t.ship("Add pdfjs-dist plus unrelated button colour change")
        return json({ done: true, summary: "Added pdfjs-dist" })
      }
      need(t.thread === builderThread && t.turn === 2, `Expected retry in same thread (${builderThread}, turn 2), got ${t.thread} turn ${t.turn}`)
      need(t.message.includes("src/web/style.css"), `Builder must receive the unrelated file problem:\n${t.message}`)
      t.write("src/web/style.css", "button { color: #111; }\n")
      t.ship("Revert unrelated button colour change in src/web/style.css")
      return json({ done: true, summary: "Reverted unrelated style.css change" })
    },
    judge: () => {
      judged++
      return judged === 1
        ? json({ passed: false, evidence: ["git diff"], findings: [{ text: "src/web/style.css: unrelated button colour change (#111 -> #f00) does not belong to the quest", stops: "must", was: 0 }] })
        : json({ passed: true, evidence: ["bun run check passed; style.css unchanged"], problems: [] })
    },
  }))

  const q = c.post(p, { title: Q36_TITLE, goal: Q36_DONE_MEANS })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(judged === 2 && done.round === 2, `Expected a second round, got ${done.round}.`)
  need(done.events?.some(e => e.what === "back" && e.cause === "fault" && e.why?.includes("src/web/style.css")), "Expected the Angel to send it back over src/web/style.css.")
  need(c.mainFile(p, "src/web/style.css") === "button { color: #111; }\n",
    `Unrelated colour change must not reach main: ${c.mainFile(p, "src/web/style.css")}`)
  need(c.mainFile(p, "deploy/push.ts").includes("pdfjs-dist"), "Required deploy/push.ts update must still reach main.")
})
