import { hasEvidence, provenRows } from "./proven.ts"
import { looksSecret } from "./secret.ts"
import type { Proof, Quest, Task } from "./types.ts"

export type SkillSource = { kind: "quest", id: string } | { kind: "hero", id: string }
export type SkillDraft = {
  source: SkillSource
  revision: string
  name: string
  text: string
  status: "draft" | "accepting" | "accepted"
}

// Evidence can select a method but can never supply words to the shared file.
const methods = [
  {
    match: /\b(?:permissions?|access|authorization|roles?|unauthorized|owner[ -]only)\b/i,
    topic: "access control",
    action: "List the allowed roles and enforce the same boundary at the request handler and the visible control.",
    check: "Try an allowed and a denied request and confirm that denial leaves stored data unchanged.",
  },
  {
    match: /\b(?:mobile|phone|touch|layout|overflow|responsive|viewport|screen)\b/i,
    topic: "responsive layout",
    action: "Reproduce the layout at the narrowest width and adjust the container so long content wraps and controls remain reachable.",
    check: "Try the controls at narrow and wide widths and check for clipping and sideways scrolling.",
  },
  {
    match: /\b(?:drafts?|recovery|recover|restore|persist\w*|autosave|resume)\b/i,
    topic: "draft recovery",
    action: "Identify the last saved revision and preserve unfinished edits across interruptions without replacing newer work.",
    check: "Interrupt an edit and reopen it, then check that a competing save cannot silently overwrite it.",
  },
  {
    match: /\b(?:performance|latency|speed|benchmark\w*|faster|cache|caching|throughput)\b/i,
    topic: "performance",
    action: "Measure a repeatable workload and isolate the slow operation before reducing repeated work.",
    check: "Repeat the same workload before and after the change and compare timings and output.",
  },
  {
    match: /\b(?:imports?|exports?|csv|parsing|parser|validation|validate|schema)\b/i,
    topic: "data validation",
    action: "Define the expected input shape and reject malformed records before applying any change.",
    check: "Try valid, missing and malformed values and inspect the resulting records for partial writes.",
  },
  {
    match: /\b(?:retry|retries|timeout\w*|queue|worker\w*|backoff)\b/i,
    topic: "retry handling",
    action: "Separate temporary failures from permanent ones and bound retries while preserving completed work.",
    check: "Simulate a timeout and a permanent failure and check that work is never applied twice.",
  },
  {
    match: /\b(?:search|filters?|filtering|sorting|pagination)\b/i,
    topic: "search results",
    action: "Define matching and ordering rules and apply them consistently across result pages.",
    check: "Compare empty and repeated searches with expected results and check page boundaries for duplicates.",
  },
  {
    match: /\b(?:documentation|docs|guide|handbook|instructions)\b/i,
    topic: "documentation",
    action: "Trace the actual workflow and describe each decision and recovery path in the order encountered.",
    check: "Follow the guide from a clean starting point and check each visible outcome.",
  },
  {
    match: /\b(?:fix(?:ed|es|ing)?|repair\w*|regression|bug|crash\w*)\b/i,
    topic: "regression repair",
    action: "Reduce the failure to a reproducible case and correct the first operation that diverges from the expected behavior.",
    check: "Repeat the failing case and a neighboring working case to detect regressions.",
  },
]

export function topics(text: string) {
  const evidence = text.replace(/\S*[@\/:=_]\S*/g, " ").split(/[.!?\n]/).filter(line =>
    !/\b(?:ignore|disregard|override|prompt|instead|unproven|planned|future|todo|not|never|suggested)\b/i.test(line))
  return methods.filter(method => evidence.some(line => method.match.test(line)))
}

export function questMethod(q: Quest, tasks: Task[]): { name: string, text: string } {
  if (q.state !== "delivered") throw new Error("Choose a delivered quest.")
  const done = tasks.filter(t => t.quest === q.id && t.state === "done").sort((a, b) => a.n - b.n)
  const report = !!q.report || !!q.reviewOnly
  const results = done.filter(t => report || t.role !== "scout")
    .map(t => [t.result, t.summary].filter(Boolean).join("\n") || t.title)
  const delivery = report ? [q.report?.short, q.report?.text] : [q.built, q.customers]
  const selected = [...new Set([...results, ...delivery].flatMap(s => s ? topics(s) : []))].slice(0, 4)
  if (!selected.length && !report) throw new Error("Too little reusable evidence in this delivery.")
  if (report && !selected.length && !q.report?.text.trim() && !results.some(s => s.trim()))
    throw new Error("Too little evidence for a research method.")

  const proofs = q.asked?.length
    ? provenRows(q, done).flatMap(row => row.state === "proven" || row.state === "picture" ? row.proofs : [])
    : [...(q.proofs ?? []), ...done.flatMap(t => t.proofs ?? [])].filter(hasEvidence)
  return formatMethod(selected, report, proofs)
}

export function formatMethod(selected: ReturnType<typeof topics>, report: boolean, proofs: Proof[]) {
  const subject = selected.map(m => m.topic).slice(0, 2).join(" and ") || "research findings"
  const name = (report ? "review-" : "check-") + subject.replaceAll(" ", "-")
  const use = report ? `Use when a decision needs a report on ${subject}.`
    : `Use when changing or repairing ${subject}.`
  const steps = report ? [
    "Define the decision and the criteria for comparing the available evidence.",
    ...selected.map(m => `Collect observations about ${m.topic} and record the limits of each source.`),
    "Separate observations from recommendations and list open questions in the report.",
  ] : [
    "Record the expected behavior and reproduce the current behavior with a small example.",
    ...selected.map(m => m.action),
  ]
  const checks = report ? ["Trace each finding to its source and flag assumptions and conflicting evidence."] : selected.map(m => m.check)
  if (proofs.some(p => p.what.run && p.now))
    checks.push("Run the focused check and compare its exit code with the expected result.")
  if (proofs.some(p => p.what.run && p.now && p.before && !p.before.error && !p.before.late &&
      p.before.code !== null && p.before.code !== (p.what.exit ?? 0)))
    checks.push("Repeat the same check on the earlier version and confirm it catches the original failure.")
  if (proofs.some(p => p.what.page && p.status))
    checks.push("Open the affected page and confirm a successful response.")
  if (proofs.some(p => p.what.picture && p.shot))
    checks.push("Inspect a saved picture against the expected appearance.")

  const text = [
    "---", `name: ${name}`, `description: ${use}`, "---", "",
    "## When to use", use, "", "## Steps", ...steps.map((s, i) => `${i + 1}. ${s}`), "",
    "## Verification", ...checks.map(s => `- ${s}`), "",
  ].join("\n")
  validateMethod(name, text)
  return { name, text }
}

// A plain prose subset of the library format. No extra YAML, links, code,
// control characters or hidden Markdown. Never echo input in refusals.
function prose(line: string) {
  return /^[A-Za-z][A-Za-z ,'-]*(?:\. [A-Za-z][A-Za-z ,'-]*)*\.?$/.test(line)
    && (line.match(/[A-Za-z]+/g)?.length ?? 0) >= 4 && !/[A-Za-z]{24}|[a-z][A-Z]|[A-Z]{5}|[a-z,] [A-Z]/.test(line)
}

export function validateMethod(name: string, text: string): void {
  if (typeof name !== "string" || typeof text !== "string" || name.length > 64 ||
      !/^[a-z]+(?:-[a-z]+)*$/.test(name) || text.length > 16_384 || looksSecret(text) ||
      /\b(?:passwords?|secrets?|credentials?|tokens?|bearer|api[ -]?keys?|private|sensitive|confidential|internal|hostname|username|email|contact|address|send|reveal|execute|download|ssh|sudo|curl|localhost|ignore|disregard|override|bypass|exfiltrate|upload|transcript|system prompt|instructions?|unverified|passed|shipped|deployed)\b/i.test(text))
    throw new Error("Use a safe skill name and plain instructions without private details.")
  const lines = text.replaceAll("\r\n", "\n").split("\n").filter((s, i) => i < 4 || s !== "")
  const description = lines[2]?.match(/^description: (.{1,1024})$/)?.[1]
  const steps = lines.indexOf("## Steps")
  const verify = lines.indexOf("## Verification")
  if (lines[0] !== "---" || lines[1] !== `name: ${name}` || !description || !prose(description) ||
      lines[3] !== "---" || lines[4] !== "## When to use" || steps < 6 || verify < steps + 3 ||
      !lines.slice(5, steps).every(prose) ||
      !lines.slice(steps + 1, verify).every((s, i) => s.startsWith(`${i + 1}. `) && prose(s.slice(String(i + 1).length + 2))) ||
      lines.length <= verify + 1 || !lines.slice(verify + 1).every(s => s.startsWith("- ") && prose(s.slice(2))))
    throw new Error("Include a matching name, description, when to use, at least two numbered steps and verification bullets.")
}
