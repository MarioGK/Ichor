import type { Quest } from "./types.ts"

// A quote leaves a barrier so the words on either side cannot form a dependency.
// Single quotes within words (don't, team's) are apostrophes.
const quoted = /"[^"]*"|“[^”]*”|(?<![\p{L}\p{N}])'(?:[^']|'(?=[\p{L}\p{N}]))*'(?![\p{L}\p{N}])|‘(?:[^’]|’(?=[\p{L}\p{N}]))*’(?![\p{L}\p{N}])/gu

const cues = [
  "(?:build(?:s|ing)?|built) (?:on(?: top of)?|upon|off(?: of)?)",
  "on top of",
  "bas(?:e|es|ed|ing) (?:(?:this|it) )?(?:on|upon)",
  "depend(?:s|ing|ed|ent)? (?:on|upon)",
  "(?:comes? )?after",
  "wait(?:s|ing|ed)? for",
  "follow(?:s|ing)? up on",
  "em cima d(?:e|[ao]s?)",
  "basead[oa]s? (?:em|n[ao]s?)",
  "base(?:ar|ia|ie|ando)(?:-se)? (?:em|n[ao]s?)",
  "com base (?:em|n[ao]s?)",
  "constr(?:u(?:ir|a|am|o|indo|[ií]d[oa]s?)|[oó](?:i|em)) (?:sobre|em cima d(?:e|[ao]s?))",
  "(?:a partir|partindo) d(?:e|[ao]s?)",
  "depend(?:e|em|er|endo|ente|entes) d(?:e|[ao]s?)",
  "(?:v(?:em|êm|ir|indo) )?(?:depois d(?:e|[ao]s?)|ap[oó]s)",
].join("|")

// Consume a whole negated cue, so "not build on top of" cannot retry at "on top of".
const negative = "(?:not|never|without|no|não|nao|nunca|sem|[a-z]+n['’]t)(?: (?:to|be|se))? "
const article = "(?:(?:the|a|o|as|os) )?"
// A labelled quest can follow a short action or description in the same clause.
// Stop at a new instruction, observation or negation, even without punctuation.
const clause = [
  "quests?|if|whether|when|while|why|how|where|what|that|which|i|we|you|they|and|or|nor|but|then|now|see|mention|show",
  "se|quando|enquanto|porque|como|onde|que|eu|nós|vi|vimos|e|nem|ou|mas|agora|então|veja|mostre|cite",
].join("|")
const word = String.raw`(?!(?:${clause}|${cues}) |${negative})[\p{L}\p{N}][\p{L}\p{N}_'’-]* `
// Numbers and conjunctions can belong to a deliverable ("phase 2", "API and UI")
// when a source preposition ties the whole name to the following quest.
const part = String.raw`(?:${word}|\p{N}[\p{L}\p{N}_-]* )`
const source = "(?:of|from|in|em|n[ao]s?|d(?:e|[ao]s?)) "
const deliverable = `(?:${part}){1,3}(?:(?:and|e) (?:${part}){1,3})?${source}`
const quest = String.raw`(?:(?:${word}){0,4}|${deliverable})${article}(?=quests?\b)`
// A bare # can also name an issue, PR or task. Keep its source link explicit.
const hashAction = "(?:(?:completing|finishing|terminar|concluir|finalizar) )?"
const hash = `${hashAction}(?:both )?${article}(?:${deliverable}${article})?(?=#)`
const cue = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(${negative})?(?:${cues}|(us(?:a|ar|e|ando))) (?:(?:both )?${article}${quest}|${hash})`,
  "giu",
)

const alternative = /^(?: *,)? (?:or|nor|nem|ou) $/i
const separator = /(?: *, *(?:(?:and|e) )?| (?:and|e) | *[&+] *)/iy
const prep = /(?:(?:the|a|o|as|os|on|upon|of|from|in|n[ao]s?|d[ao]s?|em) ){0,2}/iy
const label = /(quests?)(?:\s+(?:(?:number|número|numero) +)?#?|#)|#/iy
const asBase = / como base\b/iy

// Read the entire numeric token before validating it. A bad range must not
// turn into its first number, or hide the next item in a list.
// A spaced dash introducing prose ends the list. Keep numeric and broken ranges intact.
const token = /(?:\d[\p{L}\p{N}_]*(?:\.\d+)*|(?=[-–]))(?:(?! [-–] \p{L}) *[-–](?: (?!and |e ))?#?[\p{L}\p{N}_.]*)*/iuy
const valid = /^(\d+)(?: *[-–] *#?(\d+)(?:\.|\.{3})?)?$/
const rangeLimit = 100

function appendItem(raw: string, numbers: number[]) {
  const pair = valid.exec(raw)
  if (!pair) return
  const first = Number(pair[1])
  const last = Number(pair[2] ?? pair[1])
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return
  const count = last - first + 1
  if (count < 1 || count > rangeLimit) return
  for (let i = 0; i < count; i++) numbers.push(first + i)
}

function readList(text: string, start: number, needsBase: boolean) {
  let at = start
  let end = start
  let allowBare = false
  const numbers: number[] = []
  while (true) {
    label.lastIndex = at
    const prefix = label.exec(text)
    if (!prefix && !allowBare) break
    // Only a quest label licenses bare numbers later in the list.
    if (at === start) allowBare = !!prefix?.[1]
    token.lastIndex = prefix ? label.lastIndex : at
    const item = token.exec(text)
    if (!item) break
    end = token.lastIndex
    appendItem(item[0], numbers)
    separator.lastIndex = end
    if (!separator.test(text)) break
    prep.lastIndex = separator.lastIndex
    prep.test(text)
    at = prep.lastIndex
  }
  if (needsBase) {
    asBase.lastIndex = end
    if (!asBase.test(text)) return { end, numbers: [] }
    end = asBase.lastIndex
  }
  return { end, numbers }
}

export function buildsOnNumbers(q: Pick<Quest, "n" | "title" | "goal" | "words">): number[] {
  const out = new Set<number>()
  function add(n: number) {
    if (Number.isSafeInteger(n) && n > 0 && n < q.n) out.add(n)
  }
  for (const field of [q.title, q.goal, ...(q.words ?? [])]) {
    if (!field) continue
    for (const branch of field.matchAll(/\bichor\/q(\d+)(?![\w-])/gi)) add(Number(branch[1]))
    const text = field.replace(quoted, "|").replace(/[ \t]+/g, " ")
    let negatedEnd: number | undefined
    for (const match of text.matchAll(cue)) {
      // Only a direct alternative continues the preceding negation.
      const negated: boolean = !!match[1] ||
        (negatedEnd !== undefined && alternative.test(text.slice(negatedEnd, match.index)))
      const { end, numbers } = readList(text, match.index + match[0].length, !!match[2])
      if (!negated) numbers.forEach(add)
      negatedEnd = negated ? end : undefined
    }
  }
  return [...out].sort((a, b) => a - b)
}
