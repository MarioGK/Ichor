export const DRAFT_PREFIX = "ichor:qdraft:"
export const PARTS_PREFIX = "ichor:qparts:"
export const PICKS_PREFIX = "ichor:qpicks:"
const SCOPE_PREFIX = "ichor:qscope:"
const prefixes = [DRAFT_PREFIX, PARTS_PREFIX, PICKS_PREFIX]
export const scopedLocalKey = new Map<string, string>()

export function questionScope(person: string, project: string, quest: string | undefined, id: string) {
  return JSON.stringify([person, project, quest ?? "", id])
}

export function bindQuestionScope(key: string, scope: string) {
  if (scopedLocalKey.has(scope)) return scope
  let existing = scopedLocalKey.get(key)
  let draft = key
  if (!existing) {
    try {
      existing = sessionStorage.getItem(SCOPE_PREFIX + key) ?? undefined
      if (!existing && prefixes.some(p => sessionStorage.getItem(p + scope))) draft = scope
    } catch {}
  }
  if (existing && existing !== scope) draft = scope
  scopedLocalKey.set(draft, scope)
  return draft
}

export function writeSessionDraft(prefix: string, key: string, value?: string) {
  try {
    if (value) {
      const scope = scopedLocalKey.get(key)
      if (scope && scope !== key && sessionStorage.getItem(SCOPE_PREFIX + key) !== scope) {
        sessionStorage.setItem(SCOPE_PREFIX + key, scope)
      }
      sessionStorage.setItem(prefix + key, value)
    } else {
      sessionStorage.removeItem(prefix + key)
      if (!prefixes.some(p => sessionStorage.getItem(p + key))) sessionStorage.removeItem(SCOPE_PREFIX + key)
    }
  } catch {  }
}
