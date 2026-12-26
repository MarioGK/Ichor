/** A project that T3 Code has already is no error, in the old words and in the new ones. Every other error still is one. */
import { ALREADY } from "../../src/t3.ts"

const says = (out: string) => {
  const r = Bun.spawnSync(["bash", "-c", `out=$1; case "$out" in ${ALREADY}) echo there ;; *) echo error ;; esac`, "-", out], { stdout: "pipe", stderr: "pipe" })
  return r.stdout.toString().trim() || r.stderr.toString()
}
const cases: [string, string][] = [
  ["\nERROR\n  An active project already exists for '/home/somebody/ichor/projects/01a2aa13'.\n", "there"],
  ["ProjectAlreadyExists: /home/somebody/ichor/projects/01a2aa13", "there"],
  ["ERROR\n  The folder '/home/somebody/x' does not exist.", "error"],
  ["", "error"],
]
for (const [out, want] of cases) if (says(out) !== want) throw new Error(`${JSON.stringify(out)}: expected ${want}, got ${says(out)}`)
console.log("A project that is there already is no error.")
process.exit(0)
