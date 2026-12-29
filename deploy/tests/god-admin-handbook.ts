import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { checkApproval } from "../capability-docs.ts"

const read = (path: string, from = ".") => readFileSync(resolve(import.meta.dir, "../../docs/product", from, path), "utf8")
checkApproval(read("recovery.md"))
assert.ok(read("recovery.md").includes('<a id="option-c"></a>'))

function bodyOf(page: string, title: string) {
  const parts = read(page).split("\n## " + title + "\n")
  assert.equal(parts.length, 2, `${page} needs one section on ${title}`)
  return parts[1]!.split("\n## ")[0]!
}

function checkLinks(page: string, body: string, links: string[]) {
  for (const link of links) {
    assert.ok(body.includes(`](${link})`), `${page} needs a link to ${link}`)
    assert.ok(read(link.split("#")[0]!, dirname(page)).trim(), `Empty file at ${link}`)
  }
}

function section(page: string, title: string, links: string[]) {
  const body = bodyOf(page, title)
  assert.match(body, /December 27, 2026 option C approval\]\(recovery.md#option-c\).*\[Q135\]\(https:\/\/ichor.mariogk.com\/ichor\/135\)/)
  checkLinks(page, body, ["capabilities.md", "access.md#who-can-change-a-control", "models.md",
    "recovery.md#verify-an-administrative-change", "../../src/admin/intake.ts", "../../src/admin/mcp-contract.ts",
    "../../deploy/tests/god-admin-handbook.ts", ...links])
  return body
}

const chat = section("conversation.md", "Manage a setting in God chat", [
  "automation.md#schedule-a-wish", "planning.md#discuss-a-change-without-applying-it",
  "../../src/admin/execute.ts", "../../src/web/game/admin.tsx",
  "../../src/admin/mcp-catalog.ts", "../../src/god/admin-catalog.ts", "../../src/god/admin-intent.ts",
  "../../src/god/admin-proposal.ts", "../../src/god/shared.ts", "../../deploy/tests/god-admin-discovery.ts",
  "../../deploy/tests/god-admin-intent.ts", "../../deploy/tests/god-wish-delivery.ts",
  "../../deploy/tests/admin-device.ts", "../../deploy/tests/admin-recovery.ts",
])
assert.deepEqual(chat.match(/ichor_\w+/g)?.sort(),
  ["ichor_execute", "ichor_explain", "ichor_inspect", "ichor_preview", "ichor_search"])
assert.match(chat, /Questions and quoted examples change nothing/)
assert.match(chat, /Why did it switch\?.*evidence.*unknown/)
assert.match(chat, /What would happen if I changed it\?.*without saving.*asks which/)
assert.match(chat, /Stop switching models when I run out of quota.*Go on with another → Ask me/)
assert.match(chat, /one-off request.*without creating a coding quest.*schedule a wish.*edit an existing .*to-do/)
assert.match(chat, /protected step.*who must act.*control.*without revealing private values/)
assert.match(chat, /every target.*risk.*exact preview and revision once.*expires after five minutes.*fresh preview/)
assert.match(chat, /reads back the result.*verified receipt.*Only you see your private cards.*originating device.*read it back.*same connection/)
assert.match(chat, /Undo that.*private receipt/)
assert.match(chat, /View setting.*reload.*Undo.*rechecks access.*revision.*verifies.*newer edit stays intact/)
assert.match(chat, /None authorizes or enables a standing policy/)

assert.match(chat, /private message.*target and exact value.*don’t need control IDs or JSON/)
assert.match(chat, /Plan first.*read-only for settings/)
for (const example of [
  "Party model to codex/gpt-6.3-astra", "Angel model to codex/gpt-6.3-astra",
  "main branch to develop", "repository to https://example.org/repo.git",
  "live version address to https://example.org/health", "quiet hours start time to 23:10",
  "quiet hours end time to 06:30", "quiet hours from 23:10 to 06:30 on this phone",
  "Turn off care at night", "my Inbox priority to High",
]) assert.ok(chat.includes(example), `Missing ordinary request example: ${example}`)
assert.match(chat, /both times together.*phone’s time zone.*one change/)
assert.match(chat, /separate messages.*coding wish continues exactly once.*ambiguous message.*changes nothing until you clarify/)
assert.match(chat, /without exposing saved values, hidden targets or session details/)
assert.match(chat, /checks the proposed scope and value.*cannot pick a hidden target, guess a value, grant access or confirm/)

const recovery = bodyOf("recovery.md", "Verify an administrative change")
checkLinks("recovery.md", recovery, [
  "conversation.md#manage-a-setting-in-god-chat", "../../src/admin/intake.ts", "../../src/admin/execute.ts",
  "../../deploy/tests/god-admin-confirmation.ts", "../../deploy/tests/admin-device.ts", "../../deploy/tests/admin-recovery.ts",
])
assert.match(recovery, /clarification.*exact target and value.*protected action.*original control.*who must act/)
assert.match(recovery, /stale request.*private .*Confirm.*five minutes.*fresh preview.*exact revision/)
assert.match(recovery, /originating device.*original connection.*After reconnecting/)
assert.match(recovery, /both times.*verified receipt.*original phone.*From.*23:10.*To.*06:30.*before retrying/)
assert.match(recovery, /Undo.*verified reversible change.*current access.*saved revision.*preserves the newer edit/)

const plan = section("planning.md", "Discuss a change without applying it", [
  "automation.md", "conversation.md#manage-a-setting-in-god-chat",
  "../../src/god/brainstorm-turn.ts", "../../deploy/tests/brainstorm-god.ts",
])
assert.match(plan, /Plan first.*read-only.*quoted example.*changes no setting.*Start.*cannot confirm/)
assert.match(plan, /one-off change.*ordinary God chat.*send the request yourself/)
assert.match(plan, /policy proposal.*No standing policy is enabled by default.*Neither the .*chat tools.*can authorize one/)
assert.match(plan, /separate owner authorization.*workspace.*budget and duration/)
assert.match(plan, /no approval for spending, key operations, sign-in changes, deletion of owner data or bypassing release gates/)

const evidencePage = "../god-admin-evidence.md"
const evidenceLink = evidencePage + "#signed-in-administration"
checkLinks("conversation.md", chat, [evidenceLink, "../../deploy/tests/god-admin-journey.ts"])
assert.match(chat, /Set my Enter key to insert a new line.*manual change away and back.*fresh preview/)
const access = bodyOf("access.md", "Who can change a control")
checkLinks("access.md", access, [evidenceLink, "recovery.md#option-c",
  "recovery.md#verify-an-administrative-change", "../../deploy/tests/admin-device.ts"])
assert.match(access, /protected step.*original control.*required approval/)
for (const guide of [chat, access]) {
  assert.match(guide, /Device receipts and their Undo are available only on the original connection/)
}

const evidence = bodyOf(evidencePage, "Signed-in administration")
checkLinks(evidencePage, evidence, [
  "product/conversation.md#manage-a-setting-in-god-chat", "product/access.md#who-can-change-a-control",
  "product/recovery.md#option-c", "product/recovery.md#verify-an-administrative-change",
  "../deploy/god-admin-cases.ts", "../deploy/god-admin-browser-cases.ts", "../deploy/god-admin-journey.ts",
  "../deploy/tests/god-admin-case-coverage.ts", "../deploy/tests/god-admin-all.ts",
  "../deploy/tests/god-admin-journey.ts", "../deploy/tests/admin-policy-journey.ts",
])
const reports = evidence.split("### Owner reports\n")[1]?.split("\n### ")[0] ?? ""
assert.match(reports, /de60fcbc4.*6\/12/)
assert.match(reports, /c8ef1385d.*10\/12/)
assert.match(reports, /reconstructed wording.*reconstructed fixtures/)
assert.match(evidence, /### Measured results\n\n.*SHA.*exit code.*actual output.*reproduced totals separate from owner reports/)
assert.match(evidence, /git checkout --detach de60fcbc4.*git checkout --detach c8ef1385d/)
assert.match(evidence, /Copy only.*Leave historical application code intact/)
assert.ok(evidence.includes("`bun deploy/god-admin-journey.ts --owner-only --width=360`"))
assert.ok(evidence.split("\n").includes("bun deploy/god-admin-journey.ts"))
for (const name of ["ichor-mcp-catalog", "god-admin-discovery", "admin-writers", "admin-device",
  "capability-audit", "god-admin-intent", "god-admin-journey", "god-admin-all", "god-admin-case-coverage",
  "admin-policy-journey", "god-admin-handbook", "product-docs"]) {
  assert.ok(evidence.split("\n").includes(`bun deploy/tests/${name}.ts`), `Missing separate command for ${name}`)
}
assert.match(evidence, /Party and fallback without live grants/)
assert.match(evidence, /independent wording review.*independent visual review.*vision-capable reviewer.*Flash Angel/)
assert.match(evidence, /Deterministic provider replies.*Loopback services.*Simulated subscriptions.*physical phone.*iPhone Safari unverified/)
console.log("Checked option C, private confirmation and recovery, read-only planning and signed-in evidence.")
