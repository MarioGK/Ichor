/** What docs/design.md promises: how large a file may get, who may import whom, and that the page itself is true. */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, posix } from "node:path"

const root = join(import.meta.dir, "../.."), wrong: string[] = []
const MOST = 600
/** Larger than that before the rule came, on main or in a quest that was open then. A name goes out when its file is split, and none comes in. */
const LARGE = new Set([
  "deploy/trial-kit.ts", "src/needs.ts", "src/prompts.ts",
  "deploy/atlas-shots.ts", "deploy/counts-shots.ts", "deploy/cut.ts", "deploy/eta.ts", "deploy/gallery-app.tsx", "deploy/god-cut.ts",
  "deploy/logo-shots.ts", "deploy/made-up.ts", "deploy/notes.ts", "deploy/page-kit.ts", "deploy/phone-data.ts", "deploy/phone.ts",
  "deploy/push-count.ts", "deploy/push-real.ts", "deploy/push.ts", "deploy/shots.ts", "deploy/stuck-god.ts",
  "deploy/trials/live.ts", "deploy/trials/threads.ts", "deploy/trials/words.ts", "deploy/voice-engine-page.ts",
  "deploy/voice-message-page.ts", "deploy/voice-page.ts", "deploy/voice/bench.ts", "deploy/voice/make.ts", "src/add.ts", "src/agent.ts",
  "src/agents.ts", "src/ask-run.ts", "src/care.ts", "src/catalog.ts", "src/changes.ts", "src/elastic.ts", "src/eta.ts", "src/files.ts", "src/god.ts",
  "src/hearing.ts", "src/history.ts", "src/home.ts", "src/lessons.ts", "src/logo.ts", "src/looks/data.ts", "src/looks/first/pages-core.ts",
  "src/looks/first/pages-more.ts", "src/looks/third/pages.ts", "src/main.ts", "src/parts.ts", "src/proving.ts", "src/push.ts", "src/quests.ts",
  "src/readable.ts", "src/settle.ts", "src/skills.ts", "src/speech.ts", "src/status.ts",
  "src/stuck.ts", "src/suggest.ts", "src/t3.ts", "src/threads.ts", "src/tighten.ts", "src/todos.ts", "src/touched.ts", "src/tryout.ts", "src/types.ts", "src/unpack.ts",
  "src/waits.ts", "src/web/add.tsx", "src/web/agent.tsx", "src/web/atlas/camera.ts", "src/web/atlas/cities.ts", "src/web/atlas/index.tsx",
  "src/web/atlas/sheet.tsx", "src/web/changes.tsx", "src/web/cite.tsx", "src/web/counts.ts", "src/web/dictation.tsx",
  "src/web/diff.tsx", "src/web/effects/scenes.ts", "src/web/effects/sound.ts", "src/web/effects/stage.ts", "src/web/folder.tsx",
  "src/web/game/board.tsx", "src/web/game/chat.tsx", "src/web/game/fight.tsx", "src/web/game/gate.tsx", "src/web/game/glance.ts",
  "src/web/game/heroes.tsx", "src/web/game/history.tsx", "src/web/game/kit.tsx", "src/web/game/quest.tsx", "src/web/game/question.tsx",
  "src/web/game/search.tsx", "src/web/game/servers.tsx", "src/web/game/sigil/catalogue.ts", "src/web/game/sigil/icons.ts",
  "src/web/game/sigil/quest.ts", "src/web/game/sigil/subjects.ts", "src/web/game/sigil/world.ts", "src/web/game/trophies.tsx",
  "src/web/game/world.tsx", "src/web/live.ts", "src/web/mark.tsx", "src/web/models.tsx", "src/web/notify.tsx", "src/web/photo.ts",
  "src/web/quest.tsx", "src/web/reply.tsx", "src/web/schedules.tsx", "src/web/settings/list.ts", "src/web/skills.tsx",
  "src/web/todo.tsx", "src/web/upload.ts", "src/web/viewer.tsx", "src/web/voice-message.tsx", "src/web/voice/cut.ts", "src/web/voice/take.ts",
  "src/words.ts", "src/zip.ts",
])
/** All that the server takes from the page: drawings and words that both must have the same. */
const FROM_THE_PAGE = [
  "src/web/diff-langs.ts",
  "src/web/game/sigil/being.ts",
  "src/web/game/sigil/catalogue.ts",
  "src/web/game/sigil/icons-more.ts",
  "src/web/game/sigil/quest.ts",
  "src/web/game/sigil/world.ts",
  "src/web/game/glance.ts",
]

const files = ["src", "deploy"].flatMap(d => (readdirSync(join(root, d), { recursive: true }) as string[]).map(f => `${d}/${f}`)).filter(f => /\.tsx?$/.test(f)).sort()
const text = new Map(files.map(f => [f, readFileSync(join(root, f), "utf8")]))
/** What a file loads. Types cost nothing and know nothing, so they do not count. */
const loads = new Map(files.map(f => [f, [...text.get(f)!.matchAll(/^(?:import|export) (?!type )(?:[^"\n]*? from )?"([^"]+)"/gm)].map(m => m[1]!.startsWith(".") ? posix.join(posix.dirname(f), m[1]!) : m[1]!)]))

for (const f of files) {
  const n = text.get(f)!.split("\n").length
  if (n > MOST && !LARGE.has(f) && !f.startsWith("deploy/tests/")) wrong.push(`${f} has ${n} lines. At most ${MOST}: put a part of it into a file of its own.`)
  if (f.startsWith("src/")) for (const to of loads.get(f)!) {
    if (to.startsWith("deploy/")) wrong.push(`${f} imports ${to}. Ichor itself knows nothing of its tests and tools.`)
    if (!f.startsWith("src/web/") && to.startsWith("src/web/") && !FROM_THE_PAGE.includes(to)) wrong.push(`${f} imports ${to}. What both need belongs into src/, not into the page.`)
  }
}
// What the page loads runs in a browser: no store, no server, no keys.
const from = new Map([["src/web/app.tsx", ""]]), todo = ["src/web/app.tsx"]
for (let f; (f = todo.pop());) for (const to of loads.get(f) ?? []) {
  if (/^(node|bun)(:|$)/.test(to)) wrong.push(`${f} imports ${to}, and the page loads it (through ${from.get(f)}).`)
  if (!from.has(to) && loads.has(to)) { from.set(to, f); todo.push(to) }
}
for (const [f, form, where] of [["src/main.ts", /^const orders\b.*\{$/m, "src/orders/"], ["deploy/trial.ts", /^\s*await scenario\("/m, "deploy/trials/"]] as const)
  if (form.test(text.get(f)!)) wrong.push(`${f} holds what belongs into a file of its own in ${where}. It is found there by itself.`)
const page = readFileSync(join(root, "docs/design.md"), "utf8")
for (const [, p] of page.matchAll(/`((?:src|deploy|docs)\/[\w./-]+)`/g)) if (!/NAME/.test(p!) && !existsSync(join(root, p!))) wrong.push(`docs/design.md names ${p}, which is not there.`)
if (!readFileSync(join(root, "AGENTS.md"), "utf8").includes("docs/design.md")) wrong.push("AGENTS.md does not say where the design is.")

if (wrong.length) { console.error(wrong.join("\n")); throw new Error(`${wrong.length} things are not as docs/design.md says.`) }
console.log(`The design holds: ${files.length} files, ${LARGE.size} still too large.`)
