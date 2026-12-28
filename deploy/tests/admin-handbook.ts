import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { checkApproval } from "../capability-docs.ts"

const root = resolve(import.meta.dir, "../..")
const read = (path: string) => readFileSync(resolve(root, path), "utf8")
const access = read("docs/product/access.md")
const recovery = read("docs/product/recovery.md")

function section(page: string, title: string) {
  const parts = page.split("\n## " + title + "\n")
  assert.equal(parts.length, 2, `Expected one section named ${title}`)
  return parts[1]!.split("\n## ")[0]!
}

function links(body: string, paths: string[]) {
  for (const path of paths) {
    assert.ok(body.includes(`](../../${path})`), `Missing handbook link to ${path}`)
    assert.ok(read(path).trim(), `Empty source or check at ${path}`)
  }
}

// Reuse the registry's checks for the original decision, budget and protected limits.
checkApproval(recovery)
assert.equal(recovery.split('<a id="option-c"></a>').length, 2)
const approval = section(recovery, "Major changes to Ichor").split('<a id="option-c"></a>')[1]!
assert.ok(approval.includes("[Q134](https://ichor.mariogk.com/ichor/134)"))
assert.ok(approval.includes("](access.md#who-can-change-a-control)"))
assert.match(approval, /God chat integration \(Q135\).*standing policy controls \(Q136\).*Q137.*background scheduler/)

const execution = section(access, "Who can change a control")
assert.ok(execution.includes("](recovery.md#option-c)"))
assert.ok(execution.includes("](recovery.md#verify-an-administrative-change)"))
assert.match(execution, /before each change.*live session, role, target and allowed values/)
assert.match(execution, /Human confirmation applies once to that exact preview and revision/)
assert.match(execution, /authenticated private connection.*out of shared chat/)
assert.match(execution, /exclude raw orders, keys, credentials and the owner bearer token/)
links(execution, [
  "src/admin/origin.ts", "src/capabilities/access.ts", "src/allow.ts",
  "src/orders/quest-deadline.ts", "deploy/tests/quest-deadline-store.ts",
  "deploy/tests/capability-preview.ts", "deploy/tests/project-owner-live.ts",
])

const repair = section(recovery, "Verify an administrative change")
assert.match(repair, /View setting.*private history.*independently reads back/)
assert.match(repair, /originating device.*verified acknowledgement/)
assert.match(repair, /receipt was lost.*restarted.*without repeating the effect.*uncertain result/)
assert.match(repair, /Undo.*current access and the saved revision.*preserves the newer edit/)
assert.ok(repair.includes("](#recover-a-deadline-edit)"))
links(repair, ["src/admin-device-protocol.ts", "src/web/settings/save.ts", "deploy/tests/settings.ts"])
console.log("Checked option C limits, Q134 permissions, private verification and recovery links.")
