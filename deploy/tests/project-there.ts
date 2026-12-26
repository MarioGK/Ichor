/** A project that T3 Code knows already is no fault, in the words of every version we have met. */
import { THERE } from "../../src/t3.ts"

const known = (out: string) => Bun.spawnSync(["bash", "-c", `case "$1" in ${THERE}) exit 0 ;; *) exit 1 ;; esac`, "_", out]).exitCode === 0
const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
need(known("[07:11:00.440] ERROR (#1): ProjectAlreadyExistsError: An active project already exists for '/home/a/b'.\n    at file:///x.mjs:3:8815"), "0.1.18")
need(known("\nERROR\n  An active project already exists for '/home/a/b'."), "0.1.19")
for (const bad of ["", "ERROR\n  The server does not run.", "ERROR\n  No active project for '/home/a/b'.", "fatal: destination path already exists"]) need(!known(bad), `a real fault: ${bad}`)
console.log("A project that is there already: passed.")
