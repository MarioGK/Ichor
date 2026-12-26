import { mkdirSync, readFileSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { apply, typescript } from "../moves/move.ts"
import { undoPage, writes } from "../trial-help.ts"
import { scenario } from "../trial-kit.ts"
import { need, root } from "../trial-root.ts"

await scenario("take it back: a live quest before the engine split comes out of the moved file", async c => {
  const door = "src/quests.ts", part = "src/engine/turn.ts"
  const old = "export function turn() { return 1 }\n\nexport function tick() { return turn() }\n"
  const changed = old.replace("return 1", "return 2")
  const move = { from: door, stay: ["tick"], to: { [part]: { names: ["turn"], what: "One turn." } } }
  const moved = apply(await typescript(), move, file => file === door ? changed : undefined)
  const L = undoPage(c, {
    changeTurn: writes(door, changed),
    splitEngine(t) {
      for (const [file, text] of moved) t.write(file, text)
      for (const name of ["join", "move", "heads"]) {
        t.write(`deploy/moves/${name}.ts`, readFileSync(join(import.meta.dir, "../moves", name + ".ts"), "utf8"))
      }
      t.write("deploy/moves/engine.ts", `export const move = ${JSON.stringify(move)}`)
      t.write("deploy/moves/engine.done", "")
      t.write("later.txt", "keep me\n")
    },
  }, { [door]: old })
  process.env.ICHOR_REPO = L.p.url
  const tools = join(root, "ichor/bin/typescript")
  mkdirSync(tools, { recursive: true })
  symlinkSync(join(import.meta.dir, "../../node_modules"), join(tools, "node_modules"))
  const q = await L.deliver("changeTurn")
  await L.deliver("splitEngine")
  const head = c.mainCommit(L.p)
  const ask = await L.ask(q.id)
  need(ask.undo?.found?.can === "yes" && c.mainCommit(L.p) === head, "Preview must allow undo without changing main.")
  c.act(ask, "back", "yes")
  await c.waitFor(q.id, x => x.undo?.state === "taken")
  need(c.mainFile(L.p, part) === moved.get(part)!.replace("return 2", "return 1"), "Undo only the moved change.")
  need(c.mainFile(L.p, door) === moved.get(door) && c.mainFile(L.p, "later.txt") === "keep me\n", "Keep the split and later work.")
})
