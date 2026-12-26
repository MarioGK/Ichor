/** Gives this work tree the new shape: bun deploy/moves/run.ts NAME. Run it again after joining main as often as you like, until it is live. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { apply, doneFile, typescript, type Move } from "./move.ts"

const root = join(import.meta.dir, "../.."), name = process.argv[2]
if (!name || !/^[\w-]+$/.test(name) || !existsSync(join(import.meta.dir, `${name}.ts`))) throw new Error("Which move? For example: bun deploy/moves/run.ts engine")
if (existsSync(join(root, doneFile(name)))) { console.log(`${name} is done already.`); process.exit(0) }
const { move } = await import(join(import.meta.dir, `${name}.ts`)) as { move: Move }
const files = apply(await typescript(), move, p => existsSync(join(root, p)) ? readFileSync(join(root, p), "utf8") : undefined)
for (const [path, text] of files) await Bun.write(join(root, path), text)
await Bun.write(join(root, doneFile(name)), "")
for (const [path, text] of files) console.log(`${String(text.split("\n").length - 1).padStart(5)} ${path}`)
