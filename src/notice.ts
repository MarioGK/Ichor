/**
 * Pure plain-English wording for the pre-"Go live" card:
 * 1. What will customers notice?
 * 2. Does it touch payments, taxes, signing in or stored data?
 * 3. Can it be taken back?
 * Plus one short summary line (<=110 chars). No store, no DOM; usable on server and browser.
 */
import type { Quest, Shot, TakeBackAnswer, TouchArea } from "./types.ts"

const AREA_ORDER: readonly TouchArea[] = ["payments", "taxes", "signin", "data"]

const AREA_LABEL: Record<TouchArea, string> = {
  payments: "payments",
  taxes: "taxes",
  signin: "signing in",
  data: "stored data",
}

/** Shared by the owner status, Inbox, board, chat and quest approval cards. */
export function releaseMove(live: boolean) {
  return {
    id: "push",
    say: live ? "Go live" : "Update repository",
    tip: live ? "Put the finished work live." : "Save the reviewed changes to the project repository.",
    main: true,
  }
}

export const PUSH_NOTE = "Ichor marks this delivered when the repository updates, without checking a live site."

const LINE_MAX = 110
const READING = "Ichor is still reading the changes."
const CUSTOMERS_UNSURE = "Ichor is not sure what customers will notice."
const NOTHING_TOUCHED = "Ichor found no change to payments, taxes, signing in or stored data."

/** Forbidden phrasing: never promise "safe", "safely" or "no risk". */
const FORBIDDEN = /\bsafe\w*|\bno\s+risk\b/i

export type NoticeView = {
  /** True when `q.notice` exists and matches `q.commit`. */
  ready: boolean
  /** Plain answer to: What will customers notice? */
  customers: string
  /** Plain answer to: Does it touch payments, taxes, signing in or stored data? */
  touches: string
  /** Plain answer to: Can it be taken back? */
  takeBack: string
  /** One short summary line, <= 110 characters. */
  line: string
  touched: TouchArea[]
  unsure: TouchArea[]
  takeBackState: TakeBackAnswer | "reading"
  /** Before/after picture pair from `q.shots`, present only when both exist. */
  pair?: { before: Shot; after: Shot }
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

function clipWord(text: string, max: number): string {
  const s = oneLine(text)
  if (!s || s.length <= max) return s
  if (max <= 1) return max === 1 ? "…" : ""
  const head = s.slice(0, max - 1)
  if (/\s/.test(s[max - 1]!)) return `${head.trimEnd()}…`
  const sp = head.lastIndexOf(" ")
  return `${(sp > 0 ? head.slice(0, sp) : head).trimEnd()}…`
}

function joinWords(items: string[], conj: "and" | "or"): string {
  if (items.length === 0) return ""
  if (items.length === 1) return items[0]!
  if (items.length === 2) return `${items[0]} ${conj} ${items[1]}`
  return `${items.slice(0, -1).join(", ")} ${conj} ${items.at(-1)}`
}

function hasForbidden(text: string): boolean {
  return FORBIDDEN.test(text)
}

function customerSentence(q: Pick<Quest, "customers" | "built">): string {
  const c = oneLine(q.customers ?? "")
  if (c && !hasForbidden(c)) return clipWord(c, 160)
  const b = oneLine(q.built ?? "")
  if (b && !hasForbidden(b)) return clipWord(b, 160)
  return CUSTOMERS_UNSURE
}

function takeBackSentence(
  state: TakeBackAnswer,
  touched: readonly TouchArea[],
): string {
  if (state === "yes") return "Yes. No stored data or payments are touched."
  if (state === "no") return "No. Deleted or dropped stored data does not come back."
  if (state === "unsure") return "Ichor is not sure if this can be taken back."
  const hasData = touched.includes("data")
  const hasPayments = touched.includes("payments")
  if (hasData && hasPayments) return "Only partly. Changed stored data does not come back, and payments already made stay."
  if (hasData) return "Only partly. Changed stored data does not come back."
  if (hasPayments) return "Only partly. Payments already made stay."
  return "Only partly."
}

function takeBackShort(state: TakeBackAnswer): string {
  if (state === "yes") return "Can be taken back."
  if (state === "partly") return "Can only partly be taken back."
  if (state === "no") return "Cannot be taken back."
  return "Not sure if it can be taken back."
}

function extractPair(shots?: readonly Shot[]): { before: Shot; after: Shot } | undefined {
  if (!shots?.length) return undefined
  const before = shots.find(s => s.pair === "before")
  const after = shots.find(s => s.pair === "after")
  return before && after ? { before, after } : undefined
}

/** Turns a quest into the three plain answers and one short line (<=110 chars). */
export function noticeOf(
  q: Pick<Quest, "commit" | "customers" | "built" | "notice" | "shots">,
): NoticeView {
  const customers = customerSentence(q)
  const pair = extractPair(q.shots)
  const notice = q.notice
  const ready = Boolean(notice && q.commit && notice.commit === q.commit)

  if (!ready || !notice) {
    return {
      ready: false,
      customers,
      touches: READING,
      takeBack: READING,
      line: READING,
      touched: [],
      unsure: [],
      takeBackState: "reading",
      ...(pair && { pair }),
    }
  }

  const touched = AREA_ORDER.filter(k => notice.areas[k].state === "yes")
  const unsure = AREA_ORDER.filter(k => notice.areas[k].state === "unsure")
  let tb: TakeBackAnswer = notice.takeBack.state
  if (tb === "yes") {
    if (notice.incomplete || unsure.includes("data") || unsure.includes("payments")) tb = "unsure"
    else if (touched.includes("data") || touched.includes("payments")) tb = "partly"
  }

  let touches: string
  let line: string

  if (touched.length === 0 && unsure.length === 0) {
    touches = NOTHING_TOUCHED
    line = `No change found to payments, taxes, signing in or stored data. ${takeBackShort(tb)}`
  } else if (touched.length > 0 && unsure.length === 0) {
    const names = joinWords(touched.map(k => AREA_LABEL[k]), "and")
    touches = `Touches ${names}.`
    line = `Touches ${names}. ${takeBackShort(tb)}`
  } else if (touched.length === 0) {
    const names = joinWords(unsure.map(k => AREA_LABEL[k]), "or")
    touches = `Ichor is not sure if this touches ${names}.`
    line = unsure.length === AREA_ORDER.length
      ? `Ichor is not sure what this touches. ${takeBackShort(tb)}`
      : `Not sure if it touches ${names}. ${takeBackShort(tb)}`
  } else {
    const yesNames = joinWords(touched.map(k => AREA_LABEL[k]), "and")
    const unsureNames = joinWords(unsure.map(k => AREA_LABEL[k]), "or")
    touches = `Touches ${yesNames}. Ichor is not sure about ${unsureNames}.`
    line = `Touches ${yesNames}; unsure about others. ${takeBackShort(tb)}`
  }

  return {
    ready: true,
    customers,
    touches,
    takeBack: takeBackSentence(tb, touched),
    line: clipWord(line, LINE_MAX),
    touched,
    unsure,
    takeBackState: tb,
    ...(pair && { pair }),
  }
}
