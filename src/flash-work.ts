import { forbiddenPathReason } from "./small.ts"
import type { Quest, Task } from "./types.ts"

// Workers on CLI Proxy can read text tool results only. Proof commands and
// pictures collected independently by Ichor and the Angel aren't worker tools.
const media = /\b(?:images?|screenshots?|pictures?|photos?|audio|recordings?|videos?|movies?|binar(?:y|ies)|multimodal|visual(?:ly)?|browser screenshots?|screen shots?|watch video|listen to|view[-_]image|input_image|pixels?|preview_screenshot|pdf|png|jpe?g|webp|gif|wav|mp[34]|webm|non[- ]text)\b/i
const broad = /\b(?:repo(?:sitory)?[- ]wide|codebase|(?:entire|whole) (?:repo(?:sitory)?|project|system)|(?:all|every) (?:files?|modules?|components?|packages?)|unbounded|everything|across (?:the )?(?:repo(?:sitory)?|project))\b/i
const difficult = /\b(?:complex|difficult|architecture|redesign|rewrite|overhaul|cross[- ](?:cutting|server)|concurren\w*|deadlocks?|race(?: conditions?)?|persistence|migrat\w*|security|auth(?:entication|orization)?|permissions?|secrets?|credentials?|billing|payments?|deployments?|production|merge(?: conflicts?| repairs?)?|rebase|benchmarks?|responsive layout|keyboard navigation)\b/i
const research = /\b(?:research|investigate|trace|find|locate|list|inspect|read|review|summari[sz]e|compare|identify|document|explain|map|report|check|audit|scout)\b/i
const edit = /\b(?:edit|update|add|fix|format|rename|replace|adjust|correct|implement|write|document|change|link|label|extract|simplify|count|render|tests?|fixtures?|assertions?|coverage|regression|typo|copy|formatting|documentation)\b/i
const textPath = /^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:[cm]?[jt]sx?|css|scss|html?|mdx?|txt|jsonc?|ya?ml|toml|py|rs|go|java|kt|rb|php|sh|vue|svelte|swift|dart|exs?|c|cpp|h)$/i

export function safeFlashPath(path: string): boolean {
  return textPath.test(path) && !path.includes("..") && !forbiddenPathReason(path)
}

export function textWork(t: Partial<Task>, q: Partial<Quest>): boolean {
  if (t.role === "repair" || ("merge" in t && t.merge) || ("retryMerge" in t && t.retryMerge)) return false
  if (q.media?.length) return false
  const scope = [t.title, t.brief, t.done_means].filter(Boolean).join("\n") || [q.title, q.goal].join("\n")
  const work = [scope, t.why].join("\n")
  return !media.test(work.replace(/\b(?:the )?Angel (?:will |can |to )?(?:verify|check|review|inspect|capture|collect)\b[^.;\n]*/gi, ""))
}

export function flashWork(t: Partial<Task>, q: Partial<Quest>): boolean {
  if (!textWork(t, q)) return false
  const files = t.files ?? []
  if (files.length > 4 || !files.every(safeFlashPath)) return false
  const work = [t.title, t.brief, t.done_means].join("\n")
  if (broad.test(work) || difficult.test(work)) return false
  const scope = [t.title, t.brief].join(" ").trim()
  if (!scope) return false
  // A scout cannot turn an unscoped write into read-only work by its role alone.
  if (t.role === "scout" && /\b(?:edit|modify|rewrite|write to|patch|update) (?:the |a )?(?:files?|code|src\/|docs\/)/i.test(scope)) return false
  if (t.role === "scout") {
    if (!files.length && q.files?.some(path => !safeFlashPath(path))) return false
    return files.length ? !!t.rule || research.test(scope) : research.test(scope) && scope.split(/\s+/).length >= 3
  }
  if (!files.length) return false
  return !!t.rule || t.role === "tester" || edit.test(scope)
}
