/** What the Angel found: read, compared with the rounds before, counted. */
import { alike } from "../leaders.ts"
import type { Finding } from "../types.ts"
import { AFTER_LIVE } from "../leftovers.ts"
import { FINDING_MAX, FINDINGS_MAX, clean, list, texts } from "./kept.ts"
import { plainLine } from "./say.ts"

export const normFinding = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase()

export function checkProblems(a: { problems?: unknown; checks?: unknown }): string[] {
  const probs = texts(a.problems, FINDINGS_MAX, FINDING_MAX)
  const seen = new Set(probs.map(normFinding))
  const badChecks = list(a.checks, FINDINGS_MAX)
    .filter(c => c?.passed === false)
    .map(c => {
      const w = clean(c.what, FINDING_MAX), s = clean(c.saw, FINDING_MAX)
      return w && s ? `${w}: ${s}` : w || s
    })
    .filter(x => x && !seen.has(normFinding(x)))
  return [...probs, ...badChecks]
}

export type RawFinding = { text: string; plain?: string; weight: "must" | "later"; was?: number; asked?: { of?: number; what: string; saw: string } }

export const REPEAT_STOP = new Set(
  "a an and are as at be been being but by can could did do does for from had has have in into is it its just no not of on only or see still that the their them then there these they this those to was were what when where which while who why will with above below also".split(" "),
)
export const REPEAT_GENERIC = new Set(
  "absent broken bug bugs error errors fail failed failing fails failure finding findings fix fixed issue issues missing problem problems working works wrong".split(" "),
)

export function repeatTokens(s: string): string[] {
  return [...new Set(
    (s.toLowerCase().match(/[\p{L}\p{N}]+(?:[._/-][\p{L}\p{N}]+)*/gu) ?? [])
      .filter(w => !REPEAT_STOP.has(w) && (w.length >= 2 || /^\d+$/.test(w))),
  )]
}

export const stemToken = (w: string) =>
  w.length > 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y`
  : w.length > 4 && /(?:s|x|z|ch|sh)es$/.test(w) ? w.slice(0, -2)
  : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1)
  : w

export function covers(short: string, long: string): boolean {
  const ns = normFinding(short), nl = normFinding(long)
  if (!ns || !nl) return false
  if (ns === nl) return true
  const st = repeatTokens(short)
  const nonGeneric = st.filter(w => !REPEAT_GENERIC.has(w))
  if (!nonGeneric.length) return false
  const lt = repeatTokens(long)
  if (!lt.length) return false
  const lSet = new Set(lt)
  const lStem = new Set(lt.map(stemToken))
  const lPref = new Set(lt.filter(w => w.length >= 6).map(w => w.slice(0, 6)))
  const has = (w: string) => lSet.has(w) || lStem.has(stemToken(w)) || (w.length >= 6 && lPref.has(w.slice(0, 6)))
  if (st.some(w => /^\d+$/.test(w) && !lSet.has(w))) return false
  if (ns.length >= 10 && nl.includes(ns)) return true
  let hit = 0, ngHit = 0
  for (const w of st) {
    if (!has(w)) continue
    hit++
    if (!REPEAT_GENERIC.has(w)) ngHit++
  }
  return (nonGeneric.length >= 2 && ngHit * 4 >= nonGeneric.length * 3)
    || (nonGeneric.length === 1 && ngHit === 1 && st.length >= 2 && hit === st.length)
}

export function askedRepeatsFinding(asked: { what: string; saw: string }, text: string, findingText: string): boolean {
  if (normFinding(text) === normFinding(findingText)) return true
  if (covers(asked.saw, findingText) || covers(findingText, asked.saw)) return true
  if (covers(findingText, `${asked.what} ${asked.saw}`)) return true
  if (asked.saw.length <= 2_000 && findingText.length <= 2_000 && alike(asked.saw, findingText)) return true
  return false
}

export function readRawFindings(a: { findings?: unknown; problems?: unknown }): RawFinding[] {
  const out: RawFinding[] = []
  const seen = new Set<string>()
  for (const item of list(a.findings, FINDINGS_MAX)) {
    if (typeof item === "string") {
      const text = clean(item, FINDING_MAX)
      if (text) { out.push({ text, weight: "must" }); seen.add(normFinding(text)) }
      continue
    }
    if (!item || typeof item !== "object") continue
    const rec = item as { text?: unknown; plain?: unknown; stops?: unknown; was?: unknown }
    const said = clean(rec.text, FINDING_MAX)
    if (!said) continue
    const text = rec.stops === "live" ? clean(`${AFTER_LIVE} ${said}`, FINDING_MAX) : said
    const plain = plainLine(rec.plain) || undefined
    const weight: "must" | "later" = rec.stops === "later" || rec.stops === "live" ? "later" : "must"
    const was = typeof rec.was === "number" && Number.isInteger(rec.was) && rec.was >= 0 ? rec.was : undefined
    out.push({ text, ...(plain && { plain }), weight, was })
    seen.add(normFinding(text))
  }
  for (const item of list(a.problems, FINDINGS_MAX)) {
    const text = clean(item, FINDING_MAX)
    if (!text || seen.has(normFinding(text))) continue
    out.push({ text, weight: "must" })
    seen.add(normFinding(text))
  }
  return out
}

export function readMissingAsked(raw: unknown): RawFinding[] {
  const out: RawFinding[] = []
  for (const item of list(raw, FINDINGS_MAX)) {
    if (!item || typeof item !== "object") continue
    const rec = item as { of?: unknown; what?: unknown; there?: unknown; saw?: unknown; was?: unknown; plain?: unknown; live?: unknown }
    if (rec.there === true) continue
    // It can only be seen once people use it, so it stops nobody: quest 74 was sent back four times for chats that cannot exist before it is live.
    const live = rec.live === true
    const what = clean(rec.what, FINDING_MAX)
    const saw = clean(rec.saw, FINDING_MAX)
    const ofN = typeof rec.of === "number" && Number.isInteger(rec.of) && rec.of > 0 ? rec.of : undefined
    const was = typeof rec.was === "number" && Number.isInteger(rec.was) && rec.was >= 0 ? rec.was : undefined
    const label = what || (ofN ? `wish ${ofN}` : "something asked for")
    const text = clean(`${live ? AFTER_LIVE : "Asked for and not there:"} ${label}${saw ? ` (${saw})` : ""}`, FINDING_MAX)
    const plain = plainLine(rec.plain) || undefined
    if (text) out.push({ text, ...(plain && { plain }), weight: live ? "later" : "must", was, asked: { of: ofN, what, saw } })
  }
  return out
}

export const readGone = (raw: unknown) => new Set(
  list(raw, FINDINGS_MAX).filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0),
)

export function askedUsable(raw: unknown, wishes: { n: number; text: string }[]): boolean {
  if (!Array.isArray(raw)) return false
  const items = raw.slice(0, FINDINGS_MAX)
  if (wishes.length > 0 && !items.length) return false
  const covered = new Set<number>()
  for (const item of items) {
    if (!item || typeof item !== "object") return false
    const rec = item as { of?: unknown; there?: unknown; saw?: unknown }
    if (typeof rec.there !== "boolean") return false
    if (!clean(rec.saw, 1_000)) return false
    if (typeof rec.of === "number" && Number.isInteger(rec.of)) covered.add(rec.of)
  }
  return wishes.every(w => covered.has(w.n))
}

/** What failed in the text of a proof, without times and numbers: the parts of the check, else its lines of error, else the command. */
export function failedParts(text: string): Set<string> {
  const lines = text.split("\n").map(l => l.trim())
  const same = (l: string) => l.replace(/\b[0-9a-f]{12,}\b/g, "").replace(/\d+(\.\d+)?/g, "#").replace(/\s+/g, " ").slice(0, 160).toLowerCase()
  const last = lines.findLast(l => /^Failed: \S/.test(l))
  if (last) return new Set(last.slice(8).split(/[,\s]+/).filter(Boolean))
  const parts = lines.filter(l => /^FAIL\b/.test(l)).map(l => same(l.replace(/ \(exit .*$/, "")))
  if (parts.length) return new Set(parts)
  const errors = lines.filter(l => /^(\S*error|\(fail\)|✗|×)/i.test(l) && !/^error: script /.test(l)).map(same)
  return new Set(errors.length ? errors : [same(lines[0] ?? "")])
}

/** 0 when a proof failed over something that no earlier round failed over. Without this every failed check counts as the same old fault, and a quest gives up over three different ones. */
export function proofWas(text: string, earlier: Finding[] | undefined): 0 | undefined {
  const now = failedParts(text)
  return (earlier ?? []).some(f => /^(\$ |Page: |Picture: )/.test(f.text) && [...failedParts(f.text)].some(p => now.has(p))) ? undefined : 0
}

export function applyFindings(
  earlier: Finding[] | undefined,
  incoming: RawFinding[],
  round: number,
  gone: Set<number>,
  closeUnmentionedMusts: boolean,
): { findings: Finding[]; musts: { n: number; text: string; isNew: boolean }[]; hasLaterGiven: boolean } {
  const findings: Finding[] = (earlier ?? []).map(f => ({
    ...f,
    rounds: [...f.rounds],
    ...(f.wishes?.length && { wishes: [...f.wishes] }),
  }))
  const earlierByN = new Map(findings.map(f => [f.n, f]))
  const earlierByNorm = new Map(findings.map(f => [normFinding(f.text), f]))
  const earlierByWish = new Map<number, Finding[]>()
  for (const f of findings) {
    for (const w of f.wishes ?? []) {
      const arr = earlierByWish.get(w)
      if (arr) arr.push(f)
      else earlierByWish.set(w, [f])
    }
  }
  let nextN = 1 + Math.max(0, ...findings.map(f => f.n))

  type Merged = { text: string; plain?: string; weight: "must" | "later"; prev?: Finding; isNew: boolean; fromAsked: boolean; wishes: number[] }
  const merged: Merged[] = []
  const mergedByNorm = new Map<string, Merged>()
  const pushWish = (list: number[], ofN?: number) => { if (ofN !== undefined && !list.includes(ofN)) list.push(ofN) }

  for (const item of incoming) {
    // A wish that only shows in use is a later one like any other. All else that was asked for and is missing is a must.
    if (item.asked && item.weight === "must") continue
    const norm = normFinding(item.text)
    if (!norm) continue
    const byWas = item.was !== undefined && item.was > 0 ? earlierByN.get(item.was) : undefined
    const prev = byWas ?? earlierByNorm.get(norm)
    const itemIsNew = !prev && item.was === 0
    const cur = mergedByNorm.get(norm)
    if (cur) {
      if (!cur.prev && prev) cur.prev = prev
      if (!cur.plain && item.plain) cur.plain = item.plain
      if (item.weight === "must") {
        if (cur.weight !== "must") {
          cur.text = item.text
          cur.weight = "must"
          cur.isNew = !cur.prev && item.was === 0
        } else {
          cur.isNew = cur.isNew && itemIsNew
        }
      } else if (cur.prev) {
        cur.isNew = false
      }
    } else {
      const m: Merged = { text: item.text, ...(item.plain && { plain: item.plain }), weight: item.weight, prev, isNew: itemIsNew, fromAsked: false, wishes: item.asked?.of !== undefined ? [item.asked.of] : [] }
      merged.push(m)
      mergedByNorm.set(norm, m)
    }
  }

  const usedWishPrev = new Set<number>()
  for (const item of incoming) {
    if (!item.asked || item.weight !== "must") continue
    const norm = normFinding(item.text)
    if (!norm) continue
    const byWas = item.was !== undefined && item.was > 0 ? earlierByN.get(item.was) : undefined
    const byNorm = earlierByNorm.get(norm)
    const sameRoundMust = merged.find(m => !m.fromAsked && m.weight === "must" && askedRepeatsFinding(item.asked!, item.text, m.text))
    if (sameRoundMust) {
      pushWish(sameRoundMust.wishes, item.asked.of)
      if (!sameRoundMust.plain && item.plain) sameRoundMust.plain = item.plain
      if ((item.was !== undefined && item.was > 0) || byNorm) {
        sameRoundMust.isNew = false
        if (!sameRoundMust.prev) sameRoundMust.prev = byWas ?? byNorm
      }
      continue
    }

    let prev: Finding | undefined
    let itemIsNew: boolean
    if (item.was !== undefined && item.was > 0) {
      prev = byWas ?? byNorm
      itemIsNew = false
    } else if (item.was === 0) {
      prev = byNorm
      itemIsNew = !prev
    } else {
      const byWish = item.asked.of !== undefined ? earlierByWish.get(item.asked.of) : undefined
      const picked = byWish?.find(f => f.open && !usedWishPrev.has(f.n)) ?? byWish?.find(f => !usedWishPrev.has(f.n)) ?? byWish?.[0]
      prev = byNorm ?? picked
      if (picked && prev === picked) usedWishPrev.add(picked.n)
      itemIsNew = !prev && item.asked.of !== undefined
    }

    const cur = mergedByNorm.get(norm)
    if (cur) {
      if (!cur.prev && prev) cur.prev = prev
      if (!cur.plain && item.plain) cur.plain = item.plain
      pushWish(cur.wishes, item.asked.of)
      if (cur.weight !== "must") {
        cur.text = item.text
        cur.weight = "must"
        cur.isNew = !cur.prev && itemIsNew
      } else {
        cur.isNew = cur.isNew && itemIsNew
      }
    } else {
      const wishes = item.asked.of !== undefined ? [item.asked.of] : []
      const m: Merged = { text: item.text, ...(item.plain && { plain: item.plain }), weight: "must", prev, isNew: itemIsNew, fromAsked: true, wishes }
      merged.push(m)
      mergedByNorm.set(norm, m)
    }
  }

  const mustClaims = new Set<number>()
  for (const m of merged) {
    if (m.weight === "must" && m.prev) mustClaims.add(m.prev.n)
  }

  const mentioned = new Set<number>()
  const claimedEarlier = new Set<number>()
  const musts: { n: number; text: string; isNew: boolean }[] = []
  let hasLaterGiven = false

  const addWishes = (entry: Finding, ws: number[]) => {
    if (!ws.length) return
    entry.wishes = [...new Set([...(entry.wishes ?? []), ...ws])]
  }

  for (const m of merged) {
    let entry: Finding
    if (m.prev && !claimedEarlier.has(m.prev.n) && !(m.weight === "later" && m.prev.weight === "must" && mustClaims.has(m.prev.n))) {
      entry = m.prev
      const sameText = normFinding(entry.text) === normFinding(m.text)
      delete entry.failedCheck
      entry.text = m.text
      if (m.plain) entry.plain = m.plain
      else if (!sameText) delete entry.plain
      if (!entry.rounds.includes(round)) entry.rounds.push(round)
      entry.open = true
      if (m.weight === "must") entry.weight = "must"
      else if (m.text.startsWith(AFTER_LIVE)) entry.weight = "later"
      addWishes(entry, m.wishes)
      claimedEarlier.add(m.prev.n)
    } else {
      entry = { n: nextN++, text: m.text, ...(m.plain && { plain: m.plain }), weight: m.weight, rounds: [round], open: true }
      addWishes(entry, m.wishes)
      findings.push(entry)
    }
    mentioned.add(entry.n)
    if (entry.weight === "must") {
      musts.push({ n: entry.n, text: entry.text, isNew: m.isNew })
    } else {
      hasLaterGiven = true
    }
  }

  for (const f of findings) {
    if (mentioned.has(f.n)) continue
    if (f.weight === "must") {
      if (closeUnmentionedMusts) f.open = false
    } else if (gone.has(f.n)) {
      f.open = false
    }
  }

  return { findings, musts, hasLaterGiven }
}
