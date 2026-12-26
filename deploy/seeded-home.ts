import { CUT_PATH, CUT_SKILL } from "../src/cut.ts"
import { makeBareRepo } from "./trial-kit.ts"

// Measure only the turn's writes. A new folder also gets this skill on its first tick.
export function seededHome(files: Record<string, string>) {
  return makeBareRepo({ [CUT_PATH]: CUT_SKILL, ...files })
}
