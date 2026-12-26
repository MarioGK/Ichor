/** What docs/design.md promises: who may import whom, parallel-friendly module boundaries, and that the page itself is true. */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, posix } from "node:path"

const root = join(import.meta.dir, "../.."), wrong: string[] = []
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
console.log(`The design holds: ${files.length} files.`)
