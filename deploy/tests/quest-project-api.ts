/** Exercise the bearer routes against isolated storage with colliding quest numbers. */
import { deepStrictEqual, equal, match } from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import type { Quest } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"
import { started } from "../pace.ts"
import { freePort } from "../side.ts"

const home = mkdtempSync("/tmp/ichor-quest-project-"), port = freePort(), url = `http://127.0.0.1:${port}`
const ts = fakeTs()
let app: ReturnType<typeof Bun.spawn> | undefined
try {
  const at = Date.now()
  const models = { god: "a/b:low", leader: "a/b:low", party: "a/b:low", judge: "a/b:low", helper: "a/b:low" }
  for (const [id, name] of [["harbor", "Harbor"], ["quarry", "Quarry"], ["old", "Shared"], ["other", "Shared"], ["shadow", "harbor"]] as const) {
    ts.seed("project", { id, name, url: `https://example.invalid/${id}.git`, branch: "main", rule: "any", servers: [], push: "alone", models,
      ...(id === "old" && { archived: at }) })
  }
  const quests = [
    ["pier", "harbor", 1], ["stone", "quarry", 1], ["unique", "harbor", 2],
    ["recent", "harbor", 3], ["past", "old", 3],
    ["7", "quarry", 4], ["seven", "harbor", 7],
    ["one", "other", 8], ["two", "other", 8],
  ] as const
  for (const [id, project, n] of quests)
    ts.seed("quest", { id, project, n, title: id, goal: id, state: "asking", round: 1, at })

  app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: `${import.meta.dir}/../..`, stdout: "ignore", stderr: "inherit",
    env: { ...ts.env, PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1", ICHOR_ORIGIN: url, ICHOR_OWNER: "owner@example.invalid", ICHOR_EMPTY: "1" },
  })
  await started(`${url}/health`, app.exited)
  const authorization = `Bearer ${readFileSync(`${home}/key`, "utf8").trim()}`
  const request = (ref: string, action?: object, headers: Record<string, string> = { authorization }) =>
    fetch(`${url}/api/quest/${ref}`, { headers, ...(action && { method: "POST", body: JSON.stringify(action) }) })
  async function quest(ref: string, action?: object) {
    const r = await request(ref, action)
    equal(r.status, 200, ref)
    return await r.json() as Quest & { say: unknown; eta?: unknown }
  }
  const snapshot = () => Promise.all(quests.map(async ([id, project, n]) => {
    const q = await quest(id)
    deepStrictEqual([q.id, q.project, q.n], [id, project, n])
    const { say, eta, ...record } = q // Exclude time-dependent presentation fields.
    return record
  }))
  const before = await snapshot()
  const pause = { what: "pause" }
  for (const action of [undefined, pause]) {
    equal((await request("1", action, {})).status, 401)
    equal((await request("1", action, { authorization, origin: "https://elsewhere.invalid" })).status, 403)
    for (const [ref, status] of [
      ["1", 409], ["3", 409], ["8?project=other", 409], ["past?project=Shared", 409],
      ["pier?project=Quarry", 404], ["7?project=harbor", 404], ["2?project=quarry", 404], ["absent", 404],
      ["2?project=unknown", 404], ["2?project=HARBOR", 404], ["2?project=", 400],
      ["2?project=harbor&project=harbor", 400], ["1?project=harbor&project=quarry", 400],
    ] as const) {
      const r = await request(ref, action)
      equal(r.status, status, ref)
      const { wrong } = await r.json() as { wrong: string }
      if (status === 409) match(wrong, /project/i)
      if (["pier?project=Quarry", "7?project=harbor", "absent"].includes(ref)) equal(wrong, "Nothing here.")
    }
  }
  for (const what of ["answer", "landed"]) {
    equal((await request("1", { what })).status, 409)
    equal((await request("stone?project=Harbor", { what })).status, 404)
  }
  deepStrictEqual(await snapshot(), before)

  equal((await quest("1?project=harbor")).id, "pier")
  equal((await quest("1?project=Quarry")).id, "stone")
  equal((await quest("3?project=old")).id, "past")
  equal((await quest("stone?project=quarry")).id, "stone")
  equal((await quest("2")).id, "unique")
  equal((await quest("2", pause)).state, "paused")
  equal((await quest("unique", { what: "resume" })).state, "asking")
  equal((await quest("unique?project=Harbor", pause)).state, "paused")

  const [pier, stone] = await Promise.all([
    quest("1?project=Harbor", { what: "change", text: "Paint the pier" }),
    quest("1?project=quarry", { what: "change", text: "Cut the stone" }),
  ])
  deepStrictEqual([pier.id, stone.id], ["pier", "stone"])
  deepStrictEqual((await quest("pier")).words, ["Paint the pier"])
  deepStrictEqual((await quest("stone")).words, ["Cut the stone"])
  equal((await quest("unique")).state, "paused")
  console.log("Rejected ambiguous and mismatched quest requests without changes. Harbor Q1 and Quarry Q1 kept separate edits.")
} finally {
  app?.kill()
  await app?.exited
  await ts.close()
  rmSync(home, { recursive: true, force: true })
}
