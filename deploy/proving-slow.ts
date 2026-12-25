/** Plays a slow server by running deploy/tests/proving.ts with Date.now sped up via fast-clock.ts. */
import { mkdtempSync } from "node:fs"
import { join } from "node:path"
import { spawnGroup, tracker } from "./side.ts"

const track = tracker()
const tmp = mkdtempSync("/tmp/ichor-proving-")
track.addDir(tmp)
const env: Record<string, string> = {
  PATH: process.env.PATH!,
  HOME: tmp,
  ICHOR_HOME: `${tmp}/ichor`,
  T3CODE_HOME: `${tmp}/t3`,
  ICHOR_TEST: "1",
  ICHOR_PROVING_ROOT: tmp,
  CLOCK_RATE: process.env.CLOCK_RATE || "10",
}
const child = spawnGroup(
  [
    process.execPath,
    "--preload",
    join(import.meta.dir, "fixtures/fast-clock.ts"),
    join(import.meta.dir, "tests/proving.ts"),
  ],
  { inherit: true, env },
)
track.addChild(child)
let code = 1
try {
  code = await child.exited
} finally {
  track.dropChild(child)
  if (!track.cleanDir(tmp)) {
    console.error("Temporary folder was left behind:", tmp)
    code = 1
  }
}
process.exit(code)
