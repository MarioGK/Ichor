import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("parallel file order lets two disjoint builders start before the builder touching both", async c => {
  const p = c.project({ push: "alone" }, { "a.txt": "start\n", "b.txt": "start\n" })
  const files = [["a.txt"], ["a.txt", "b.txt"], ["b.txt"]]
  const started = new Set<string>()
  const both = Promise.withResolvers<void>()
  c.agent(byRole({
    leader: json({
      summary: "Update each file and add the shared line.",
      tasks: files.map((paths, i) => ({
        n: i + 1, title: paths.length === 2 ? "Shared edit" : "Edit " + paths[0],
        brief: "Update " + paths.join(" and "), role: "builder", files: paths, after: [],
        proof: paths.map(file => ({ run: `grep -qx ${paths.length === 2 ? "shared" : "edited"} ${file}`, before: true })),
      })),
      ask: false,
    }),
    builder: async t => {
      if (t.title.includes("Shared edit")) {
        for (const file of files[1]!) {
          need(t.git("show", "HEAD:" + file) === "edited\n", "Missing earlier change in " + file)
          t.write(file, "edited\nshared\n")
        }
      } else {
        const file = t.title.includes("a.txt") ? "a.txt" : "b.txt"
        started.add(file)
        if (started.size === 2) both.resolve()
        await Promise.race([both.promise, Bun.sleep(5000)])
        need(started.size === 2, "Disjoint builders did not run together")
        t.write(file, "edited\n")
      }
      t.ship("Update files")
      return json({ done: true, summary: "Updated files" })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["Both edits delivered."], problems: [] }),
  }))
  const q = c.post(p, { title: "Two shared files", goal: "Add both lines to each file" })
  await c.waitFor(q.id, x => x.state === "delivered")
  for (const file of files[1]!) need(c.mainFile(p, file) === "edited\nshared\n", "Lost edits to " + file)
  console.log(JSON.stringify(c.tasks(q.id).map(t => ({ task: t.n, after: t.after, state: t.state }))))
})
