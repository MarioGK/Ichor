import { markFirstPlan } from "../../src/first.ts"
import { buildsOnNumbers } from "../../src/quests.ts"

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
for (const goal of [
  "Depends on the output of quest 3",
  "Build on the schema from quest 3",
  "Depende do resultado da quest 3",
  "Depende do banco da quest 3",
  "Build on the database migration from quest 3",
  "Depende do banco de dados da quest 3",
]) {
  checkParse(goal, [3])
  const posted = { project: "p", state: "posted" } as const
  const { updates } = markFirstPlan("target", [
    { ...posted, id: "source", n: 3 },
    { ...posted, id: "target", n: 4, goal },
  ], 1)
  cases++
  if (updates.find(q => q.id === "target")?.first?.with.join() !== "3"
    || updates.find(q => q.id === "source")?.firstFor !== 4) {
    failures.push(`Priority for ${goal} should move up quest 3, got ${JSON.stringify(updates)}`)
  }
}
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
