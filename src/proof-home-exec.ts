/** Inspects external wrapper and launcher commands for nested HOME modifications. */

export type ExecHooks = {
  run: (words: string[], stdinInputs: string[]) => boolean
  inspect: (script: string) => boolean
}

const WRAPPERS = new Map<string, { short?: string; long?: Set<string>; skip?: number }>([
  ["setsid", {}],
  ["nice", { short: "n", long: new Set(["--adjustment"]) }],
  ["ionice", { short: "cnPpu", long: new Set(["--class", "--classdata", "--pgid", "--pid", "--uid"]) }],
  ["stdbuf", { short: "ioe", long: new Set(["--input", "--output", "--error"]) }],
  ["taskset", { skip: 1 }],
  ["chrt", { skip: 1 }],
  ["timeout", { short: "ks", long: new Set(["--kill-after", "--signal"]), skip: 1 }],
  ["doas", { short: "Cu" }],
  ["unshare", { short: "RSwG", long: new Set(["--root", "--wd", "--setuid", "--setgid", "--map-user", "--map-group", "--propagation", "--setgroups", "--boottime", "--monotonic"]) }],
])

const XARGS_VAL_OPTS = new Set(["--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-chars", "--process-slot-var"])
const FLOCK_VAL_OPTS = new Set(["--timeout", "--wait", "--conflict-exit-code"])
const BUN_VAL_OPTS = new Set(["--cwd", "--config", "--env-file", "--preload"])
const SUDO_VAL_OPTS = new Set(["--user", "--group", "--close-from", "--chdir", "--host", "--prompt", "--role", "--type", "--command-timeout", "--other-user"])
const SYSTEMD_RUN_VAL_OPTS = new Set(["--property", "--setenv", "--unit", "--description", "--slice", "--working-directory", "--uid", "--gid", "--service-type"])
const FIND_SKIP_OPTS = new Set(["-name", "-iname", "-path", "-ipath", "-wholename", "-iwholename", "-regex", "-iregex", "-lname", "-ilname", "-printf", "-fprintf", "-fprint"])
const HOME_ASSIGN_RE = /^HOME(?:\[[^\]]*\])?\+?=/

export function skipOpts(args: string[], shortVal = "", longVal?: Set<string>, shortOptVal = ""): number {
  let k = 0
  while (k < args.length) {
    const a = args[k]
    if (a === undefined) break
    if (a === "--") return k + 1
    if (a.startsWith("--")) { k += !a.includes("=") && longVal?.has(a) ? 2 : 1; continue }
    if (a.startsWith("-") && a.length > 1) {
      let takesNext = false
      for (let j = 1; j < a.length; j++) {
        const ch = a.charAt(j)
        if (shortVal.includes(ch)) { if (j + 1 >= a.length) takesNext = true; break }
        if (shortOptVal.includes(ch)) break
      }
      k += takesNext ? 2 : 1
      continue
    }
    break
  }
  return k
}

function checkXargs(args: string[], hooks: ExecHooks): boolean {
  const k = skipOpts(args, "adEIJLnPRs", XARGS_VAL_OPTS, "eil")
  for (let i = 0; i < k; i++) {
    const a = args[i]
    if (a === "--") break
    if (a === "--process-slot-var=HOME" || (a === "--process-slot-var" && args[i + 1] === "HOME")) return true
  }
  return k < args.length && hooks.run(args.slice(k), [])
}

function checkFlock(args: string[], stdinInputs: string[], hooks: ExecHooks): boolean {
  let k = 0
  while (k < args.length) {
    const a = args[k]
    if (!a || !a.startsWith("-") || a === "-") break
    if (a === "--") { k++; break }
    if (a.startsWith("--")) {
      if (a.startsWith("--command=")) return hooks.inspect(a.slice(10))
      if (a === "--command") return args[k + 1] !== undefined && hooks.inspect(args[k + 1]!)
      k += !a.includes("=") && FLOCK_VAL_OPTS.has(a) ? 2 : 1; continue
    }
    let takesNext = false
    for (let j = 1; j < a.length; j++) {
      const ch = a.charAt(j)
      if (ch === "c") { const s = j + 1 < a.length ? a.slice(j + 1) : args[k + 1]; return s !== undefined && hooks.inspect(s) }
      if (ch === "w" || ch === "E") { if (j + 1 >= a.length) takesNext = true; break }
    }
    k += takesNext ? 2 : 1
  }
  const rest = args.slice(k + 1)
  if (!rest.length) return false
  const first = rest[0]!
  if (first === "-c" || first === "--command") return rest[1] !== undefined && hooks.inspect(rest[1])
  if (first.startsWith("--command=")) return hooks.inspect(first.slice(10))
  if (first.startsWith("-c") && first.length > 2) return hooks.inspect(first.slice(2))
  const cmd = first === "--" ? rest.slice(1) : rest
  return cmd.length > 0 && hooks.run(cmd, stdinInputs)
}

function checkFind(args: string[], hooks: ExecHooks): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (!a) continue
    if (FIND_SKIP_OPTS.has(a)) { i++; continue }
    if (a !== "-exec" && a !== "-execdir" && a !== "-ok" && a !== "-okdir") continue
    let end = i + 1
    while (end < args.length && args[end] !== ";" && args[end] !== "+") end++
    if (end > i + 1 && hooks.run(args.slice(i + 1, end), [])) return true
    i = end
  }
  return false
}

function checkBun(args: string[], stdinInputs: string[], hooks: ExecHooks): boolean {
  const k = skipOpts(args, "cr", BUN_VAL_OPTS)
  if (args[k] !== "exec") return false
  const rest = args.slice(k + (args[k + 1] === "--" ? 2 : 1))
  if (!rest.length) return false
  if (rest.length === 1) return hooks.inspect(rest[0]!)
  return hooks.run(rest, stdinInputs) || hooks.inspect(rest[0]!)
}

function checkSudo(args: string[], stdinInputs: string[], hooks: ExecHooks): boolean {
  let k = skipOpts(args, "ugCDhprtTU", SUDO_VAL_OPTS)
  for (let i = 0; i < k; i++) {
    const a = args[i]
    if (!a || a === "--") break
    if (a === "--login" || a === "--set-home") return true
    if (a.startsWith("-") && !a.startsWith("--")) {
      for (let j = 1; j < a.length; j++) {
        const ch = a.charAt(j)
        if (ch === "i" || ch === "H") return true
        if ("ugCDhprtTU".includes(ch)) break
      }
    }
  }
  while (k < args.length) {
    const a = args[k]
    if (a === undefined) break
    if (HOME_ASSIGN_RE.test(a)) return true
    if (a.includes("=") && !a.startsWith("=")) { k++; continue }
    break
  }
  return k < args.length && hooks.run(args.slice(k), stdinInputs)
}

function checkSystemdRun(args: string[], stdinInputs: string[], hooks: ExecHooks): boolean {
  const k = skipOpts(args, "pEuGt", SYSTEMD_RUN_VAL_OPTS)
  for (let i = 0; i < k; i++) {
    const a = args[i]
    if (!a || a === "--") break
    const val = a === "--setenv" || a === "-E" ? args[i + 1]
      : a.startsWith("--setenv=") ? a.slice(9)
      : a.startsWith("-E") && a.length > 2 ? a.slice(2) : undefined
    if (val !== undefined && (val === "HOME" || HOME_ASSIGN_RE.test(val))) return true
  }
  return k < args.length && hooks.run(args.slice(k), stdinInputs)
}

export function checkExternalWrapper(ext: string, args: string[], stdinInputs: string[], hooks: ExecHooks): boolean {
  const wrap = WRAPPERS.get(ext)
  if (wrap) {
    const k = skipOpts(args, wrap.short ?? "", wrap.long) + (wrap.skip ?? 0)
    return k < args.length && hooks.run(args.slice(k), stdinInputs)
  }
  if (ext === "xargs") return checkXargs(args, hooks)
  if (ext === "flock") return checkFlock(args, stdinInputs, hooks)
  if (ext === "find") return checkFind(args, hooks)
  if (ext === "bun") return checkBun(args, stdinInputs, hooks)
  if (ext === "sudo") return checkSudo(args, stdinInputs, hooks)
  if (ext === "systemd-run") return checkSystemdRun(args, stdinInputs, hooks)
  return false
}
