import { readWhen } from "../when.ts"
import type { Note } from "./shared.ts"

const fold = (s: string) => s.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase()
const aboutSchedule = /\b(?:schedules?|schedul(?:ing|er)|routines?|recurr(?:ing|ence)|automat(?:e|ion)|agend\w*|rotinas?|program\w*)\b/
const create = /\b(?:set|add|create|schedule|configure|automate|adicione|crie|agende|programe|configure)\b/
const createLead = /^(?:set|add|create|schedule|configure|adicione|crie|agende|programe|configure)\s+/i
const disabling = /\b(?:stop|pause|disable|turn\s+\w*\s*off|off|desativ\w*|deslig\w*|paus\w*|par(?:e|ar))\b/
const enabling = /\b(?:enable|resume|start|turn\b[^,;]*\bon|ativ\w*|lig\w*|retom\w*)\b/
const timeChange = /\b(?:set|change|move|reschedule|tidy|tighten|clear|clean|learn|alter\w*|mud\w*|limp\w*|aprend\w*)\b/
const immediate = /\b(?:now|right away|immediately|agora|ja|imediatamente)\b/
const runAction = /\b(?:run|execute|clear|clean|tidy|learn|tighten|rod\w*|execut\w*|limp\w*|aprend\w*)\b/
const builtInWords: Record<string, RegExp> = {
  memory: /\b(?:memor(?:y|ia)|tighten|tidy)\b/,
  learn: /\b(?:learn\w*|aprend\w*)\b/,
  threads: /\b(?:threads?|conversas?)\b/,
}
const skip = /^(?:what|why|when|where|which|who|how|o que|por que|quando|onde|qual|quem|como)\b/
const negated = /\b(?:do not|don't|never|nao|nunca)\b/
const discussingUI = /\b(?:page|screen|interface|ui|layout|design|pagina|tela)\b/

function source(notes: Note[]): string[] {
  return notes.filter(note => !note.habit && !note.todo && !note.wake && !note.hops && !note.back)
    .flatMap(note => note.text.slice(0, 4_000).split(/[\n.!?]+/))
    .map(s => s.trim()).filter(s => s && !skip.test(fold(s)))
}

export function routineRequested(notes: Note[]): boolean {
  return source(notes).some(text => {
    const words = fold(text)
    if (discussingUI.test(words) || disabling.test(words) || negated.test(words)) return false
    return [text, ...text.split(/[,;]/)].some(part => readWhen(part.trim().replace(createLead, "")))
      || (aboutSchedule.test(words) && create.test(words) && !Object.values(builtInWords).some(pattern => pattern.test(words)))
  })
}

/** Match the requested action on the named schedule. A stop instruction cannot start work. */
export function scheduleRequested(notes: Note[], entry: Record<string, unknown>): boolean {
  const target = String(entry.name ?? "").trim().toLowerCase()
  return source(notes).some(text => {
    const words = fold(text)
    if (discussingUI.test(words)) return false
    const clauses = words.split(/[,;]|\s+(?:and|e)\s+(?=(?:turn|clear|clean|stop|pause|start|enable|disable|run|ativ|desativ|limp|paus)\w*\b)/)
    return clauses.some(clause => {
      if (negated.test(clause)) return false
      const named = Object.values(builtInWords).some(pattern => pattern.test(clause))
      if (named ? !builtInWords[target]?.test(clause) : !aboutSchedule.test(clause)) return false
      const off = disabling.test(clause)
      if (entry.on === false && !off) return false
      if (entry.on === true && (off || !enabling.test(clause))) return false
      if (entry.run === true && (off || !runAction.test(clause) || !immediate.test(clause))) return false
      if (typeof entry.when === "string" && entry.when.trim() && (off || (!timeChange.test(clause) && !readWhen(clause)))) return false
      return true
    })
  })
}
