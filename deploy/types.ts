/**
 * bun deploy/types.ts: the types while you edit. It checks the whole program of this folder, and keeps what it learned in a cache
 * of its own, so the next run only checks what changed. Never a proof for a release: that starts without a cache (deploy/ship-check.ts).
 */
import { join } from "node:path"
import { compile } from "./compiler.ts"
import { refuseInWriter } from "./writer.ts"

const root = process.cwd()
if (process.argv.length > 2) { console.error("bun deploy/types.ts takes no options: it always checks the whole program."); process.exit(2) }
if (process.env.ICHOR_PROOF) { console.error("bun deploy/types.ts is only for editing and never a proof. Use: bun x tsc --noEmit"); process.exit(2) }
refuseInWriter(root)
console.error("Fast check for editing, with a warm cache. Not a release proof.")
await compile(root, ["--noEmit", "--noCheck", "false", "--incremental", "--tsBuildInfoFile", join(root, ".cache", "types-while-editing.tsbuildinfo")])
