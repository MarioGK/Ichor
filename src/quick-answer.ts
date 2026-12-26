// A button can lose both the context and the end of its label. Check the original words.
function words(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\p{Cf}/gu, "")
    .replace(/don[’']t/g, "dont").replace(/[^\p{L}\p{N}]+/gu, " ").trim()
}

const risks = [
  /\b(?:clear(?:s|ed|ing)?|empt(?:y|ies|ied|ying)|reset(?:s|ting)?)(?: \w+){0,5} (?:accounts?|users?|records?|rows?|tables?|databases?|db|data|files?|folders?|backups?|storage|history|messages?|chats?|conversations?|trash|recycle bin|everything)\b/,
  /\b(?:(?:factory|hard) reset(?:s|ting)?|(?:reset|restore)(?: \w+){0,5} (?:factory (?:settings|defaults)|phone|device|tablet|computer))\b/,
  /\b(?:re)?format(?:s|ted|ting)?(?: \w+){0,5} (?:drives?|disks?|volumes?|partitions?|ssd|hdd|storage|sd card)\b/,
  /\b(?:delet(?:e[ds]?|ing|ion)|remov(?:e[ds]?|ing|al)|eras(?:e[ds]?|ing)|wip(?:e[ds]?|ing))\b/,
  /\b(?:drop(?:s|ped|ping)?(?! down)|destroy(?:s|ed|ing)?|discard(?:s|ed|ing)?|purge|truncate|overwrite|rm rf)\b/,
  /\b(?:pay(?:s|ing|ments?)?|paid|spend(?:s|ing)?|buy(?:s|ing)?|purchas(?:e[ds]?|ing)|charg(?:e[ds]?|ing))\b/,
  /\b(?:rent(?:s|ing|al)?|subscribe|top up|costs? (?:money|\d+))\b/,
  /\b(?:deploy(?:s|ed|ing|ment)?|publish(?:es|ed|ing)?|ship(?:s|ped|ping)?|release(?! notes))\b/,
  /\b(?:(?:go|goes|going|take|make|put|push|send|bring)(?: \w+){0,4} live|(?:to|into|in|on) (?:prod|production))\b/,
]

function risky(text: string): boolean {
  return risks.some(pattern => pattern.test(text))
}

// Match the whole refusal. "No, delete it anyway" must never qualify.
const negated = /^(?:no )?(?:please )?(?:dont|do not|never) (?:delete|remove|erase|wipe|drop|discard|clear|empty|reset|factory reset|format|reformat|pay|spend|buy|deploy|publish|go live|do it|proceed)(?: it| that| anything| now| the database| the hard drive| all records)?$/

// When the question proposes a risky action, only offer clear ways to decline or defer it.
const alternatives = [
  /^(?:no(?: thanks| thank you| please| not now)?|nope|not now|later|hold off|do nothing)$/,
  /^(?:cancel|stop|skip|wait|decline|abort|leave it)(?: it| for now)?$/,
  /^keep (?:it|both|everything|(?:the )?(?:old |current )?(?:database|data|files?|version|backup|settings)|.+ as is)$/,
  /^leave .+ (?:alone|unchanged|as is)$/,
  /^(?:show|tell|ask) me(?: .+)?$/,
  /^(?:preview|review|explain|show details|back up|dry run|use staging|staging|use the free plan)(?: only| first| instead| it)?$/,
]
const assent = /\b(?:yes|yep|ok|okay|sure|proceed|approve|confirm|go ahead|do it|continue|anyway|then|but)\b/

export function safeQuickAnswer(question: string, answer: string): boolean {
  const choice = words(answer)
  if (negated.test(choice) || /^no (?:deletion|payment|deployment)$/.test(choice)) return true
  const prompt = words(question)
  if (/^(?:what|which) (?:label|wording|text) (?:for|on) (?:the )?(?:delete )?button$/.test(prompt)
    && /^(?:delete|remove|discard)$/.test(choice)) return true
  if (risky(choice)) return false
  // A control's name can describe its appearance without proposing the action.
  // Remove only that name, so another operation anywhere in the prompt still counts.
  const appearance = /\b(?:colou?r|style|font|size|icon|label|wording|text|appearance)\b/.test(prompt)
    || /\bbutton (?:be|look)\b/.test(prompt)
  const context = appearance && !/\b(?:click(?:ed|ing)?|press(?:ed|ing)?|tap(?:ped|ping)?|hit|activat(?:e|ed|ing))\b/.test(prompt)
    ? prompt.replace(/\b(?:delete|remove|discard) (?:button|label|icon)\b/g, "control")
    : prompt
  if (!risky(context)) return true
  const alternative = choice.replace(/^no /, "")
  return !assent.test(choice) && alternatives.some(pattern => pattern.test(choice) || pattern.test(alternative))
}
