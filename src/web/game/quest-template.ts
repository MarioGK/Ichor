import { makeId } from "../outbox.ts"
import type { Project, Quest, User } from "../../types.ts"

export const MAX_PLAN_TEXT = 20_000

export type QuestTemplatePayload = {
  brief: string
  checks: string[]
}

export type PlanTemplate = {
  id: string
  text: string
}

export type SavedTemplateDraft = {
  id: string
  text: string
  seeded: boolean
  updated: number
}

export type TemplateStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">

export type TemplateOpenResult =
  | { active: PlanTemplate; fresh: undefined; preserved: false }
  | { active: PlanTemplate; fresh: PlanTemplate; preserved: true }

function defaultStorage(): TemplateStorage | null {
  try { return typeof localStorage === "undefined" ? null : localStorage } catch { return null }
}

export function canUseQuestTemplate(q: Quest, opts: {
  me?: User
  guest?: boolean
  locked?: boolean
  project?: Project
}): boolean {
  const { me, guest, locked, project } = opts
  if (q.state !== "delivered" || q.undo) return false
  if (guest || locked || project?.archived || q.may !== undefined) return false
  if (!me || me.role === "guest" || !q.project) return false
  if (me.role !== "owner" && !project) return false
  if (project && project.id !== q.project) return false
  return true
}

export function parseQuestTemplateResponse(output: string | undefined): QuestTemplatePayload {
  if (typeof output !== "string" || !output.trim()) {
    throw new Error("No template reply. Try again.")
  }
  let raw: unknown
  try {
    raw = JSON.parse(output)
  } catch {
    throw new Error("Could not read this template. Try again.")
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Could not read this template. Try again.")
  }
  const data = raw as Record<string, unknown>
  if (typeof data.brief !== "string" || !Array.isArray(data.checks) || !data.checks.every(c => typeof c === "string")) {
    throw new Error("Could not read this template. Try again.")
  }
  const brief = data.brief.replace(/\r\n?/g, "\n").trim()
  const checks = data.checks.map(c => c.replace(/\r\n?/g, "\n").trim()).filter(Boolean)
  if (!brief && !checks.length) {
    throw new Error("This quest has no brief or proof checklist to copy.")
  }
  return { brief, checks }
}

export function formatQuestTemplate(payload: QuestTemplatePayload): string {
  const brief = payload.brief.replace(/\r\n?/g, "\n").trim()
  const checks = payload.checks.map(c => c.replace(/\r\n?/g, "\n").trim()).filter(Boolean)
  if (!checks.length) return brief
  const checklist = checks.map((check, i) => `${i + 1}. ${check}`).join("\n")
  return brief ? `${brief}\n\nProof required\n${checklist}` : `Proof required\n${checklist}`
}

export function templateExceedsLimit(text: string): boolean {
  return text.length > MAX_PLAN_TEXT
}

export function templateRecoveryKey(userId: string, projectId: string, questId: string): string {
  return JSON.stringify(["plan", userId, "template", projectId, questId])
}

export function templateIdRecoveryKey(userId: string, projectId: string | undefined, templateId: string): string {
  return JSON.stringify(["plan", userId, "template-id", projectId ?? "", templateId])
}

export function readTemplateDraft(key: string, storage: TemplateStorage | null = defaultStorage()): SavedTemplateDraft | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(key)
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    const o = parsed as Record<string, unknown>
    if (typeof o.id !== "string" || !o.id) return null
    if (typeof o.text !== "string") return null
    if (typeof o.seeded !== "boolean") return null
    if (typeof o.updated !== "number" || !Number.isFinite(o.updated)) return null
    return { id: o.id, text: o.text, seeded: o.seeded, updated: o.updated }
  } catch {
    return null
  }
}

export function saveTemplateDraft(key: string, draft: SavedTemplateDraft, storage: TemplateStorage | null = defaultStorage()): boolean {
  if (!storage) return false
  try {
    storage.setItem(key, JSON.stringify(draft))
    return true
  } catch {
    return false
  }
}

export function clearTemplateDraft(key: string, expectedId?: string, storage: TemplateStorage | null = defaultStorage()): boolean {
  if (!storage) return false
  try {
    if (expectedId !== undefined) {
      const current = readTemplateDraft(key, storage)
      if (!current || current.id !== expectedId) return false
    }
    storage.removeItem(key)
    return true
  } catch {
    return false
  }
}

export function openTemplateDraft(opts: {
  key: string
  freshText: string
  makeDraftId?: () => string
  existingText?: (id: string) => string
  existingHasFiles?: (id: string) => boolean
  storage?: TemplateStorage | null
  now?: number
}): TemplateOpenResult {
  const {
    key,
    freshText,
    makeDraftId = () => makeId(),
    existingText,
    existingHasFiles,
    storage = defaultStorage(),
    now = Date.now(),
  } = opts
  const fresh: PlanTemplate = { id: makeDraftId(), text: freshText }
  const saved = readTemplateDraft(key, storage)
  if (saved && saved.seeded) {
    const rawLive = existingText?.(saved.id)
    const liveText = rawLive !== undefined && rawLive.length > 0 ? rawLive : saved.text
    const hasFiles = existingHasFiles?.(saved.id) ?? false
    if (liveText.trim().length > 0 || hasFiles) {
      return {
        active: { id: saved.id, text: liveText },
        fresh,
        preserved: true,
      }
    }
  }
  saveTemplateDraft(key, { id: fresh.id, text: fresh.text, seeded: false, updated: now }, storage)
  return {
    active: fresh,
    fresh: undefined,
    preserved: false,
  }
}

export function replaceTemplateDraft(
  key: string,
  fresh: PlanTemplate,
  storage: TemplateStorage | null = defaultStorage(),
  now = Date.now(),
): void {
  saveTemplateDraft(key, { id: fresh.id, text: fresh.text, seeded: false, updated: now }, storage)
}

export function seedTemplateDraft(opts: {
  recoveryKey: string
  template: PlanTemplate
  currentText: string
  hasFiles?: boolean
  write: (text: string) => void
  storage?: TemplateStorage | null
  now?: number
}): { seeded: boolean; saved: SavedTemplateDraft } {
  const {
    recoveryKey,
    template,
    currentText,
    hasFiles = false,
    write,
    storage = defaultStorage(),
    now = Date.now(),
  } = opts
  const existing = readTemplateDraft(recoveryKey, storage)
  if (existing && existing.id === template.id && existing.seeded) {
    return { seeded: false, saved: existing }
  }
  if (currentText.length > 0 || hasFiles) {
    const kept: SavedTemplateDraft = { id: template.id, text: currentText, seeded: true, updated: now }
    saveTemplateDraft(recoveryKey, kept, storage)
    return { seeded: false, saved: kept }
  }
  write(template.text)
  const seeded: SavedTemplateDraft = { id: template.id, text: template.text, seeded: true, updated: now }
  saveTemplateDraft(recoveryKey, seeded, storage)
  return { seeded: true, saved: seeded }
}
