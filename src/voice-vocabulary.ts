import { looksSecret } from "./secret.ts"

export const voiceWords = "setting.ichor.voice.words"

// One literal spelling per review. Aliases, removals and replacements stay in Voice.
export function spelling(value: unknown): value is string {
  return typeof value === "string" && value.length <= 80 && !looksSecret(value) &&
    /^[\p{L}\p{N}][\p{L}\p{M}\p{N}.'’+#_-]*(?: [\p{L}\p{N}][\p{L}\p{M}\p{N}.'’+#_-]*)*$/u.test(value)
}

// Match the whole request, never a fragment of forwarded or quoted instructions.
export const voiceAddition = /^(?:add|remember|save) (?:the (?:word|name|phrase|spelling) )?(\S+|["“'‘].+["”'’]) (?:to|for|in) (?:my |the )?(?:voice|dictation)(?: dictionary| vocabulary| words| settings| word list)?$/i

export function requestedSpelling(raw: string) {
  const quoted = /^(?:"([^"]+)"|“([^”]+)”|'([^']+)'|‘([^’]+)’)$/u.exec(raw)
  const word = quoted?.slice(1).find(Boolean) ?? raw
  if (!spelling(word) || !quoted && word.includes(" ") ||
      /^(?:it|this|that|these|those|something|a word|the word|words|a name|the name)$/i.test(word) ||
      /\b(?:if|unless|instead|ignore|delete|remove|replace|execute|change|then|always|never)\b/i.test(word)) return
  return word
}
