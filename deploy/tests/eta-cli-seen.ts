/** Run the real CLI, preloading this file in each child to replace only its transport. */
import assert from "node:assert/strict"
import { writeSync } from "node:fs"

const project = { id: "north+east", name: "North" }
const eta = {
  known: true, text: "Live in about 20 min, at most 25 min", short: "about 20 min",
  longer: "Takes longer: a new plan was needed",
  presentation: { quest: "stable", middleMin: 20, upperMin: 25 },
}
const q = {
  id: "stable", project: project.id, n: 7, title: "Road", state: "working", tasks: [],
  say: { group: "run", now: "Building", next: "Check", you: "Wait" }, eta,
}
const unknown = { ...q, id: "early", n: 8, eta: { known: false, text: "Too early to say" } }
const asking = { ...q, state: "asking", eta: {
  known: true, text: "Live about 15 min after your Go", presentation: { quest: q.id, middleMin: 15 },
} }
const state = {
  version: "123456789abc", servers: [], projects: [project, { id: "old", name: "Old", archived: true }],
  quests: [q, unknown, { ...q, n: 9, id: "second", eta: {
    known: true, text: "Live in at most 5 min", presentation: { quest: "second", upperMin: 5 },
  } }, ...["delivered", "stopped"].map(state => ({ ...q, state })), { ...q, project: "old" }],
}
const scope = "?project=north%2Beast"
const mode = process.env.ICHOR_ETA_CLI_FIXTURE
if (mode) {
  let poll = 0
  Object.defineProperty(globalThis, "fetch", { value: async (url: string, init: RequestInit) => {
    const path = url.replace("https://cli.invalid", "")
    if (path === "/api/state") return Response.json(state)
    if (path === "/api/say") return Response.json({ id: "m" })
    if (path === "/api/message/m") return Response.json({ note: "done", became: { quest: q.id } })
    if (path.startsWith("/api/quest/")) {
      if (mode === "watch") return Response.json([q, q, { ...q, eta: unknown.eta }, asking][poll++] ?? asking)
      if (mode === "failed") return Response.json(asking)
      return Response.json(mode === "unknown" ? unknown : q)
    }
    const headers = new Headers(init.headers)
    // Delay recording until the response so a premature process.exit loses the evidence.
    if (mode !== "state") await Bun.sleep(10)
    writeSync(2, JSON.stringify({
      path, method: init.method, auth: headers.get("authorization"), cli: headers.get("X-Ichor-CLI"),
      type: headers.get("content-type"), bounded: !!init.signal, body: JSON.parse(String(init.body)),
    }) + "\n")
    if (mode === "failed") throw new Error("offline")
    return new Response(null, { status: mode === "refused" ? 403 : 204 })
  } })
} else {
  const seen = (quest: string, text: string, query = "") => ({
    path: "/api/eta/seen" + query, method: "POST", auth: "Bearer fixture", cli: "1",
    type: "application/json", bounded: true, body: { quest, form: "full", text },
  })
  async function run(mode: string, args: string[], code: number, expected: ReturnType<typeof seen>[]) {
    const child = Bun.spawn([process.execPath, "--preload", import.meta.path, import.meta.dir + "/../ichor.ts", ...args], {
      env: { ICHOR_URL: "https://cli.invalid", ICHOR_KEY: "fixture", ICHOR_ETA_CLI_FIXTURE: mode },
      stdout: "pipe", stderr: "pipe",
    })
    const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    assert.equal(exit, code, out + err)
    assert.deepEqual(err.trim().split("\n").filter(Boolean).map(line => JSON.parse(line)), expected, mode)
    return out
  }
  const row = (n: number, text: string) =>
    `  Q${n} working: Road\n    Now: Building\n    Next: Check\n    You: Wait\n    ETA: ${text}\n`
  const full = `${eta.text} (${eta.longer})`
  assert.equal(await run("state", ["state"], 0, [seen(q.id, eta.text), seen("second", "Live in at most 5 min")]),
    "Ichor 123456789\nNorth\n" + row(7, full) + row(8, unknown.eta.text) + row(9, "Live in at most 5 min") + "Old (archived)\n")
  const selected = ["--project", "North", "Q7"]
  assert.equal(await run("quest", ["quest", ...selected], 0, [seen(q.id, eta.text, scope)]), JSON.stringify(q, null, 2) + "\n")
  assert.equal(await run("refused", ["quest", "7"], 0, [seen(q.id, eta.text)]), JSON.stringify(q, null, 2) + "\n")
  assert.equal(await run("unknown", ["quest", "8"], 0, []), JSON.stringify(unknown, null, 2) + "\n")
  const snapshot = (n: number, state: string, text: string) =>
    `Q${n} ${state}: Road\n  Now: Building\n  Next: Check\n  You: Wait\n  ETA: ${text}\n`
  const withoutTime = (out: string) => out.replace(/^\d\d:\d\d:\d\d /gm, "")
  const last = snapshot(7, "asking", asking.eta.text)
  assert.equal(withoutTime(await run("watch", ["watch", ...selected], 3,
    [seen(q.id, eta.text, scope), seen(q.id, asking.eta.text, scope)])),
    snapshot(7, "working", full) + snapshot(7, "working", unknown.eta.text) + last)
  assert.equal(withoutTime(await run("failed", ["watch", "7"], 3, [seen(q.id, asking.eta.text)])), last)
  assert.equal(await run("say", ["say", "North", "Hello"], 0, []), "message m\ndone\nQ7 working: Road\n")
  assert.equal(await run("landed", ["landed", ...selected, "abc1234"], 0, []), "Q7 working: Road\n")
  console.log("CLI acknowledges only printed full ETAs across state, quest and changed watch output")
}
