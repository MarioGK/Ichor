/** The log of a shared Bryta run: how each step writes its own section, and how it is read again. Decides and reads only.
 * A step is judged in the shell over its whole log, because only a part of that fits into what the runner keeps. */
import { classifyBeforeOutputFailure, MISSING_JOURNEY_TOOL } from "./proof-evidence.ts"

/** The runner keeps 8,000 characters and cuts the middle out of more. Every section together stays below that. */
const ALL = 7_400
const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`
// The same lines that `failedLines` and `classifyBeforeOutputFailure` know, for grep.
const FAILS = String.raw`^[[:space:]]*(FAIL|FAILED|Failed|Error|error|ERROR|fatal|panic|Traceback|AssertionError|TypeError|ReferenceError|SyntaxError|Uncaught|not ok)\b|^[[:space:]]*(✗|✖|✘|×)|\berror [A-Z]{2,3}[0-9]+|: error:|\b(ERROR|FATAL)\b|\bTimed out\b|\bdid not (arrive|start)\b`
const FINE = String.raw`^[[:space:]]*(PASS|ok)\b|^[[:space:]]*(✓|✔)|\b0 (failed|failures|errors)\b|^[[:space:]]*(FAIL|Failed)[[:space:]]*:?[[:space:]]*0\b|SyntaxError:.*JSON`
const LATE = String.raw`^[[:space:]]*(FAIL[[:space:]]+.*:[[:space:]]*|error:[[:space:]]*)?Timed out waiting for:`
const UNCLEAR = String.raw`${MISSING_JOURNEY_TOOL}|Cannot find (module|package)|ERR_MODULE_NOT_FOUND|ERR_PACKAGE_PATH_NOT_EXPORTED|ModuleNotFound|ImportError|Module not found|Failed to resolve import|Could not resolve|Script not found|Export named .* not found in module|No matching export in .* for import|does not provide an export named|Cannot use import statement|error TS(2307|2305|2724):|SyntaxError: (Export named|Import\b|The requested module|Unexpected (token|identifier|keyword|end of input)|Expected\b)|could not be checked out|is not in the new commit|no base commit was given|invalid test file path|command not found|mise ERROR|No space left on device|Cannot allocate memory|No scenario matched|fatal: *(pathspec|bad revision|reference is not a tree|invalid reference|not a git repository)|error: *pathspec|git +(checkout|worktree) +failed|^[[:space:]]*(bash|sh|zsh): .*: (No such file or directory|not found|Permission denied)`
/** Main fails here too, but because it does not have this check yet. */
const ABSENT = "not found|no such file|no scenario"

/** Shell: `show NAME` writes the section of a step from "$HOME/NAME.log", `codes` and `took`. */
export function sectionShell(role: "now" | "before", parts: number) {
  const room = Math.max(100, Math.floor(ALL / parts) - 80), marked = Math.floor(room / 2)
  return `show() {
  local text="$HOME/$1.txt" note= lines=
  # One line for each line, also after a carriage return, so nothing here can look like the section of another step.
  { cat "$HOME/$1.log"; echo; } | sed 's/\\x1b\\[[0-9;]*[A-Za-z]//g' | tr '\\r' '\\n' | grep -av '^[[:space:]]*$' >"$text"
  if [ "\${codes[$1]}" != 0 ]; then
    lines=$(grep -aE ${quoted(FAILS)} "$text" | grep -avE ${quoted(FINE)} | head -n 20 | cut -c1-300)
${role === "before" ? `    local unclear
    unclear=$(grep -aiE -m1 ${quoted(LATE)} "$text") || unclear=$(grep -avE ${quoted(FINE)} "$text" | grep -aiE -m1 ${quoted(UNCLEAR)}) || unclear=
    if [ -n "$unclear" ]; then note=', unclear' lines=$unclear; fi` : `    if grep -qiE ${quoted(ABSENT)} <<<"$lines"; then note=', absent'
    elif [ -n "$lines" ]; then note=", failure $(sed -E 's/[0-9]+(\\.[0-9]+)?/#/g' <<<"$lines" | sha256sum | cut -c1-16)"; fi`}
  fi
  printf '== %s exit %s, %ss%s\\n' "$1" "\${codes[$1]}" "\${took[$1]}" "$note"
  if [ -n "$lines" ] && { [ "$note" = ', unclear' ] || [ "$(wc -c <"$text")" -gt ${room - marked} ]; }; then printf '%s\\n' "$lines" | head -n 3 | cut -c1-200 | head -c ${marked} | sed 's/^/  /'; echo; fi
  sed 's/^/  /' "$text" | tail -c ${room - marked} | sed 's/^ \\{0,2\\}/  /'
}`
}

export type Section = { seconds: number; text: string; last?: string; note?: string }

const section = /^== (\S+) exit (\d{1,3}), (\d+)s(?:, (unclear|absent|failure [0-9a-f]{16}))?$/

/** Only negative evidence survives a timeout. A truncated or out-of-order prefix never certifies a success. */
export function interruptedFailures(output: string, digest: string, steps: readonly { name: string }[]) {
  const failures = new Map<string, number>()
  const lines = output.split("\n")
  const start = lines.indexOf("Bryta start " + digest)
  if (start < 0) return failures
  let next = 0
  for (const line of lines.slice(start + 1)) {
    if (line === "" || line.startsWith("  ")) continue
    const head = section.exec(line)
    if (!head || head[1] !== steps[next++]?.name) break
    if (Number(head[2])) failures.set(head[1]!, Number(head[2]))
  }
  return failures
}

/** The sections of these steps with these exit codes. Everything else in the output belongs to none. */
export function readSections(output: string, codes: ReadonlyMap<string, number>) {
  const found = new Map<string, Section>()
  let at: Section | undefined
  for (const line of output.split("\n")) {
    const head = section.exec(line)
    if (head) {
      at = codes.get(head[1]!) === Number(head[2]) && !found.has(head[1]!) ? { seconds: Number(head[3]), text: line, note: head[4] } : undefined
      if (at) found.set(head[1]!, at)
    } else if (at && line.startsWith("  ")) {
      at.text += "\n" + line
      if (line.trim()) at.last = line.trim()
    } else if (line) at = undefined
  }
  return found
}

/** Why the old code gave no answer in this step, though it ended with an exit code. */
export const unclear = (s: Section) => classifyBeforeOutputFailure(s.text.replace(/^ {2}/gm, ""))
  ?? (s.note === "unclear" ? s.text.split("\n")[1]?.trim() || "It gave no clear result." : undefined)

/** What went wrong in a step, to compare it with main. Undefined when it did not say so. Numbers such as times may differ. */
export const faultOf = (s: Section | undefined) => !s || s.note === "absent" ? undefined
  : s.note ?? (s.last && !new RegExp(ABSENT, "i").test(s.last) ? s.last.replace(/\d+(?:\.\d+)?/g, "#") : undefined)
