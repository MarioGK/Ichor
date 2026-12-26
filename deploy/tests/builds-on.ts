import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-builds-on-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => rmSync(home, { recursive: true, force: true }))

const { act, buildsOnNumbers } = await import("../../src/quests.ts")
const { get, save } = await import("../../src/store.ts")

const failures: string[] = []
let cases = 0
function checkParse(goal: string, want: number[], title = "Follow-up", words: string[] = [], n = 20, whole = 0) {
  cases++
  const wish = { n, title, goal, words, whole }
  const got = buildsOnNumbers(wish)
  if (got.length !== want.length || got.some((v, i) => v !== want[i])) {
    failures.push(`${JSON.stringify(wish)} expected [${want}], got [${got}]`)
  }
}

// Keep the open-quest trial's language controls here for the fast before/after run.
checkParse("Build on quests 1 and 2", [1, 2])
checkParse("Build on quest 1 and quest 2", [1, 2])
checkParse("Build on quests 1, 2, and 3", [1, 2, 3])
checkParse("Build on the quest 1", [1])
checkParse("builds upon quest 1", [1])
checkParse("Build on the work of quest 1", [1])
checkParse("depends on quest 1", [1])
checkParse("depends upon quests 1 and 2", [1, 2])
checkParse("build on #1", [1])
checkParse("build on #1 and #2", [1, 2])
checkParse("com base na quest 1", [1])
checkParse("com base nas quests 1 e 2", [1, 2])
checkParse("com base na quest 1 e na quest 2", [1, 2])
checkParse("construir sobre a quest 1", [1])
checkParse("construir sobre as quests 1 e 2", [1, 2])
checkParse("constrói sobre o trabalho da quest 1", [1])
checkParse("a partir da quest 1", [1])
checkParse("a partir das quests 1 e 2", [1, 2])
checkParse("depende da quest 1", [1])
checkParse("depende das quests 1 e 2", [1, 2])
checkParse("em cima das quests 1 e 2", [1, 2])
checkParse("baseado nas quests 1 e 2", [1, 2])
checkParse("com base na #1", [1])
checkParse("a partir da #1", [1])
checkParse("construir sobre a #1", [1])
// Plain mentions and non-quest references must NOT wait.
checkParse("quest 1 got stuck", [])
checkParse("Seen today: quest 1 started when quest 2 got stuck", [])
checkParse("nota sobre a quest 1: ela travou", [])
checkParse("based on issue #1, update the docs", [])
checkParse("depends on PR #1 and task #2", [])
checkParse("depends on the network, and quest 1 got stuck", [])
checkParse("depends on whether quest 1 got stuck", [])
checkParse("build on 2 columns and 3 rows", [])
checkParse("quest 1 got stuck", [], "Build on mobile")

checkParse("Do not build on quest 1", [])
checkParse("não construir sobre a quest 1", [])
checkParse("'Comes after quest 11'", [])
checkParse("A partir de agora mostre a quest 5", [])
checkParse("works based on what I saw in quest 5", [])
checkParse("after quest 3 is done", [3])
checkParse("wait for quest 3", [3])
checkParse("depois da quest 3", [3])
checkParse("usa a quest 3 como base", [3])
checkParse("usa a quest 3 como exemplo", [])
checkParse("build on Quest number 3", [3])
checkParse("build on quest\n3", [3])
checkParse("depends on quests 3-5", [3, 4, 5])

checkParse("Do not build on quest 1 but build on quest 2", [2])
checkParse("Build on quest 2, but do not build on quest 1", [2])
checkParse("Não construir em cima da quest 1, mas depende da quest 2", [2])
checkParse("Depende da quest 2 e não vem depois da quest 1", [2])
checkParse("Don't build on top of quest 1. Don’t wait for quest 2", [])
checkParse("Doesn't come after quest 1 and isn't based on quest 2", [])
checkParse("Não usa a quest 3 como base", [])
checkParse("It's built off of quest 4 and that's fine", [4])
checkParse("It’s based upon the work from quest 4 and it’s ready", [4])
for (const [open, close] of [["'", "'"], ['"', '"'], ["‘", "’"], ["“", "”"]]) {
  const example = `${open}Comes after quest 11${close}`
  checkParse(`${example}, wait for quest 2`, [2])
  checkParse(`Wait for quest 2, then print ${example}`, [2])
}
checkParse("Build on 'example' quest 1", [])
checkParse("Depends on completing #3", [3])
checkParse("Build on the work of #3 and #4", [3, 4])
checkParse("following up on quest#4 + quest 1 & #3", [1, 3, 4])
checkParse("baseia-se no trabalho da quest 4", [4])
checkParse("partindo da quest 3, vem após a quest 4", [3, 4])
checkParse("Read origin/ichor/q3 and ICHOR/Q12.", [3, 12])
checkParse("xichor/q1 ichor/q2-task ichor/q3a ichor/q4_5 ichor/q36 ichor/q5-7", [])
checkParse("3", [], "Build on quest", ["wait for quest", "4"])
checkParse("quest 3", [], "Build on", ["depends on", "#4"])
checkParse("depends on quest", [], "", ["5"])
checkParse("wait for quest 4", [1, 2, 3, 4], "Build on quest 1", ["depende da quest 2", "build on quest\r\n3"])

checkParse("Build on the changes from quest 3", [3])
checkParse("Depende da API da quest 3", [3])
// Exercise the saved priority marks through the same action as "This one first".
save("project", {
  id: "p", name: "Project", url: "https://example.invalid/p.git", branch: "main", rule: "any", servers: [], push: "alone",
  models: { god: "m/g:low", leader: "m/l:low", party: "m/p:low", judge: "m/j:low", helper: "m/h:low" },
})
function post(n: number, goal = "") {
  return save("quest", { id: `q${n}`, n, project: "p", title: "Follow-up", goal, state: "posted", round: 1, at: n })
}
const sources = [2, 3, 4, 5].map(n => post(n))
let next = 20
function checkPriority(goal: string, want: number[]) {
  checkParse(goal, want)
  const target = post(next++, goal)
  act(target, "first")
  const moved = get("quest", target.id)?.first?.with
  const linked = sources.filter(q => get("quest", q.id)?.firstFor === target.n).map(q => q.n)
  cases++
  if (moved?.join() !== want.join() || linked.join() !== want.join()) {
    failures.push(`Priority for ${goal} expected [${want}], got first.with [${moved}] and firstFor on [${linked}]`)
  }
}
checkPriority("Depends on both quest 3 and quest 4", [3, 4])
for (const goal of [
  "Depends on phase 2 of quest 3",
  "Depende da fase 2 da quest 3",
  "Build on phase 2 of #3",
  "Com base na fase 2 da #3",
  "Build on the team's work from quest 3",
  "Depends on the team’s API from quest 3",
  "Depends on merging quest 3",
  "Depende de entregar a quest 3",
  "Build on the API added by quest 3",
  "Depends on changes made by quest 3",
  "Depends on completing quest 3",
  "Depende de terminar a quest 3",
  "Depende da API criada na quest 3",
  "Depends on the output of quest 3",
  "Build on the schema from quest 3",
  "Depende do resultado da quest 3",
  "Depende do banco da quest 3",
  "Build on the database migration from quest 3",
  "Depende do banco de dados da quest 3",
  "Depends on phase 2 of quest 3",
  "Depende da fase 2 da quest 3",
  "Depends on API and UI from quest 3",
  "Depende da API e UI da quest 3",
]) checkPriority(goal, [3])
checkPriority("Depends on phase 2, then mention quest 3", [])
checkPriority("Não depende da fase 2 da quest 3, mas depende da fase 1 da quest 4", [4])
checkPriority("Depends on phase 4 and phase 5 of quest 3", [3])
checkPriority("Não depende da API e UI da quest 3, mas depende da fase 2 da quest 4", [4])
checkPriority("Depends on phase 2 and show quest 3", [])
checkPriority("Depende da fase 2 e mostre a quest 3", [])
checkPriority("Depends on merging quest 3 and quest 4, then mention quest 5", [3, 4])
checkPriority("Do not depend on merging quest 3 or build on changes made by quest 4", [])
checkPriority("Depende da rede e agora mostre a quest 3", [])
checkPriority("Depends on changes made when quest 3 stalled", [])
checkPriority("Do not build on quest 3 or wait for quest 4, but depend on quest 5", [5])
checkPriority("Não depende da quest 3 nem vem depois da quest 4. Depende da quest 5", [5])
checkPriority("Don't wait for quest 3 or build on quest 4 or depend on quest 5", [])
checkPriority("Depends on quests 3-5...", [3, 4, 5])
checkParse("Depends on quests 3-5.2... and 6-7..8", [])
checkParse("Depends on the authentication contract from quests 3-5", [3, 4, 5])
checkParse("Não depende do banco da quest 3, mas depende do relatório da quest 4", [4])
checkParse("Based on what we read in quest 3", [])
checkParse("Com base no que vimos da quest 3", [])
checkParse("Depende da API que vi na quest 3", [])
checkParse("Build on the changes I saw in quest 3", [])
checkParse("Build on quest 3 - update docs", [3])
checkParse("Build on quest 3 – update docs", [3])
checkParse("Build on quests 3 - 5 – update docs", [3, 4, 5])
checkParse("Build on quests 3 - 5x, 7 – 9.5, 11 - -12 and 14", [14])
checkParse('Use branch "origin/ichor/q3"', [3])
checkParse('Print “after quest 1” and use “ichor/q2” or "ichor/q3-task"', [2])
checkParse("", [], "", ["Build on quest 4"], 20, 1)
checkParse("wait for quest 2", [2, 5], "", ["Use ichor/q4", "Build on quest 5"], 20, 1)

checkParse("quests 3-5 and #6-8", [])
checkParse("depends on quests 7, 3-5, #4, 1-2 and quest 9", [1, 2, 3, 4, 5, 7, 9])
checkParse("depends on #3-#5 and #7", [3, 4, 5, 7])
checkParse("Build on #1 and 2 columns", [1])
checkParse("depende das quests 3 - 5 e 8–9.", [3, 4, 5, 8, 9])
checkParse("depends on quests 0, 1, 1, 20 and 21", [1])
checkParse("depends on quests 18-22", [18, 19])
checkParse("depends on quests 3-102", Array.from({ length: 100 }, (_, i) => i + 3), "", [], 103)
checkParse("depends on quests 3-103, 7", [7])
checkParse("depends on quests 9-3 and 4", [4])
checkParse("depends on quests 3-, 5--6, 7-8-9, 10-x, 11-12.5 and 13", [13])
checkParse("depends on quests -2, 3- and 6", [6])
checkParse("depends on quests 3.5, 6a and 9", [9])
checkParse("depends on quests 3-999999999999999999999999 and 6", [6])
checkParse("depends on quests 9007199254740991-9007199254740992, 7", [7], "", [], 1e20)
checkParse("build on quest 9007199254740992 and ichor/q9007199254740992", [], "", [], 1e20)
checkParse("depends on quests 3-" + "9".repeat(400) + ". Wait for quest 8", [8])

if (failures.length) throw new Error(`${failures.length} of ${cases} wishes failed:\n${failures.join("\n")}`)
console.log(`${cases} wishes returned exactly the expected quest numbers.`)
