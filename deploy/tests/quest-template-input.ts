/**
 * Regression checks for reusing a delivered Victory quest as an editable Plan first draft.
 * Runs with: bun deploy/tests/quest-template-input.ts
 */
import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spyOn } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { moves } from "../../src/rights.ts"
import type { Project, Quest, Undo, User } from "../../src/types.ts"
import { peekPlanInput } from "../../src/web/composer.tsx"
import { Brainstorm } from "../../src/web/game/brainstorm.tsx"
import * as kit from "../../src/web/game/kit.tsx"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import {
  canUseQuestTemplate,
  clearTemplateDraft,
  formatQuestTemplate,
  MAX_PLAN_TEXT,
  openTemplateDraft,
  parseQuestTemplateResponse,
  readTemplateDraft,
  replaceTemplateDraft,
  saveTemplateDraft,
  seedTemplateDraft,
  templateExceedsLimit,
  templateIdRecoveryKey,
  templateRecoveryKey,
  type TemplateStorage,
} from "../../src/web/game/quest-template.ts"
import { useLiveStore } from "../../src/web/live.ts"
import { readerKey, saveReplyDraft } from "../../src/web/reply-draft.ts"
import { NOW, project as sample } from "../made-up.ts"

function memoryStorage() {
  const data = new Map<string, string>()
  const storage: TemplateStorage & Storage = {
    get length() { return data.size },
    clear() { data.clear() },
    key(index: number) { return [...data.keys()][index] ?? null },
    getItem(key: string) { return data.get(key) ?? null },
    setItem(key: string, value: string) { data.set(key, value) },
    removeItem(key: string) { data.delete(key) },
  }
  return { data, storage }
}

const owner: User = { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: NOW }
const member: User = { id: "maya", name: "Maya", email: "maya@example.invalid", role: "member", at: NOW }
const guestUser: User = { id: "guest-1", name: "Guest", email: "guest@example.invalid", role: "guest", at: NOW }
const project: Project = { ...sample, id: "p-tpl", name: "Template Workspace", archived: undefined }
const archivedProject: Project = { ...project, archived: NOW }
const otherProject: Project = { ...project, id: "p-other", name: "Other Workspace" }

const delivered: Quest = {
  id: "q-tpl-1",
  n: 117,
  project: project.id,
  title: "Ship template flow",
  goal: "Reuse delivered quest details safely.",
  state: "delivered",
  round: 1,
  at: NOW - 60_000,
  ended: NOW,
}

const undone: Undo = {
  state: "taken",
  at: NOW,
  found: { main: "made-up", can: "yes", newer: [], data: "no", payments: "no" },
}

// --- 1. Eligibility rules ---
assert.equal(canUseQuestTemplate(delivered, { me: owner, project }), true)
assert.equal(canUseQuestTemplate(delivered, { me: owner }), true)
assert.equal(canUseQuestTemplate(delivered, { me: member, project }), true)
assert.equal(canUseQuestTemplate(delivered, { me: member }), false, "member needs workspace access")
assert.equal(canUseQuestTemplate(delivered, { me: owner, guest: true, project }), false, "guest view hidden")
assert.equal(canUseQuestTemplate(delivered, { me: guestUser, project }), false, "guest role hidden")
assert.equal(canUseQuestTemplate(delivered, { me: undefined, project }), false, "signed-out hidden")
assert.equal(canUseQuestTemplate(delivered, { me: owner, locked: true, project }), false, "locked view hidden")
assert.equal(canUseQuestTemplate(delivered, { me: owner, project: archivedProject }), false, "archived workspace hidden")
assert.equal(canUseQuestTemplate(delivered, { me: owner, project: otherProject }), false, "mismatched workspace hidden")
assert.equal(canUseQuestTemplate({ ...delivered, project: "" }, { me: owner, project }), false, "missing project hidden")
assert.equal(canUseQuestTemplate({ ...delivered, may: moves({ by: "maya", state: "delivered" }, "maya") }, { me: owner, project }), false, "restricted q.may hidden")
assert.equal(canUseQuestTemplate({ ...delivered, may: [] }, { me: member, project }), false, "empty q.may still restricted")
assert.equal(canUseQuestTemplate({ ...delivered, undo: undone }, { me: owner, project }), false, "undone quest hidden")
assert.equal(canUseQuestTemplate({ ...delivered, state: "working" }, { me: owner, project }), false, "non-delivered quest hidden")

// --- 2. Payload parsing and formatting ---
assert.deepEqual(
  parseQuestTemplateResponse(JSON.stringify({ brief: "  Line 1\r\nLine 2  ", checks: [" Check A\r\n", "  ", "Check B"] })),
  { brief: "Line 1\nLine 2", checks: ["Check A", "Check B"] },
)
assert.equal(
  formatQuestTemplate({ brief: "Build it.", checks: [] }),
  "Build it.",
)
const formatted = formatQuestTemplate({ brief: "Build it.", checks: ["First check", "Second check"] })
assert.equal(formatted, "Build it.\n\nProof required\n1. First check\n2. Second check")
assert.equal(formatted.match(/Proof required/g)?.length, 1)
assert.equal(
  formatQuestTemplate({ brief: "", checks: ["Only check"] }),
  "Proof required\n1. Only check",
)

const longBrief = "x".repeat(MAX_PLAN_TEXT + 250)
const parsedLong = parseQuestTemplateResponse(JSON.stringify({ brief: longBrief, checks: ["Verify full length"] }))
const formattedLong = formatQuestTemplate(parsedLong)
assert.ok(formattedLong.length > MAX_PLAN_TEXT, "must never silently truncate")
assert.ok(formattedLong.startsWith(longBrief))
assert.equal(templateExceedsLimit(formattedLong), true)
assert.equal(templateExceedsLimit("a".repeat(MAX_PLAN_TEXT)), false)

for (const bad of [
  undefined,
  "",
  "{",
  "[]",
  JSON.stringify({ brief: 123, checks: [] }),
  JSON.stringify({ brief: "ok", checks: [42] }),
  JSON.stringify({ brief: "   ", checks: ["  "] }),
]) {
  assert.throws(() => parseQuestTemplateResponse(bad))
}

// --- 3. Recovery key isolation ---
const kOwnerQ1 = templateRecoveryKey(owner.id, project.id, delivered.id)
const kOwnerQ2 = templateRecoveryKey(owner.id, project.id, "q-tpl-2")
const kOtherWs = templateRecoveryKey(owner.id, otherProject.id, delivered.id)
const kOtherUser = templateRecoveryKey(member.id, project.id, delivered.id)
const kDirect = templateIdRecoveryKey(owner.id, project.id, "tpl-id-1")
const ordinaryOrigin = JSON.stringify(["plan", owner.id, "new " + project.id])
const ordinaryScope = JSON.stringify(["plan", owner.id, "scope tpl-id-1"])
assert.equal(new Set([kOwnerQ1, kOwnerQ2, kOtherWs, kOtherUser, kDirect, ordinaryOrigin, ordinaryScope]).size, 7)

// --- 4. Fresh IDs, preserving unsent edits, and one-time seeding ---
{
  const { storage } = memoryStorage()
  let seq = 0
  const nextId = () => `tpl-${++seq}`

  // First open creates a fresh unseeded record.
  const first = openTemplateDraft({ key: kOwnerQ1, freshText: "Initial copy", makeDraftId: nextId, storage, now: 100 })
  assert.equal(first.preserved, false)
  assert.deepEqual(first.active, { id: "tpl-1", text: "Initial copy" })
  assert.equal(first.fresh, undefined)
  assert.equal(readTemplateDraft(kOwnerQ1, storage)?.seeded, false)

  // Reopening before seeding creates a brand-new ID rather than sticking on the unseeded copy.
  const beforeSeed = openTemplateDraft({ key: kOwnerQ1, freshText: "Updated copy", makeDraftId: nextId, storage, now: 150 })
  assert.equal(beforeSeed.preserved, false)
  assert.equal(beforeSeed.active.id, "tpl-2")

  // Seed once into composer.
  let composerText = ""
  const s1 = seedTemplateDraft({
    recoveryKey: kOwnerQ1,
    template: beforeSeed.active,
    currentText: composerText,
    write: text => { composerText = text },
    storage,
    now: 200,
  })
  assert.equal(s1.seeded, true)
  assert.equal(composerText, "Updated copy")
  assert.equal(readTemplateDraft(kOwnerQ1, storage)?.seeded, true)

  // Clearing to "" must never trigger re-seeding.
  composerText = ""
  saveTemplateDraft(kOwnerQ1, { id: "tpl-2", text: "", seeded: true, updated: 250 }, storage)
  const s2 = seedTemplateDraft({
    recoveryKey: kOwnerQ1,
    template: beforeSeed.active,
    currentText: composerText,
    write: text => { composerText = text },
    storage,
    now: 260,
  })
  assert.equal(s2.seeded, false)
  assert.equal(composerText, "")

  // Cleared draft allows a fresh open with a new ID.
  const afterClear = openTemplateDraft({ key: kOwnerQ1, freshText: "Third copy", makeDraftId: nextId, storage, now: 300 })
  assert.equal(afterClear.preserved, false)
  assert.equal(afterClear.active.id, "tpl-3")

  // Seed and edit; reopening must preserve unsent edits and offer a fresh copy without overwriting storage.
  composerText = ""
  seedTemplateDraft({
    recoveryKey: kOwnerQ1,
    template: afterClear.active,
    currentText: composerText,
    write: text => { composerText = text },
    storage,
    now: 310,
  })
  composerText = "My unsent edits"
  const reopened = openTemplateDraft({
    key: kOwnerQ1,
    freshText: "Brand new duplicate",
    makeDraftId: nextId,
    existingText: id => (id === "tpl-3" ? composerText : ""),
    storage,
    now: 320,
  })
  assert.equal(reopened.preserved, true)
  assert.deepEqual(reopened.active, { id: "tpl-3", text: "My unsent edits" })
  assert.deepEqual(reopened.fresh, { id: "tpl-4", text: "Brand new duplicate" })
  assert.equal(readTemplateDraft(kOwnerQ1, storage)?.id, "tpl-3")

  // Live files alone also preserve the draft.
  const reopenedFiles = openTemplateDraft({
    key: kOwnerQ1,
    freshText: "Duplicate while files exist",
    makeDraftId: nextId,
    existingText: () => "",
    existingHasFiles: id => id === "tpl-3",
    storage,
    now: 330,
  })
  assert.equal(reopenedFiles.preserved, true)
  assert.equal(reopenedFiles.active.id, "tpl-3")

  // Explicitly accepting the fresh copy switches the recovery entry to unseeded.
  replaceTemplateDraft(kOwnerQ1, reopened.fresh!, storage, 340)
  assert.deepEqual(readTemplateDraft(kOwnerQ1, storage), { id: "tpl-4", text: "Brand new duplicate", seeded: false, updated: 340 })

  // clearTemplateDraft only deletes when expectedId matches.
  assert.equal(clearTemplateDraft(kOwnerQ1, "tpl-3", storage), false)
  assert.equal(readTemplateDraft(kOwnerQ1, storage)?.id, "tpl-4")
  assert.equal(clearTemplateDraft(kOwnerQ1, "tpl-4", storage), true)
  assert.equal(readTemplateDraft(kOwnerQ1, storage), null)

  // Unavailable storage is handled safely.
  const noStore = seedTemplateDraft({
    recoveryKey: kOwnerQ1,
    template: { id: "tpl-5", text: "No store" },
    currentText: "",
    write: text => { composerText = text },
    storage: null,
    now: 350,
  })
  assert.equal(noStore.seeded, true)
  assert.equal(composerText, "No store")
}

// --- 5. Read-only peekPlanInput & SSR checks ---
const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
const prevStore = useLiveStore.getState()
const { data: lsData, storage: lsMock } = memoryStorage()
const sheet = spyOn(kit, "Sheet")
try {
  Object.defineProperty(globalThis, "localStorage", { value: lsMock, configurable: true, writable: true })
  useLiveStore.setState({
    me: owner,
    state: "open",
    project: [project],
    projectById: new Map([[project.id, project]]),
    quest: [delivered],
  })

  // Ordinary chat draft stays untouched when peeking a template field.
  saveReplyDraft(project.id, owner.id, "Keep chat draft")
  const tplField = "plan tpl-peek-1"
  saveReplyDraft(tplField, owner.id, "Saved template text")
  lsMock.setItem(`files ${readerKey(tplField, owner.id)}`, JSON.stringify([
    { key: "k1", pending: true, name: "note.txt", type: "text/plain", size: 12 },
  ]))
  assert.deepEqual(peekPlanInput(tplField), { text: "Saved template text", hasFiles: true })
  assert.deepEqual(peekPlanInput(project.id), { text: "Keep chat draft", hasFiles: false })
  assert.ok(lsData.size >= 3)

  // QuestPageView renders "Use as template" only when allowed.
  const renderPage = (q: Quest, over: { me?: User; guest?: boolean; locked?: boolean; project?: Project } = {}) =>
    renderToStaticMarkup(createElement(QuestPageView, {
      q, tasks: [], quests: [q], allTasks: [], project: over.project ?? project, me: over.me,
      leaders: [], users: [], media: [],
      backTo: `w/${project.id}/board`, backLabel: "Back", backShort: "Board", now: NOW, tell: () => true,
      guest: over.guest, locked: over.locked,
    }))

  assert.ok(renderPage(delivered, { me: owner }).includes("Use as template"))
  assert.ok(!renderPage(delivered, { me: undefined }).includes("data-template-open"))
  assert.ok(!renderPage(delivered, { me: guestUser }).includes("data-template-open"))
  assert.ok(!renderPage(delivered, { me: owner, guest: true }).includes("data-template-open"))
  assert.ok(!renderPage(delivered, { me: owner, locked: true }).includes("data-template-open"))
  assert.ok(!renderPage(delivered, { me: owner, project: archivedProject }).includes("data-template-open"))
  assert.ok(!renderPage({ ...delivered, may: moves({ by: "maya", state: "delivered" }, "maya") }, { me: owner }).includes("data-template-open"))
  assert.ok(!renderPage({ ...delivered, undo: undone }, { me: owner }).includes("data-template-open"))
  assert.ok(!renderPage({ ...delivered, state: "working" }, { me: owner }).includes("data-template-open"))

  // Brainstorm renders editable template mode without truncation or auto-send.
  const overText = "z".repeat(MAX_PLAN_TEXT + 5)
  saveReplyDraft("plan tpl-over", owner.id, overText)
  // Sheet skips SSR. Dialog renders the same OverlayFrame and children without a document.
  sheet.mockImplementation(kit.Dialog)
  const overHtml = renderToStaticMarkup(createElement(Brainstorm, {
    me: owner,
    project: project.id,
    template: { id: "tpl-over", text: overText },
    templateKey: kOwnerQ1,
    freshTemplate: { id: "tpl-fresh", text: "Fresh duplicate" },
    onUseFresh: () => {},
    close: () => {},
  }))
  assert.ok(overHtml.includes('data-template="true"'))
  assert.ok(overHtml.includes(`>${overText}</textarea>`))
  assert.ok(overHtml.includes('aria-invalid="true"'))
  assert.ok(overHtml.includes("Keeping your unsent template draft."))
  assert.ok(overHtml.includes("Use fresh copy"))
  assert.ok(overHtml.includes('role="alert"'))
  assert.ok(overHtml.includes("Nothing was cut."))
  assert.ok(!overHtml.includes('maxLength="20000"') && !overHtml.includes('maxlength="20000"'))
  assert.ok(overHtml.includes("Nothing is sent or started until you choose Brainstorm."))
} finally {
  sheet.mockRestore()
  useLiveStore.setState(prevStore)
  if (prevStorage) Object.defineProperty(globalThis, "localStorage", prevStorage)
  else delete (globalThis as Record<string, unknown>).localStorage
}

// --- 6. Source boundary checks ---
const root = resolve(import.meta.dir, "../..")
const brainstormSrc = readFileSync(join(root, "src/web/game/brainstorm.tsx"), "utf8")
assert.ok(brainstormSrc.includes("if (isTemplate) return"), "scope effect skipped in template mode")
assert.ok(brainstormSrc.includes("clearTemplateDraft(recoveryKey, newId)"), "template initial send clears only template key")
assert.ok(brainstormSrc.includes("if (project) copyPlanInput(\"plan \" + newId, project)"), "ordinary copy retained outside template mode")
const effects = [...brainstormSrc.matchAll(/use(?:Layout)?Effect\(\(\) => \{([\s\S]*?)\n  \}, \[/g)]
assert.ok(effects.length >= 3, "found expected effects in brainstorm.tsx")
for (const [, body] of effects) {
  assert.ok(!/\bsend\s*\(/.test(body!), "no auto-send inside effects")
  assert.ok(!/action:\s*"(?:send|start)"/.test(body!), "no auto-send/auto-start request inside effects")
}

const templateSrc = readFileSync(join(root, "src/web/game/quest-template.tsx"), "utf8")
assert.ok(templateSrc.includes('change("brainstorm"'), "uses private brainstorm ticket response")
assert.ok(templateSrc.includes('action: "template"'), "calls template action")

const cssSrc = readFileSync(join(root, "src/web/game/brainstorm.css"), "utf8") + readFileSync(join(root, "src/web/game/quest.css"), "utf8")
assert.ok(!/prefers-color-scheme\s*:\s*light/i.test(cssSrc), "dark-only CSS")

console.log("ok: quest template input checks passed")

// Run on the joined checkout and again on the Angel's host, since proof workers
// discard their private HOME. Both revisions use the same delivered SDK fixture.
if (process.argv.includes("--shots")) {
  const fixture = "deploy/tests/quest-template-page.ts"
  const base = (await Bun.$`git merge-base origin/main HEAD`.cwd(root).text()).trim()
  const parent = join(homedir(), "ichor/shots")
  mkdirSync(parent, { recursive: true })
  const dir = mkdtempSync(join(parent, "quest-template-"))
  const old = mkdtempSync(join(tmpdir(), "quest-template-base-"))
  try {
    console.log("Before", base)
    await Bun.$`git archive ${base} | tar -x -C ${old}`.cwd(root)
    copyFileSync(join(root, fixture), join(old, fixture))
    symlinkSync(join(root, "node_modules"), join(old, "node_modules"), "dir")
    await Bun.$`ICHOR_TEMPLATE_SHOTS=${dir} bun ${fixture} --baseline`.cwd(old)
  } finally {
    rmSync(old, { recursive: true, force: true })
  }
  console.log("After", (await Bun.$`git rev-parse HEAD`.cwd(root).text()).trim())
  await Bun.$`ICHOR_TEMPLATE_SHOTS=${dir} bun ${fixture}`.cwd(root)

  const { startBrowser } = await import("../page.ts")
  const browser = await startBrowser()
  try {
    const page = await browser.newPage()
    for (const width of [360, 390, 1440]) {
      const height = width === 360 ? 740 : 844
      const files = ["before", "delivered", "copy", "recovered"].map(step => join(dir, width + "-" + step + ".png"))
      const urls = files.map(file => "data:image/png;base64," + readFileSync(file).toString("base64"))
      const counts = await page.eval<number[]>(`(async () => {
        const canvas = document.createElement("canvas")
        canvas.width = ${width}
        canvas.height = ${height}
        const ctx = canvas.getContext("2d", { willReadFrequently: true })
        let before
        const counts = []
        for (const url of ${JSON.stringify(urls)}) {
          const image = new Image()
          image.src = url
          await image.decode()
          if (image.naturalWidth !== canvas.width || image.naturalHeight !== canvas.height) throw Error("Wrong capture size")
          ctx.drawImage(image, 0, 0)
          const pixels = new Uint32Array(ctx.getImageData(0, 0, canvas.width, canvas.height).data.buffer)
          if (!pixels.some(pixel => pixel !== pixels[0])) throw Error("Blank capture")
          if (before) counts.push(pixels.reduce((n, pixel, i) => n + Number(pixel !== before[i]), 0))
          else before = pixels
        }
        return counts
      })()`)
      console.log(width + "px changed pixels vs before (delivered, copy, recovered)", counts, files)
      assert.ok(counts.every(count => count > 0), "Unchanged SDK capture at " + width + "px")
    }
  } finally { await browser.close() }
}
