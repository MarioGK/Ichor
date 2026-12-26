/**
 * Pure trial-helper selection and runtime import resolution for Ichor's filtered trial proofs.
 * Preserves compatible `deploy/` test helpers across repeated declarations and resolves actual
 * candidate helper dependencies without ever copying production files, unrelated helpers, or
 * trial runner files over an old checkout. No store, server, or filesystem imports.
 */

export const TRIAL_SCENARIO_FILE = /^deploy\/trials\/[^/]+\.ts$/

/** Runner entry and harness files that belong to the checkout's own trial runner generation. */
export const TRIAL_RUNNER_FILES: ReadonlySet<string> = new Set([
  "deploy/trial.ts",
  "deploy/trial-run.ts",
  "deploy/trial-root.ts",
  "deploy/trial-kit.ts",
  "deploy/trial-help.ts",
])

export function isTrialRunnerPath(path: string): boolean {
  return TRIAL_RUNNER_FILES.has(path)
}

export function isTrialScenarioFile(path: string): boolean {
  return TRIAL_SCENARIO_FILE.test(path)
}

/** Validates and normalizes a relative path under `deploy/`, rejecting traversal and unsafe chars. */
export function cleanTrialDeployPath(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed || /[\0\r\n\\]/.test(trimmed)) return undefined
  if (trimmed.startsWith("/") || trimmed.startsWith("-") || trimmed.startsWith(":(")) return undefined
  const parts = trimmed.split("/")
  if (parts.some(seg => seg === "..")) return undefined
  const cleaned = parts.filter(seg => seg !== "" && seg !== ".").join("/")
  if (!cleaned || !cleaned.startsWith("deploy/") || cleaned.startsWith("-")) return undefined
  return cleaned
}

function dedupe(items: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function partitionTrialFiles(files: readonly string[]): {
  scenarios: string[]
  helpers: string[]
  hasLegacyRunner: boolean
} {
  const scenarios: string[] = []
  const helpers: string[] = []
  let hasLegacyRunner = false
  for (const raw of files) {
    const p = cleanTrialDeployPath(raw)
    if (!p) continue
    if (p === "deploy/trial.ts") {
      hasLegacyRunner = true
      continue
    }
    if (isTrialRunnerPath(p)) continue
    if (isTrialScenarioFile(p)) scenarios.push(p)
    else helpers.push(p)
  }
  return { scenarios: dedupe(scenarios), helpers: dedupe(helpers), hasLegacyRunner }
}

/**
 * Merges two sanitized filtered-trial file lists.
 * Keeps explicit scenario/helper corrections without blindly unioning unrelated paths,
 * preserves compatible helpers across scenario-only, stale-runner, or reversed declarations,
 * and never keeps runner files alongside specific scenario or helper files.
 */
export function mergeTrialManifestFiles(prevFiles: readonly string[], nextFiles: readonly string[]): string[] {
  const a = partitionTrialFiles(prevFiles)
  const b = partitionTrialFiles(nextFiles)
  const scenarios = b.scenarios.length ? b.scenarios : a.scenarios
  const disjointScenarioChange = a.scenarios.length > 0
    && b.scenarios.length > 0
    && !b.scenarios.some(s => a.scenarios.includes(s))
  const helpers = b.helpers.length
    ? b.helpers
    : (disjointScenarioChange ? [] : a.helpers)
  if (scenarios.length || helpers.length) return dedupe([...scenarios, ...helpers])
  return a.hasLegacyRunner || b.hasLegacyRunner ? ["deploy/trial.ts"] : []
}

type Token = { kind: "id" | "str" | "punct" | "num"; value: string }

const REGEX_PRECEDERS = new Set([
  "(", "[", "{", "${", ",", ";", ":", "=", "!", "?", "&", "|", "^", "~", "+", "-", "*", "%", "<", ">",
  "return", "throw", "case", "in", "of", "typeof", "void", "delete", "await", "yield", "else", "do", "new",
])

function canStartRegex(prev: Token | undefined): boolean {
  return !prev || ((prev.kind === "punct" || prev.kind === "id") && REGEX_PRECEDERS.has(prev.value))
}

function scanTemplateTail(src: string, start: number, templateDepths: number[], tokens: Token[]): number {
  let i = start
  while (i < src.length) {
    const ch = src[i]!
    if (ch === "\\") { i += 2; continue }
    if (ch === "`") return i + 1
    if (ch === "$" && src[i + 1] === "{") {
      templateDepths.push(0)
      tokens.push({ kind: "punct", value: "${" })
      return i + 2
    }
    i++
  }
  return i
}

function tokenizeCode(src: string): Token[] {
  const tokens: Token[] = []
  const templateDepths: number[] = []
  let i = 0
  while (i < src.length) {
    const ch = src[i]!
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") { i++; continue }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2
      while (i < src.length && src[i] !== "\n") i++
      continue
    }
    if (ch === "/" && src[i + 1] === "*") {
      i += 2
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++
      i = Math.min(src.length, i + 2)
      continue
    }
    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      i++
      let inClass = false
      while (i < src.length && src[i] !== "\n" && src[i] !== "\r") {
        const c = src[i]!
        if (c === "\\") { i += 2; continue }
        if (c === "[") { inClass = true; i++; continue }
        if (c === "]") { inClass = false; i++; continue }
        if (c === "/" && !inClass) { i++; break }
        i++
      }
      while (i < src.length && /[a-z]/i.test(src[i]!)) i++
      tokens.push({ kind: "num", value: "/re/" })
      continue
    }
    if (ch === "'" || ch === '"') {
      const q = ch
      i++
      let val = ""
      while (i < src.length && src[i] !== q && src[i] !== "\n") {
        if (src[i] === "\\" && i + 1 < src.length) { val += src[i + 1]!; i += 2; continue }
        val += src[i]!
        i++
      }
      if (src[i] === q) i++
      tokens.push({ kind: "str", value: val })
      continue
    }
    if (ch === "`") {
      i = scanTemplateTail(src, i + 1, templateDepths, tokens)
      continue
    }
    if (ch === "{") {
      if (templateDepths.length) templateDepths[templateDepths.length - 1]!++
      tokens.push({ kind: "punct", value: "{" })
      i++
      continue
    }
    if (ch === "}") {
      tokens.push({ kind: "punct", value: "}" })
      if (templateDepths.length) {
        if (templateDepths[templateDepths.length - 1] === 0) {
          templateDepths.pop()
          i = scanTemplateTail(src, i + 1, templateDepths, tokens)
          continue
        }
        templateDepths[templateDepths.length - 1]!--
      }
      i++
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j]!)) j++
      tokens.push({ kind: "id", value: src.slice(i, j) })
      i = j
      continue
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1
      while (j < src.length && /[0-9A-Za-z._]/.test(src[j]!)) j++
      tokens.push({ kind: "num", value: src.slice(i, j) })
      i = j
      continue
    }
    if ((ch === "+" && src[i + 1] === "+") || (ch === "-" && src[i + 1] === "-")) {
      tokens.push({ kind: "punct", value: ch + ch })
      i += 2
      continue
    }
    tokens.push({ kind: "punct", value: ch })
    i++
  }
  return tokens
}

function hasRuntimeSpecifiers(tokens: readonly Token[], openIdx: number, closeIdx: number, emptyIsRuntime: boolean): boolean {
  let clause: Token[] = []
  let clauseCount = 0
  const checkClause = (): boolean => {
    if (!clause.length) return false
    clauseCount++
    const isTypeOnly = clause[0]!.kind === "id"
      && clause[0]!.value === "type"
      && clause.length >= 2
      && !(clause[1]!.kind === "id" && clause[1]!.value === "as")
    clause = []
    return !isTypeOnly
  }
  for (let k = openIdx + 1; k < closeIdx; k++) {
    const tok = tokens[k]!
    if (tok.kind === "punct" && tok.value === ",") {
      if (checkClause()) return true
    } else {
      clause.push(tok)
    }
  }
  if (checkClause()) return true
  return clauseCount === 0 && emptyIsRuntime
}

const TYPE_BEFORE_DYNAMIC_IMPORT = new Set(["satisfies", "type", "as", "extends"])

/** Extracts runtime module specifiers from TS/JS source, skipping comments, template text, and type-only imports. */
export function extractRuntimeImports(source: string): string[] {
  const tokens = tokenizeCode(source)
  const specs: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    const prev = tokens[i - 1]
    if (tok.kind !== "id" || prev?.value === ".") continue
    if (tok.value === "import") {
      const next = tokens[i + 1]
      if (!next || next.value === ".") continue
      if (next.kind === "punct" && next.value === "(") {
        const isTypePos = (prev?.kind === "id" && TYPE_BEFORE_DYNAMIC_IMPORT.has(prev.value)) || prev?.value === ":"
        const arg = tokens[i + 2], after = tokens[i + 3]
        if (!isTypePos && arg?.kind === "str" && (after?.value === ")" || after?.value === ",")) {
          specs.push(arg.value)
        }
        continue
      }
      if (next.kind === "str") {
        specs.push(next.value)
        i++
        continue
      }
      if (next.kind === "id" && next.value === "type") {
        const afterType = tokens[i + 2]
        if (afterType && !(afterType.kind === "id" && afterType.value === "from") && afterType.value !== ",") continue
      }
      let hasDefaultOrStar = false, braceOpen = -1, braceClose = -1, depth = 0
      for (let j = i + 1; j < tokens.length; j++) {
        const t = tokens[j]!
        if (depth === 0) {
          if (t.kind === "id" && t.value === "from" && tokens[j + 1]?.kind === "str") {
            const runtime = hasDefaultOrStar || (braceOpen >= 0 && braceClose > braceOpen && hasRuntimeSpecifiers(tokens, braceOpen, braceClose, true))
            if (runtime) specs.push(tokens[j + 1]!.value)
            i = j + 1
            break
          }
          if (t.value === "{") { braceOpen = j; depth = 1 }
          else if (t.value === "*" || (t.kind === "id" && t.value !== "as" && braceOpen < 0)) hasDefaultOrStar = true
          else if (t.value === ";" || t.value === "(" || t.value === ")") break
        } else {
          if (t.value === "{") depth++
          else if (t.value === "}") { depth--; if (depth === 0) braceClose = j }
        }
      }
      continue
    }
    if (tok.value === "export") {
      const next = tokens[i + 1]
      if (!next || (next.kind === "id" && next.value === "type")) continue
      if (next.value === "*") {
        if (tokens[i + 2]?.kind === "id" && tokens[i + 2]?.value === "from" && tokens[i + 3]?.kind === "str") {
          specs.push(tokens[i + 3]!.value)
          i += 3
        } else if (tokens[i + 2]?.value === "as" && tokens[i + 4]?.value === "from" && tokens[i + 5]?.kind === "str") {
          specs.push(tokens[i + 5]!.value)
          i += 5
        }
        continue
      }
      if (next.value === "{") {
        let closeIdx = -1
        for (let j = i + 2; j < tokens.length; j++) {
          if (tokens[j]!.value === "}") { closeIdx = j; break }
          if (tokens[j]!.value === ";") break
        }
        if (closeIdx > i + 1 && tokens[closeIdx + 1]?.kind === "id" && tokens[closeIdx + 1]?.value === "from" && tokens[closeIdx + 2]?.kind === "str") {
          if (hasRuntimeSpecifiers(tokens, i + 1, closeIdx, false)) specs.push(tokens[closeIdx + 2]!.value)
          i = closeIdx + 2
        }
      }
    }
  }
  return dedupe(specs)
}

function resolveRelativeDeployTarget(
  fromPath: string,
  spec: string,
  blobs: ReadonlyMap<string, string>,
): string | undefined {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return undefined
  const slash = fromPath.lastIndexOf("/")
  const dir = slash >= 0 ? fromPath.slice(0, slash) : ""
  const stack = dir ? dir.split("/").filter(Boolean) : []
  for (const seg of spec.split("/")) {
    if (!seg || seg === ".") continue
    if (seg === "..") {
      if (!stack.length) return undefined
      stack.pop()
    } else {
      stack.push(seg)
    }
  }
  const base = cleanTrialDeployPath(stack.join("/"))
  if (!base) return undefined
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, `${base}.js`, `${base}.mjs`, `${base}/index.ts`]) {
    if (blobs.has(cand)) return cand
  }
  return undefined
}

/**
 * Walks runtime relative imports from selected scenario/helper seeds within `deploy/`,
 * returning required compatible helpers in the candidate commit while excluding runner files,
 * unrelated scenario files, and anything outside `deploy/`.
 */
export function resolveTrialHelperDeps(
  seeds: readonly string[],
  blobs: ReadonlyMap<string, string>,
  scenarios: ReadonlyMap<string, readonly string[]>,
  sources?: ReadonlyMap<string, string>,
): string[] {
  if (!sources?.size || !seeds.length) return []
  const queue: string[] = []
  const visited = new Set<string>()
  const helpers = new Set<string>()
  for (const seed of seeds) {
    const p = cleanTrialDeployPath(seed)
    if (!p || isTrialRunnerPath(p) || visited.has(p)) continue
    visited.add(p)
    queue.push(p)
  }
  while (queue.length) {
    const cur = queue.shift()!
    const src = sources.get(cur)
    if (!src) continue
    for (const spec of extractRuntimeImports(src)) {
      const dep = resolveRelativeDeployTarget(cur, spec, blobs)
      if (!dep || isTrialRunnerPath(dep)) continue
      if (isTrialScenarioFile(dep) && scenarios.has(dep)) continue
      helpers.add(dep)
      if (!visited.has(dep)) {
        visited.add(dep)
        queue.push(dep)
      }
    }
  }
  return [...helpers].sort()
}
