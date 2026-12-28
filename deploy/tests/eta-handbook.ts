import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { checkProductDocs } from "../product-docs.ts"

const root = resolve(import.meta.dir, "..", "..")
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8")
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function guideSection(file: string, heading: string) {
  const guide = read(`docs/product/${file}`)
  const at = guide.indexOf(heading)
  need(at >= 0, `${file} must keep the "${heading}" section`)
  const rest = guide.slice(at + heading.length)
  const next = rest.search(/\n##\s/)
  return next >= 0 ? rest.slice(0, next) : rest
}
const estimates = guideSection("quests.md", "## What an estimate promises")

const quest = guideSection("quests.md", "## Read the delivery estimate")
const delivery = guideSection("delivery.md", "## Compare estimates and completion time")
for (const [file, body] of [["quests.md", quest], ["delivery.md", delivery]] as const) {
  for (const path of ["src/status/eta-revision.ts", "src/web/eta-revision.ts", "deploy/tests/eta-revision.ts", "deploy/tests/eta-delay-page.ts"]) {
    need(body.includes(`](../../${path})`), `${file} must link ${path}`)
  }
  for (const [topic, pattern] of [
    ["owner's comparison", /active quest page.*previous visible estimate.*revised value beside the current estimate/i],
    ["matching displayed bounds", /about.*with.*about.*at most.*with.*at most/i],
    ["start and finish", /same start and delivery target.*Live or Done/i],
    ["conditional clock", /Go or decision is pending.*elapsed time/i],
    ["missing baseline", /comparable previous display.*no difference/i],
    ["stable display", /countdown.*repeated render.*no revision/i],
    ["private audit baseline", /private first estimate stays unchanged/i],
    ["supported reason only", /missing, stale or ambiguous.*without a reason/i],
  ] as const) need(pattern.test(body), `${file} must explain ${topic}`)
}
assert.match(quest, /15 min.*17 min.*after 10 minutes.*12 minutes later/i)
assert.match(delivery, /add elapsed time.*revised minutes.*subtract the previous minutes.*positive.*later.*negative.*earlier/i)

// Preserve the shared formatter explanation from the presentation task.
for (const phrase of [
  "The [shared ETA formatter](../../src/status/eta.ts) decides both the words shown and the structured promise recorded beside them.",
  `A displayed "about" number gives the rounded midpoint; "at most" gives the rounded upper bound.`,
  `Conditional text such as "after your Go" or "after you decide" starts only at that decision and shows no upper cap, so it records no upper bound.`,
  "At-most-only text shows no midpoint.",
  "Short labels keep the same start condition and Live or Done target while carrying only the number they display",
  "without changing the existing raw estimates or wording",
  "[Presentation checks](../../deploy/tests/eta-presentation.ts) compare those values with the actual full and short strings",
]) need(estimates.includes(phrase), `quests.md must preserve the formatter explanation: ${phrase}`)

// Implementation and focused proof links for original and current estimates.
const links = [
  "../../src/status/eta.ts",
  "../../src/eta-observation.ts",
  "../../src/first-eta.ts",
  "../../src/eta-seen.ts",
  "../../src/main.ts",
  "../../src/engine/delete.ts",
  "../../deploy/eta-cli.ts",
  "../../deploy/tests/eta-presentation.ts",
  "../../deploy/tests/eta-observation.ts",
  "../../deploy/tests/first-eta.ts",
  "../../deploy/tests/eta-seen-routes.ts",
  "../../deploy/tests/eta-cli-seen.ts",
  "../../deploy/tests/eta-handbook.ts",
]
for (const href of links) {
  need(estimates.includes(`](${href})`), `What an estimate promises must link ${href}`)
  need(existsSync(resolve(root, "docs/product", href)), `ETA guide link target is missing: ${href}`)
}

// Contractual distinctions the guide must keep clear.
for (const [topic, re] of [
  ["first numeric owner presentation", /first numeric estimate the owner actually sees[\s\S]*saved as private evidence/i],
  ["current forecast changes separately", /separate from the changing forecast[\s\S]*current forecast as it changes/i],
  ["displayed midpoint or upper-only promise", /`middleMin` when "about" is shown[\s\S]*`upperMin` when "at most" is shown[\s\S]*upper-only text has no midpoint/i],
  ["conditional start", /conditional `start`[\s\S]*`shown`[\s\S]*`go`[\s\S]*`decision`/i],
  ["delivery target", /delivery `target`[\s\S]*`live`[\s\S]*`done`/i],
  ["estimator version", /estimator `version`[\s\S]*ETA_ESTIMATOR_VERSION/i],
  ["observation timestamp and channel", /`at` timestamp and presenting channel[\s\S]*`page`[\s\S]*`cli`[\s\S]*`api`/i],
  ["excluded unknown estimates, guests and background calculations", /Unknown or too-early estimates[\s\S]*guests[\s\S]*background calculations not presented to the owner are excluded/i],
  ["immutable original through later revisions", /immutable through later forecasts, concurrent acknowledgements, replanning, retries, pauses, restarts, delivery/i],
  ["compatible additive persistence without rewriting history", /adds a private record without rewriting older quest history/i],
  ["permanent deletion", /permanent quest \[deletion\][\s\S]*removes the evidence/i],
  ["authorized page, CLI and explicit API presentation", /same-origin owner page acknowledges through `\/eta\/seen`[\s\S]*command line[\s\S]*`\/api\/eta\/seen`/i],
  ["excluded ordinary reads and guest or member views", /Ordinary reads[\s\S]*record nothing[\s\S]*guest or member views neither show ETA evidence nor change it/i],
  ["unavailable or refused observations", /denied, malformed or stale acknowledgement stores nothing[\s\S]*storage is unavailable[\s\S]*retryable service error[\s\S]*command line ignores the failed acknowledgement instead of failing or retrying a stale estimate/i],
  ["missing legacy evidence is not reconstructed", /no saved original[\s\S]*leaves that history absent instead of reconstructing it from the current quest, forecast or timestamps/i],
  ["trusted audit access without exposing private storage", /Trusted server-side audit code[\s\S]*`firstEta\(quest\)`[\s\S]*never added to quest documents, member projections, API state, history, streams or pages[\s\S]*no private storage location/i],
] as const) need(re.test(estimates), `What an estimate promises must explain ${topic}`)

// The linked formatter keeps displayed evidence separate from raw estimates.
const eta = read("src/status/eta.ts")
for (const marker of [
  "export const ETA_ESTIMATOR_VERSION",
  "export type EtaPresentation",
  "middleMin?: number",
  "upperMin?: number",
  'start: "shown" | "go" | "decision"',
  'target: "live" | "done"',
  "version: string",
  "if (q.small || opts.guest || opts.archived) return undefined",
  'if (q.state === "delivered" || q.state === "stopped" || q.state === "stuck" || q.state === "paused")',
  "const short = est.atMostOnly ? `at most ${highStr}` : `about ${midStr}`",
  'const version = `${forecast.estimationVersion === "baseline" ? "eta-1" : ETA_ESTIMATOR_VERSION}:${est.way}`',
  "presentation,",
  "shortPresentation,",
]) need(eta.includes(marker), `src/status/eta.ts is missing documented formatter behavior: ${marker}`)

// Observations come only from the exact formatted presentation and server-owned metadata.
const observation = read("src/eta-observation.ts")
for (const marker of [
  'export type EtaSeen = { quest: string; form: "full" | "short"; text: string }',
  "Reflect.ownKeys(body).length !== 3",
  "if (!q || (project !== undefined && q.project !== project)) return false",
  "if (!workspace || workspace.archived) return false",
  "for (const now of [at, at - ETA_STEP_MS])",
  "if (!est?.known) continue",
  "if (body.text !== (full ? est.text : est.short)) continue",
  "const shown = full ? est.presentation : est.shortPresentation",
  "if (!shown || (shown.middleMin === undefined && shown.upperMin === undefined)) continue",
  "return !!await recordFirstEta({ ...shown, at, source })",
]) need(observation.includes(marker), `src/eta-observation.ts is missing documented observation behavior: ${marker}`)

// The store keeps the first accepted observation privately and compatibly.
const store = read("src/first-eta.ts")
for (const marker of [
  'export type FirstEta = EtaPresentation & { at: number; source: "page" | "cli" | "api" }',
  'const namespace = "first_eta"',
  "const observations = () => privateTable<FirstEta>(namespace)",
  "Copy only presentation fields",
  "if (existing) return existing",
  "const winner = await createPrivateOnce(namespace, id, candidate)",
  "/** Trusted audit only. Never infer historical evidence from the current quest. */",
  "export function firstEta(quest: string): FirstEta | undefined",
  "if (exists(quest)) return observation(observations().get(quest), quest)",
  "export function forgetDeletedEta(quest: string)",
]) need(store.includes(marker), `src/first-eta.ts is missing documented store behavior: ${marker}`)
need(store.replace(/\s+/g, " ").includes("if (deletedQuests().has(quest)) { observations().del(quest) forgetEtaReceipts(quest) }"),
  "permanent deletion must clear both the first estimate and the delivery receipts")
need(!read("src/schema.ts").includes("first_eta"), "private first ETA evidence must stay out of the document schema")
need(!read("src/types.ts").includes("firstEta"), "private first ETA evidence must stay out of Quest documents")

const deletion = read("src/engine/delete.ts")
need(deletion.includes('import { forgetDeletedEta } from "../first-eta.ts"'), "permanent deletion must clean first ETA evidence")
need((deletion.match(/forgetDeletedEta\(questId\)/g)?.length ?? 0) >= 2, "permanent deletion must clean first ETA evidence on direct and repeated deletion")

// Only authorized page, CLI and explicit API presentations reach the observer.
const main = read("src/main.ts")
need(main.includes('"/eta/seen": { POST: route(readyOnly(withOrigin(withOwner(notStopping(({ r }) => etaSeen(r, "page")))))) }'),
  "page acknowledgement route must require ready, origin, owner and no stopping")
need(main.includes('"/api/eta/seen": apiPost(({ r }, p) => etaSeen(r, r.headers.get("X-Ichor-CLI") === "1" ? "cli" : "api", p?.id))'),
  "API acknowledgement route must distinguish CLI and explicit API channels")
need(main.includes('if (!bearer(ctx.r)) return wrong(401, "Send the key of this Ichor as bearer.")'),
  "API acknowledgement route must require the Ichor bearer key")

const seen = read("src/eta-seen.ts")
for (const marker of [
  "const limit = 4096",
  "if (!isSeen(body)) return empty(400)",
  'if (params.has("project"))',
  'if ("status" in q) return empty(q.status)',
  "if (q.id !== body.quest || (project !== undefined && project !== q.project)) return empty(404)",
  "return empty(await observeEta(body, source, project) ? 204 : 400)",
  'return new Response(null, { status: 503, headers: { "retry-after": "2" } })',
]) need(seen.includes(marker), `src/eta-seen.ts is missing documented route behavior: ${marker}`)

const cli = read("deploy/eta-cli.ts")
for (const marker of [
  "if (!id || !eta?.known || !eta.text) return",
  "const shown = eta.presentation",
  "if (shown && (shown.quest !== id || (shown.middleMin === undefined && shown.upperMin === undefined))) return",
  'url + "/api/eta/seen" + scope',
  '"X-Ichor-CLI": "1"',
  'body: JSON.stringify({ quest: id, form: "full", text: eta.text })',
  "signal: AbortSignal.timeout(1_000)",
  "A missed acknowledgement must never fail the command or retry a stale forecast.",
]) need(cli.includes(marker), `deploy/eta-cli.ts is missing documented acknowledgement behavior: ${marker}`)
need(cli.indexOf("process.stdout.write") >= 0 && cli.indexOf("process.stdout.write") < cli.indexOf("await Promise.all(estimates"),
  "CLI must print before acknowledging the full estimate")
const runner = read("deploy/ichor.ts")
need((runner.match(/printWithEtas\(/g)?.length ?? 0) >= 3, "CLI must acknowledge estimates printed by state, quest and watch output")

for (const rel of [
  "deploy/tests/eta-presentation.ts",
  "deploy/tests/eta-observation.ts",
  "deploy/tests/first-eta.ts",
  "deploy/tests/eta-seen-routes.ts",
  "deploy/tests/eta-cli-seen.ts",
]) need(read(rel).trim().length > 0, `${rel} must contain the focused ETA proof`)

// The generated reference must match the combined source routes and kinds.
checkProductDocs()
const reference = read("docs/product/reference.md")
need(reference.includes("This page is generated by [the reference tool](../../deploy/product-docs.ts)."),
  "reference.md must keep its generated marker")
need(reference.includes("| `workspace-quest` | `#w/:workspace/quest/:quest` | Owner, member |"),
  "reference.md must keep the quest page route")

console.log("ETA handbook links, formatter distinctions, private audit access and reference generation checks passed.")
