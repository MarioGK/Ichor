import { join } from "node:path"
import { compile } from "./compiler.ts"
import { refuseInWriter } from "./writer.ts"

const root = process.cwd()
if (process.argv.length > 2) { console.error("bun deploy/types.ts takes no options: it always checks the whole program."); process.exit(2) }
if (process.env.ICHOR_PROOF) { console.error("bun deploy/types.ts is only for editing and never a proof. Use: bun x tsc --noEmit"); process.exit(2) }
refuseInWriter(root)
console.error("Fast check for editing, with a warm cache. Not a release proof.")
await compile(root, ["--noEmit", "--noCheck", "false", "--incremental", "--tsBuildInfoFile", join(root, ".cache", "types-while-editing.tsbuildinfo")])
