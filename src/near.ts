/**
 * Which quests are near to some words. Ichor finds them and the God decides, so this has to miss little and may name a few too many.
 * Wishes come in several languages about the same things, so the words that matter have one meaning in all of them.
 */
import type { Quest, Task } from "./types.ts"

const SMALL = new Set((
  "a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its just like may me more most my no not of off on one only or our out over so some such than that the their them then there these they this those to too under up us very was we were what when where which while who why will with would you your also want wants need needs make makes made get gets got should please um uh eh ok okay thing things new now today still " +
  "quest quests god gods ichor owner wish wishes small way true done words word own person user users app everything every each all any after before first comes come same second three two part other something " +
  "der die das den dem des ein eine einen einem einer und oder aber ich du er sie es wir ihr mich mir dich dir uns man ist sind war sein wird werden kann konnen will wollen soll sollen muss mussen mochte bitte mal machen mach macht dass wenn wie was wer wo auch noch nur nicht kein keine fur mit von vom zu zum zur auf aus bei im in am an um als so also doch schon jede jeder jedes jeden alle alles viel mehr neu neue neuen selber " +
  "o os as um uma uns umas e ou mas eu tu ele ela nos eles que se com sem de do da dos das no na nos nas em por para pra pro ao aos quero queria preciso fazer faz faca tem ter ser esta ta sao foi muito mais menos meu minha seu sua isso isto esse essa este tudo todo todos cada novo nova tambem ja nao so mesmo dele dela"
).split(" "))

/** One meaning, and how it begins in English, German and Portuguese. The longest beginning wins. */
const MEANS = ([
  "question questi frage pergunt", "answer answer antwort respost respond", "inbox inbox posteing caixa", "notify notif benachr aviso avisa push", "model model", "choose picker select chooser choos auswahl auswahl wahl escolh",
  "settings setting einstell configurac ajuste", "map map karte mapa", "city cit stadt stadte cidade", "world world welt mundo", "voice voice sprachna stimme voz audio", "speech speech dictat diktat diktier ditad fala transcri stt", "message message nachricht mensag",
  "file file datei arquiv attach anhang anexo", "picture pictur image bild imagem image foto photo", "draw draw drauf mal malen zeichn desenh mark pfeil arrow stift", "undo undo zuruckn ruckgan desfa revert taken take back", "page page seite pagin",
  "icon icon symbol icone", "sound sound klang ton som gerausch", "cost cost kost custo preis preco price euro", "estimate eta estimat dauer schatz estimativ", "todo todo to-do aufgabe tarefa task", "list list", "schedule schedul zeitplan agenda",
  "server server", "skill skill fahig habilid", "tavern tavern", "dark dark dunkel escur", "remind remind erinner lembr", "invoice invoic rechnung fatur", "customer custom kunde client", "download downlo herunt runterl export baix", "late late verspat atrasad", "search search such busca pesquis",
  "tooltip tooltip", "tab tab", "quota quota kontin", "workspace workspa projekt projeto project repo", "logo logo", "account account konto conta", "share share teil compart", "count count zahl anzahl conta", "language language sprache idioma", "colour colo farbe cor", "delete delet losch apag",
  "limit limit grenze", "key key schlussel chave", "phone phone handy telefon celular mobile", "campaign campai kampag campanh", "cut cut cuts schneid cort split", "small-change lane", "cite cite quote zitier zitat cita", "fresh fresh reset", "health healthy alive",
] as const).flatMap(line => { const [mean, ...starts] = line.split(" "); return [mean!, ...starts].map(s => [s, mean!] as const) }).sort((a, b) => b[0].length - a[0].length)

const plain = (text: string) => text.toLowerCase().replace(/ß/g, "ss").normalize("NFD").replace(/\p{M}/gu, "")
const kept = new Map<string, string>()
const mean = (w: string) => {
  let m = kept.get(w)
  if (m === undefined) {
    // Short beginnings such as "mal" or "cor" count only as whole words.
    m = MEANS.find(([s]) => s.length >= 4 ? w.startsWith(s) : w === s || w === `${s}s`)?.[1] ?? w.slice(0, 6)
    if (kept.size > 20_000) kept.clear()
    kept.set(w, m)
  }
  return m
}
export const meanings = (text: string) => new Set((plain(text).match(/[\p{L}\p{N}][\p{L}\p{N}-]*/gu) ?? []).filter(w => w.length > 1 && !SMALL.has(w) && !/^\d+$/.test(w)).map(mean))

/** What somebody said themselves stands in quotation marks at the start of most goals. */
const said = (q: Quest) => `${(q.goal.match(/"[^"\n]{8,}"/g) ?? []).slice(0, 3).join(" ")} ${(q.words ?? []).map(w => w.slice(0, 300)).join(" ")}`
type Seen = { title: Set<string>; said: Set<string>; goal: Set<string> }
const seen = new WeakMap<Quest, Seen>()
const look = (q: Quest): Seen => {
  let s = seen.get(q)
  if (!s) seen.set(q, s = { title: meanings(q.title), said: meanings(said(q)), goal: meanings(q.goal.slice(0, 2_500)) })
  return s
}

export type Near = {
  q: Quest
  /** How much of the words this quest is about, 0 to 1. */
  score: number
  /** How much of its title the words speak of, 0 to 1. */
  title: number
}

/** The quests that these words are most likely about, the nearest first. */
export function nearest(text: string, quests: readonly Quest[], most = 5, least = 0.12): Near[] {
  const wanted = meanings(text)
  if (!wanted.size || !quests.length) return []
  const docs = quests.map(q => ({ q, s: look(q) }))
  const often = new Map<string, number>()
  for (const { s } of docs) for (const t of new Set([...s.title, ...s.said])) often.set(t, (often.get(t) ?? 0) + 1)
  const weight = (t: string) => Math.log(1 + (docs.length + 4) / ((often.get(t) ?? 0) + 1))
  let full = 0
  for (const t of wanted) full += weight(t)
  return docs.map(({ q, s }) => {
    let hit = 0, inTitle = 0, all = 0
    for (const t of wanted) hit += weight(t) * (s.title.has(t) ? 1 : s.said.has(t) ? 0.8 : s.goal.has(t) ? 0.4 : 0)
    for (const t of s.title) { all += weight(t); if (wanted.has(t)) inTitle += weight(t) }
    return { q, score: hit / full, title: all ? inTitle / all : 0 }
  }).filter(x => x.score >= least || x.title >= 0.5).sort((a, b) => b.score + b.title * 0.5 - a.score - a.title * 0.5 || b.q.n - a.q.n).slice(0, most)
}

/** Two quests are doubles when each one speaks of the other. The words of a person count more than a long goal, and only those
 * that the goal repeats: a message can hold other wishes too. */
export const DOUBLE = 0.08
export const SURE = 0.6
type Words = Pick<Quest, "title" | "goal">
const core = (q: Words) => {
  const own = (q.goal.match(/"[^"\n]{8,}"/g) ?? []).slice(0, 2).join(" ") || q.goal.slice(0, 200)
  return `${q.title} ${own}`
}
/** The one that wants most likely the same as this new quest, among `quests`, with how sure that is. */
export function doubleOf(x: Words, quests: readonly Quest[], least = DOUBLE): { q: Quest; sure: number } | undefined {
  const made = { id: "", n: 0, project: "", state: "posted", round: 1, at: 0, ...x } as Quest
  let best: { q: Quest; sure: number } | undefined
  for (const there of nearest(core(x), quests, quests.length, 0)) {
    const back = nearest(core(there.q), [...quests.filter(q => q !== there.q), made], quests.length + 1, 0).find(y => y.q === made)
    const sure = there.score * (back?.score ?? 0)
    if (sure >= least && sure > (best?.sure ?? 0)) best = { q: there.q, sure }
  }
  return best
}

/** Of the parts that are being built, those that some words are about. All of them when no one stands out. */
export function touched<T extends Pick<Task, "title" | "brief">>(tasks: readonly T[], text: string): T[] {
  const wanted = meanings(text)
  if (tasks.length < 2 || !wanted.size) return [...tasks]
  const often = tasks.map(t => ({ t, has: meanings(`${t.title} ${t.brief}`) }))
  const scored = often.map(({ t, has }) => ({ t, hit: [...wanted].filter(w => has.has(w)).length / wanted.size }))
  const top = Math.max(...scored.map(x => x.hit))
  return top < 0.3 ? [...tasks] : scored.filter(x => x.hit >= top * 0.6).map(x => x.t)
}
