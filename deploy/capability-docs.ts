/** Publish static metadata only. No context, adapter calls, observations or choice values. */
import { registry, exclusions, sourceKey } from "../src/capabilities/registry.ts"
import type { Entry } from "../src/capabilities/types.ts"
import * as workspace from "../src/capabilities/workspace.ts"
import * as fleet from "../src/capabilities/fleet.ts"
import * as work from "../src/capabilities/work.ts"
import * as policies from "../src/capabilities/policies.ts"
import * as personal from "../src/capabilities/personal.ts"
import * as actions from "../src/capabilities/actions.ts"
import { looksSecret } from "../src/secret.ts"

const domains = [
  ["workspace", "Choose models, set limits or configure workspace delivery", workspace],
  ["fleet", "Check worker capacity or manage rentals", fleet],
  ["work", "Manage people, files, memory, skills and routines", work],
  ["policies", "Manage standing policies", policies],
  ["personal", "Adjust personal and device preferences", personal],
  ["actions", "Navigate, chat or move a quest forward", actions],
] as const
const audience = { owner: "global owner", projectOwner: "project Owner", member: "member", own: "only you", all: "all" }
const code = (s: string) => "`" + s + "`"
const anchor = (id: string) => '<a id="' + id + '"></a>'
const excluded = (key: string) => "excluded-" + key.replace(":", "--field--")
function destination(link: string) {
  if (link.startsWith("#settings/")) return "[Open Settings](https://ichor.mariogk.com/" + link + ")"
  return code(link)
}

const guidance: Record<string, string> = {
  "setting.god.models.fallback": "Only Ask me (`ask`) can run under a [standing policy](automation.md#standing-policies).",
  "setting.god.models.party": "A [standing policy](automation.md#standing-policies) can select only a reviewed, allowed and available Party route.",
  "control.policy.inspect": "Only the global owner can manage [standing policies](automation.md#standing-policies) in private workspace Settings.",
  "order.quest.retryPreview": "Workspace members can [preview a retry](recovery.md#preview-try-again) on a stuck quest. For a stopped quest, only the global owner or requester can retry. Confirmation in Ichor belongs to the viewer and the exact quest and task state they reviewed.",
  "order.brainstorm.reviewed": "Only the draft author can record a [Plan first comparison](planning.md#compare-reviews-before-start). The review stays out of shared chat.",
  "order.quest.deadline": "Only the global owner can see or change the [deadline](access.md#quest-deadline-privacy). After a conflict, [compare the saved deadline with your draft](recovery.md#recover-a-deadline-edit).",
}

function detail(e: Entry) {
  return [
    anchor(e.id), "### " + e.title,
    e.description === e.consequences.join(" ") ? "" : e.description,
    "- **Where** " + destination(e.link) + " · " + e.scope + " · " + (e.audience === "own" && e.scope === "quest" ? "own quests" : audience[e.audience]),
    ...(guidance[e.id] ? ["- **Access** " + guidance[e.id]] : []),
    "- **Choices** " + (e.choices.map(c => c.label).join(" · ") || "No fixed list"),
    "- **Effect** " + e.consequences.join(" "),
    "- **Risk** " + e.risk + " · **Reversibility** " + e.reversibility + " · **Policy eligible** " + (e.policyEligible ? "yes" : "no"),
    "- **Sources** " + e.sources.map(s => code(sourceKey(s))).join(", "),
  ].join("\n")
}

export function capabilityDocs() {
  const lines = [
    "# Find an Ichor control",
    "[Handbook](README.md) · [Permission tables](reference.md) · [Approval limits](recovery.md#option-c) · [Exclusions](#exclusions)",
    "Choose a task below or search this page for a control or synonym. Global Settings links open Ichor. For workspace routes, replace `{project}` or `:workspace` and any quest placeholder with the corresponding IDs in Ichor. A lone `#` opens home.",
    "## How to read a result",
    "**Current** is the saved choice or observed state. **Effective** is what applies after inheritance, overrides and availability checks. For example, a quest can override a workspace model. Check the evidence, observation time and freshness. A stale quota sample cannot prove capacity. Device preferences need verified evidence from that device. Missing evidence leaves the result unknown.",
    "The audience is a starting point. [Access checks](../../src/capabilities/access.ts) also consider the session, workspace, target and privacy. Choices list static labels only. Check the control for available options and current restrictions.",
    "The [read-only registry](../../src/capabilities/registry.ts) supports [inspection](../../src/capabilities/read.ts) and [comparing proposals](../../src/capabilities/preview.ts). A preview writes nothing. Risk and reversibility describe the underlying operation. Manual means restoring the prior choice yourself, undo indicates a reversal path and none means no reversal is specified. Policy eligibility grants no authority.",
    "## Find by intent",
  ]
  const sections: string[] = []
  for (const [id, title, domain] of domains) {
    const entries = registry.filter(e => domain.entries.includes(e))
    lines.push(anchor(id) + "\n### " + title + "\n\n" + entries.map(e =>
      "- [" + e.title + "](#" + e.id + ") · " + e.scope + (e.aliases.length ? " — " + e.aliases.join(", ") : "")).join("\n"))
    sections.push("## " + title, ...entries.map(detail))
  }
  lines.push(...sections, anchor("exclusions") + "\n## Exclusions",
    "Internal steps serve Ichor itself. Protected steps stay in their original interface.",
    ...exclusions.map(x => {
      const key = sourceKey(x.source)
      return anchor(excluded(key)) + "\n**" + code(key) + "** (" + x.kind + ") — " + x.reason
    }),
    "## Verify coverage",
    "See [Settings coverage before release](delivery.md#settings-coverage-before-release) for the automatic check and the separate [writer tests](../../deploy/tests/admin-writers.ts) that verify saved changes.",
    "For quest 131, the independent Flash Angel must check coverage, diagnostic evidence, authorization and unchanged state after inspection and previews. The integrated campaign still needs phone, WebKit, desktop and safe beta checks before claiming the full workflow works.",
    "Run `bun deploy/product-docs.ts --write` to refresh this [generated guide](../../deploy/capability-docs.ts). See the [handbook checks](../../deploy/tests/capability-docs.ts), [independent inventory](../../deploy/tests/capability-audit.ts), [permission and evidence checks](../../deploy/tests/capability-read.ts) and [preview checks](../../deploy/tests/capability-preview.ts).")
  const body = lines.join("\n\n") + "\n"
  if (looksSecret(body)) throw Error("Possible secret in capability metadata")
  return body
}

export function checkCapabilities(body: string, expected = capabilityDocs()) {
  const anchors = [...body.matchAll(/<a id="([^"]+)"><\/a>/g)].map(m => m[1]!)
  const ids = new Set(anchors)
  if (ids.size !== anchors.length) throw Error("Duplicate capability anchor")
  for (const [, id] of body.matchAll(/\]\(#([^)]+)\)/g))
    if (!ids.has(id!)) throw Error("Broken capability anchor " + id)
  for (const e of registry) {
    if (!ids.has(e.id) || !body.includes("](#" + e.id + ")")) throw Error("Missing capability " + e.id)
  }
  for (const x of exclusions) {
    const key = sourceKey(x.source)
    if (!ids.has(excluded(key)) || !body.includes(code(key) + "** (" + x.kind + ") — " + x.reason))
      throw Error("Missing exclusion " + key)
  }
  if (body !== expected) throw Error("Stale capabilities.md. Run bun deploy/product-docs.ts --write")
}

export function checkApproval(body: string) {
  const decision = body.split('id="option-c"')[1]?.split("\n## ")[0] ?? ""
  for (const phrase of ["December 27, 2026", "https://ichor.mariogk.com/ichor/131",
    "C i really like C, make it work great and test a lot", "autonomous administration only within explicitly authorized scoped policies and budgets",
    "No standing policy is enabled by default", "no approval for spending, key operations, sign-in changes, deletion of owner data or bypassing release gates",
    "read-only registry"]) if (!decision.includes(phrase)) throw Error("Missing option C scope: " + phrase)
}
