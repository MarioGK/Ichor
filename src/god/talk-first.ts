/**
 * The God talks before it makes quests. The rule in talk-rule.ts tells it when to give feedback and ask; the check here reads only the
 * person's own words, and hands an answer back once when it turns a thought, a question or a bare idea into quests.
 * It leans towards letting work through: whatever it does not recognise is an ordinary request.
 */
import type { Message, Project } from "../types.ts"
import { all, get } from "../store.ts"
import { ordinary } from "./coverage-recovery.ts"
import { refinement, separateRequest } from "./refinement.ts"
import { freshAt, tag, type Answer, type Note } from "./shared.ts"

export type Talk = "explore" | "inform" | "vague" | "hold"

const fold = (s: string) => s.normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/[‘’]/g, "'").toLowerCase().replace(/\s+/g, " ").trim()
const PREFIX = /^(?:(?:please|kindly|hey|hi|hello|ok|okay|so|well|hm+|also|and|but|just|god|can you|could you|would you|will you|can we|could we please|i'd like you to|i want you to|por favor|oi|entao|voce pode|voce poderia|pode)\b[\s,.:!–—-]*)+/

const HOLD = /\b(?:do not|don't|dont|nao)\s+(?:create|open|start|make|post|crie|abra|faca)\s+(?:(?:a|an|any|the|new|more|uma|nenhuma|nova)\s+)*quests?(?:\s+(?:yet|for now|now|ainda|agora|(?:until|before|ate|antes)\b[^.!?]*))?\s*(?:[.!?,;]|$)|\b(?:no|sem) quests? (?:yet|for now|ainda|por enquanto)\b|\b(?:before|antes de) (?:creating|opening|making|starting|criar|abrir) (?:(?:a|any|the|new|uma)\s+)*quests?\b/
const GO = /\b(?:go ahead|go for it|just (?:do|build|start|ship|fix|make|add)|do (?:it|this|that)|build (?:it|this|that)|ship it|start (?:it|now|building|right away)|get (?:it )?started|make it happen|no questions|(?:do not|don't|dont|without) ask(?:ing)?|you decide|your call|approved|use your (?:own |best )?judge?ment|pode (?:fazer|comecar|criar)|faca isso|faz isso|manda ver|sem perguntas|voce decide)\b/
const CREATE = /\b(?:create|open|start|post|make|file|cria|crie|criar|abra|abre|abrir)\b[^.!?]{0,40}\b(?:quests?|tickets?|wish(?:es)?)\b/

const EXPLORE = /^(?:what if|what about|how about|how (?:could|should|can|would|might) (?:we|i|you|this|that|it)\b|what (?:could|should|can|would|else)\b|what do you (?:think|suggest|recommend)|what(?:'s| is| would be) the best (?:way|approach|option)|what are (?:some|the|our|my) (?:options|ways|ideas)|should (?:we|i|this|it)\b|would it (?:be|make|help)|is it (?:worth|a good idea|better)|does it make sense|do you think|any (?:ideas|thoughts|suggestions|feedback)|thoughts on|i(?:'m| am| was|'ve been| have been) (?:just |still |also )?(?:thinking|wondering|considering|curious|not sure|unsure|torn)|i wonder|i (?:don't|do not) know (?:if|whether|how|what|which)|(?:maybe|perhaps)\b|(?:i|we) might\b|help me (?:think|decide|choose|figure|understand|plan)|let's (?:think|talk|discuss|brainstorm|explore)|brainstorm|discuss|e se\b|que tal|o que (?:voce )?(?:acha|sugere|recomenda)|o que (?:poderiamos|podemos|podia)|como (?:poderiamos|podemos|voce faria)|sera que|talvez\b|(?:estou|estava|tava) pensando|me ajud[ae] a (?:pensar|decidir|escolher|entender)|vale a pena|(?:deveriamos|devemos)\b|alguma (?:ideia|sugestao)|nao sei se)/
const INFORM = /^(?:i(?:'d like| want| would like) to (?:know|understand|see how)\b|explain|describe|tell me|walk me through|show me|teach me|summari[sz]e (?:this|that|the|what|how|it|our)\b|compare\b|visuali[sz]e (?:this|that|the|what|how|it|our)\b|give me (?:(?:your|an?|some|more|the|\d+|two|three|four|five|six|seven|eight|nine)\s+)*(?:[\w-]+\s+){0,2}(?:feedback|opinion|overview|summary|explanation|ideas?|options|alternatives|examples|names|details|information|info)\b|(?:what|why|who|where|how)(?:'s| is| are| does| do| did| was| were| has| have)\b|how (?:many|much|long|often|far)\b|expli(?:ca|que)|me (?:explica|mostra|mostre|conta|diz|diga)|o que (?:e|sao|faz)\b|por que\b|como (?:funciona|esta|estao)\b)/
/** These also begin a report such as “When I save it crashes”, so only a question mark makes them a question. */
const ASKED = /^(?:what|which|who|when|where|why|how|is|are|was|were|does|do|did|has|have|qual|quais|quando|onde|quem|como|tem)\b.*\?$/
const DIRECT = /^(?:i (?:want|need)|we (?:want|need|must|should)|it (?:should|must|needs)|let's (?!think|talk|discuss|brainstorm|explore)|add|allow|build|change|clean|connect|convert|copy|create|delete|deploy|disable|drop|enable|ensure|export|extend|fix|hide|implement|import|include|increase|limit|make|merge|move|open|prevent|publish|put|reduce|release|remove|rename|repair|replace|restore|retry|revert|run|save|send|set|ship|show (?!me\b)|sort|split|start|stop|support|switch|test|translate|turn|undo|update|upgrade|use|write|quero|preciso|adicion\w+|arrum\w+|conserte?|corrig\w+|cri(?:a|e|ar)|exclu\w+|faca|faz|mud[ae]|remov\w+|troque|troca)\b/

const BARE = /^(?:improve|enhance|optimi[sz]e|redesign|rework|revamp|moderni[sz]e|polish|rethink|melhor(?:a|e|ar)|otimi[sz](?:a|e|ar)|redesenh(?:a|e|ar))((?: (?:the|our|my|this|that|a|an|o|os|as|meu|minha|nosso|nossa))? [\p{L}'-]+(?: [\p{L}'-]+)?)?$/u
const BETTER = /^make (?:[\w'-]+ ){1,4}(?:better|nicer|cooler|prettier|great|awesome|more (?:fun|modern|useful|intuitive|professional|friendly))$/
const THING = /^(?:(?:i (?:want|need)|we need)|build|create|make|add)(?: me| us)? (?:an?|some) (?:new )?(?:app|website|site|dashboard|landing page|game|tool|feature|page|report|integration|bot)$/
/** A measure, a quote or a reason tells what is wanted. */
const DETAIL = /\d|["“”`:]|\b(?:so that|because|by|from|under|below|without|like|when|instead|para que|porque|sem|como)\b/

/** What the words alone say. Undefined for an ordinary request. */
export function talkKind(text: string): Talk | undefined {
  const all = fold(text)
  if (!all) return
  if (HOLD.test(all)) return "hold"
  if (GO.test(all) || CREATE.test(all) || separateRequest(text)) return
  const sentences = text.split(/(?<=[.!?…])\s+|\n+/).map(s => fold(s).replace(PREFIX, "")).filter(Boolean)
  let kind: Talk | undefined
  for (const s of sentences) {
    if (EXPLORE.test(s)) {
      // “I'm thinking about exports, add CSV” asks for work. A question may list verbs without asking for them.
      if (!s.endsWith("?") && s.split(/[,;:–—]\s*/).slice(1).some(part => DIRECT.test(part.replace(PREFIX, "")))) return
      kind = "explore"
    } else if (INFORM.test(s) || ASKED.test(s)) kind ??= "inform"
    else if (DIRECT.test(s)) {
      const words = s.replace(/[.!?…]+$/, "")
      if (sentences.length > 1 || !(BETTER.test(words) || THING.test(words))) return
      return "vague"
    }
  }
  if (kind) return kind
  const only = sentences.length === 1 ? sentences[0]!.replace(/[.!?…]+$/, "") : ""
  if (BARE.test(only) && !DETAIL.test(only)) return "vague"
}

/** Whether these words answer what the God asked, by its Reply button or as the next thing said. */
function answering(p: Project, m: Note): boolean {
  const mine = (q: Message | undefined) => q?.project === p.id && q.from === "god" && q.asks === true && (!q.to || q.to === m.by)
  if (m.re?.message) return mine(get("message", m.re.message))
  let last: Message | undefined
  for (const q of all("message")) {
    if (q.project !== p.id || q.from !== "god" || q.asks === undefined || q.questChat || q.todoOnly || q.notice
      || q.at > m.at || q.at < freshAt(p) || (last && q.at < last.at)) continue
    last = q
  }
  return mine(last)
}

/** How a note should be talked about first, or undefined when quests may come of it at once. */
export function talkFirst(p: Project, m: Note, notes: readonly Note[]): Talk | undefined {
  if (!ordinary(m) || m.coverage || m.projectAnswerTo || m.quest || m.re?.quest) return
  const kind = talkKind(m.text)
  // “Update Q42, don't create a new quest” names where the change goes.
  if (!kind || refinement(m.text, []).kind !== "new") return
  if (kind === "hold") return kind
  if (kind === "vague" && (m.media?.length || m.cites?.length)) return
  if (answering(p, m)) return
  // “What if we add CSV?” and then “Go ahead” can arrive together.
  if (notes.some(o => o !== m && o.by === m.by && o.at >= m.at && GO.test(fold(o.text)) && !HOLD.test(fold(o.text)))) return
  return kind
}

const WHAT: Record<Talk, string> = {
  explore: "still thinks aloud. Give useful feedback and one focused question with choices, no quest yet",
  inform: "asks for information or something to look at. Answer it here in full, no quest",
  vague: "names a wish without saying what should be different. Give useful feedback and one focused question with choices, no quest yet",
  hold: "says that no quest may be made yet. Talk it through here",
}

/** One line for each such note, beside the open notes. */
export function talkHints(p: Project, notes: readonly Note[]): string[] {
  return notes.flatMap(m => {
    const kind = talkFirst(p, m, notes)
    return kind ? [`Note ${tag(m.id)} ${WHAT[kind]}.`] : []
  })
}

const rows = (x: unknown): Record<string, unknown>[] => Array.isArray(x) ? x.filter(v => v && typeof v === "object" && !Array.isArray(v)) : []

/** The notes that this answer makes quests of although they should be talked about first. Reads the answer, applies nothing. */
export function tooSoon(p: Project, notes: readonly Note[], a: Answer, noteOf: (id: unknown) => Note | undefined): { ask: string[]; forbidden: boolean } {
  const quests = rows(a.quests).filter(q => q.title || q.goal)
  const items = rows(a.coverage?.items)
  const makes = (m: Note) => rows(a.notes).some(n => noteOf(n.id) === m && typeof n.became === "string" && /^\s*quest\b/.test(n.became))
    || quests.some(q => {
      if (Array.isArray(q.notes) && q.notes.length) return q.notes.some(id => noteOf(id) === m)
      if (Array.isArray(q.items) && q.items.length) return items.some(i => (q.items as unknown[]).includes(i.key) && noteOf(i.note) === m)
      return notes.length === 1
    })
  const ask: string[] = []
  let forbidden = false
  for (const m of notes) {
    const kind = talkFirst(p, m, notes)
    if (!kind || !makes(m)) continue
    if (kind === "hold") forbidden = true
    ask.push(`Nothing of your last answer was applied and no quest exists. Note ${tag(m.id)} ${WHAT[kind]}.${kind === "hold" ? "" : " Only when its own words or an earlier approval clearly ask for this work, send the quest again and say in \"why\" which words."}`)
  }
  return { ask, forbidden }
}
