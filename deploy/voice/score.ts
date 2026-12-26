/**
 * Pure scoring for voice-to-text benchmarks:
 * - Word Error Rate (WER) after folding case, punctuation and accents.
 * - Names right out of names spoken (exact spelling and casing, word-bounded).
 * - Fillers left (excess fillers over any real words in the reference, preserving PT 'um' and 'é').
 * - Words added (Levenshtein insertions against the reference).
 * - Made-up words for silence/noise entries.
 */

export type Segment = {
  voice: "en" | "pt" | "silence"
  text: string
  pauseAfterMs: number
}

export type NoiseSpec =
  | { kind: "none" }
  | { kind: "steady"; snrDb?: number; level?: number }
  | { kind: "babble"; snrDb?: number; level?: number }

export type Recording = {
  id: string
  description: string
  language: "en" | "pt" | "mixed"
  noise?: NoiseSpec
  silenceOrNoise?: boolean
  segments: Segment[]
  literal: string
  wanted: string
  names: string[]
  fillers: string[]
  keepWords?: string[]
}

export type VoiceSet = {
  version: number
  seed: number
  names: string[]
  recordings: Recording[]
}

export type NameScore = {
  name: string
  spoken: number
  right: number
}

export type TextScore = {
  refWords: number
  hypWords: number
  substitutions: number
  deletions: number
  insertions: number
  edits: number
  wer: number
  wordsAdded: number
  namesSpoken: number
  namesRight: number
  nameDetails: NameScore[]
  fillersSpoken: number
  fillersLeft: number
  madeUpWords: number
}

export type RecordingScore = {
  wanted: TextScore
  literal: TextScore
}

export type AggregateScore = {
  recordings: number
  speechRecordings: number
  silenceOrNoiseRecordings: number
  refWords: number
  hypWords: number
  edits: number
  wer: number
  meanWer: number
  namesSpoken: number
  namesRight: number
  nameRate: number
  fillersSpoken: number
  fillersLeft: number
  wordsAdded: number
  madeUpWords: number
}

/** Lowercases, strips diacritics, drops apostrophes inside words, and splits on non-word characters. */
export function normalizeWords(text: string): string[] {
  const folded = text
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
  return folded ? folded.split(/\s+/) : []
}

/** Tokenizes preserving diacritics (lowercased) so Portuguese 'hã'/'éé' stay distinct from 'há'/'é'. */
function rawTokens(text: string): string[] {
  const cleaned = text
    .normalize("NFC")
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
  return cleaned ? cleaned.split(/\s+/) : []
}

export type Alignment = {
  substitutions: number
  deletions: number
  insertions: number
  edits: number
}

/** Minimum word-level Levenshtein alignment between reference and hypothesis word arrays. */
export function alignWords(ref: readonly string[], hyp: readonly string[]): Alignment {
  const n = ref.length
  const m = hyp.length
  // dp holds total edits; back holds op: 0=match, 1=sub, 2=del, 3=ins
  const width = m + 1
  const dp = new Uint32Array((n + 1) * width)
  const op = new Uint8Array((n + 1) * width)

  for (let i = 1; i <= n; i++) {
    dp[i * width] = i
    op[i * width] = 2
  }
  for (let j = 1; j <= m; j++) {
    dp[j] = j
    op[j] = 3
  }

  for (let i = 1; i <= n; i++) {
    const rw = ref[i - 1]!
    const row = i * width
    const prev = (i - 1) * width
    for (let j = 1; j <= m; j++) {
      const same = rw === hyp[j - 1]!
      const diag = dp[prev + j - 1]! + (same ? 0 : 1)
      const del = dp[prev + j]! + 1
      const ins = dp[row + j - 1]! + 1
      if (diag <= del && diag <= ins) {
        dp[row + j] = diag
        op[row + j] = same ? 0 : 1
      } else if (del <= ins) {
        dp[row + j] = del
        op[row + j] = 2
      } else {
        dp[row + j] = ins
        op[row + j] = 3
      }
    }
  }

  let i = n
  let j = m
  let substitutions = 0
  let deletions = 0
  let insertions = 0
  while (i > 0 || j > 0) {
    const code = op[i * width + j]!
    if (code === 0) { i--; j-- }
    else if (code === 1) { substitutions++; i--; j-- }
    else if (code === 2) { deletions++; i-- }
    else { insertions++; j-- }
  }

  return {
    substitutions,
    deletions,
    insertions,
    edits: substitutions + deletions + insertions,
  }
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Counts exact, case-sensitive, word-bounded occurrences of a name in text. */
export function countName(text: string, name: string): number {
  if (!name) return 0
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(name)}(?![\\p{L}\\p{N}])`, "gu")
  return text.match(re)?.length ?? 0
}

/** Scores names right out of names spoken (exact spelling and casing). */
export function scoreNames(hypothesis: string, spokenNames: readonly string[]): {
  namesSpoken: number
  namesRight: number
  nameDetails: NameScore[]
} {
  const expectedCounts = new Map<string, number>()
  for (const name of spokenNames) expectedCounts.set(name, (expectedCounts.get(name) ?? 0) + 1)
  const nameDetails: NameScore[] = []
  let namesSpoken = 0
  let namesRight = 0
  for (const [name, spoken] of expectedCounts) {
    const found = Math.min(spoken, countName(hypothesis, name))
    nameDetails.push({ name, spoken, right: found })
    namesSpoken += spoken
    namesRight += found
  }
  return { namesSpoken, namesRight, nameDetails }
}

type FillerCategory = {
  id: string
  match: (token: string) => boolean
}

// Keep Portuguese 'hã' distinct from 'há', and 'éé'/'ee' distinct from real verb 'é'.
// Real Portuguese 'um' is protected because we only count excess occurrences above the reference.
const FILLER_CATEGORIES: readonly FillerCategory[] = [
  { id: "um", match: t => /^u+h*m+$/.test(t) },
  { id: "uh", match: t => /^u+h+$/.test(t) },
  { id: "hã", match: t => /^(h[aãâ]+|[aãâ]+h+|ãh+|ahn+|ãhã)$/.test(t) && t !== "há" && t !== "ha" && t !== "ah" },
  { id: "éé", match: t => /^[eéê]{2,}$/.test(t) },
  { id: "er", match: t => /^(er+|erm+)$/.test(t) },
  { id: "hmm", match: t => /^h+m+$/.test(t) || /^hum+$/.test(t) },
]

function countRepeatedE(tokens: readonly string[]): number {
  let count = 0
  let run = 0
  for (const t of tokens) {
    if (t === "é") {
      run++
    } else {
      if (run >= 2) count++
      run = 0
    }
  }
  if (run >= 2) count++
  return count
}

/**
 * Counts filler occurrences left in `hypothesis` beyond what legitimately appears in `reference`.
 * Preserves real Portuguese words 'um' and 'é' present in `reference`.
 */
export function countFillersLeft(reference: string, hypothesis: string, extraFillers: readonly string[] = []): number {
  const refToks = rawTokens(reference)
  const hypToks = rawTokens(hypothesis)
  const matchedExtra = new Set<string>()
  let left = 0

  for (const cat of FILLER_CATEGORIES) {
    let refCount = 0
    let hypCount = 0
    for (const t of refToks) if (cat.match(t)) refCount++
    for (const t of hypToks) if (cat.match(t)) hypCount++
    if (hypCount > refCount) left += hypCount - refCount
    for (const f of extraFillers) {
      const norm = f.normalize("NFC").toLowerCase().trim()
      if (norm && cat.match(norm)) matchedExtra.add(norm)
    }
  }

  // Catch STT turning spoken "éé" into adjacent "é, é".
  const refDupE = countRepeatedE(refToks)
  const hypDupE = countRepeatedE(hypToks)
  if (hypDupE > refDupE) left += hypDupE - refDupE

  // Handle any caller-specified filler tokens not already covered by built-in categories.
  const custom = new Set<string>()
  for (const f of extraFillers) {
    const norm = f.normalize("NFC").toLowerCase().trim()
    if (norm && !matchedExtra.has(norm)) custom.add(norm)
  }
  for (const token of custom) {
    let refCount = 0
    let hypCount = 0
    for (const t of refToks) if (t === token) refCount++
    for (const t of hypToks) if (t === token) hypCount++
    if (hypCount > refCount) left += hypCount - refCount
  }

  return left
}

export type ScoreOptions = {
  names?: readonly string[]
  fillers?: readonly string[]
  silenceOrNoise?: boolean
}

/** Scores a hypothesis string against a reference string. */
export function scoreText(reference: string, hypothesis: string, opts: ScoreOptions = {}): TextScore {
  const ref = normalizeWords(reference)
  const hyp = normalizeWords(hypothesis)
  const alignment = alignWords(ref, hyp)
  const silenceOrNoise = opts.silenceOrNoise ?? ref.length === 0
  const wer = ref.length > 0 ? alignment.edits / ref.length : (hyp.length === 0 ? 0 : 1)
  const { namesSpoken, namesRight, nameDetails } = scoreNames(hypothesis, opts.names ?? [])
  const fillersSpoken = opts.fillers?.length ?? 0
  const fillersLeft = countFillersLeft(reference, hypothesis, opts.fillers ?? [])
  const madeUpWords = silenceOrNoise ? hyp.length : 0

  return {
    refWords: ref.length,
    hypWords: hyp.length,
    substitutions: alignment.substitutions,
    deletions: alignment.deletions,
    insertions: alignment.insertions,
    edits: alignment.edits,
    wer,
    wordsAdded: alignment.insertions,
    namesSpoken,
    namesRight,
    nameDetails,
    fillersSpoken,
    fillersLeft,
    madeUpWords,
  }
}

/** Scores a recording's output against both its wanted tidied text and its literal spoken words. */
export function scoreRecording(
  rec: Pick<Recording, "wanted" | "literal" | "names" | "fillers" | "silenceOrNoise">,
  output: { wanted: string; literal?: string },
): RecordingScore {
  const literalHyp = output.literal ?? output.wanted
  return {
    wanted: scoreText(rec.wanted, output.wanted, {
      names: rec.names,
      fillers: rec.fillers,
      silenceOrNoise: rec.silenceOrNoise,
    }),
    literal: scoreText(rec.literal, literalHyp, {
      names: rec.names,
      fillers: [],
      silenceOrNoise: rec.silenceOrNoise,
    }),
  }
}

/** Aggregates TextScore rows into corpus-level micro- and macro-averaged totals. */
export function aggregateScores(scores: readonly TextScore[]): AggregateScore {
  let speechRecordings = 0
  let silenceOrNoiseRecordings = 0
  let refWords = 0
  let hypWords = 0
  let edits = 0
  let sumSpeechWer = 0
  let namesSpoken = 0
  let namesRight = 0
  let fillersSpoken = 0
  let fillersLeft = 0
  let wordsAdded = 0
  let madeUpWords = 0

  for (const s of scores) {
    if (s.refWords > 0) {
      speechRecordings++
      refWords += s.refWords
      hypWords += s.hypWords
      edits += s.edits
      sumSpeechWer += s.wer
    } else {
      silenceOrNoiseRecordings++
      madeUpWords += s.madeUpWords
    }
    namesSpoken += s.namesSpoken
    namesRight += s.namesRight
    fillersSpoken += s.fillersSpoken
    fillersLeft += s.fillersLeft
    wordsAdded += s.wordsAdded
  }

  return {
    recordings: scores.length,
    speechRecordings,
    silenceOrNoiseRecordings,
    refWords,
    hypWords,
    edits,
    wer: refWords > 0 ? edits / refWords : 0,
    meanWer: speechRecordings > 0 ? sumSpeechWer / speechRecordings : 0,
    namesSpoken,
    namesRight,
    nameRate: namesSpoken > 0 ? namesRight / namesSpoken : 1,
    fillersSpoken,
    fillersLeft,
    wordsAdded,
    madeUpWords,
  }
}
