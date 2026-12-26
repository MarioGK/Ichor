/** Unit tests for the pure voice-to-text scoring module in deploy/voice/score.ts. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import {
  aggregateScores,
  alignWords,
  countFillersLeft,
  normalizeWords,
  scoreNames,
  scoreRecording,
  scoreText,
  type VoiceSet,
} from "../voice/score.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

function near(actual: number, expected: number, what: string, eps = 1e-6) {
  if (Math.abs(actual - expected) > eps) throw new Error(`${what}: expected ~${expected}, got ${actual}`)
}

// 1. Normalization folds case, punctuation and accents alike.
eq(
  normalizeWords("Não, É possível! Ask Vesper's Ichor — TerraScale?").join(" "),
  "nao e possivel ask vespers ichor terrascale",
  "normalizeWords folds accents, case and punctuation",
)
eq(normalizeWords("   ... — ?! ").length, 0, "punctuation-only normalizes to empty")

// 2. Exact WER and edit breakdown.
{
  const s = scoreText("Ask Vesper to check Ichor on gamma.", "ask vesper to check ichor on gamma", {
    names: ["Vesper", "Ichor", "gamma"],
  })
  eq(s.wer, 0, "case/punctuation differences give 0 WER")
  eq(s.edits, 0, "0 edits on folded match")
  eq(s.wordsAdded, 0, "0 words added")
  // Names check is exact-casing, so lowercase 'vesper' and 'ichor' fail while 'gamma' passes.
  eq(s.namesSpoken, 3, "3 names spoken")
  eq(s.namesRight, 1, "only exact-cased 'gamma' counts as right")
}

{
  // Substitutions, deletions, insertions.
  const a = alignWords(["one", "two", "three", "four"], ["one", "too", "three", "four", "extra", "words"])
  eq(a.substitutions, 1, "1 substitution")
  eq(a.deletions, 0, "0 deletions")
  eq(a.insertions, 2, "2 insertions")
  eq(a.edits, 3, "3 total edits")

  const s = scoreText("Deploy Ichor to TerraScale", "Deploy itcher to terascale right now please", {
    names: ["Ichor", "TerraScale"],
  })
  eq(s.substitutions, 2, "itcher and terascale are substitutions (terascale matches folded)")
  // Wait: folded 'terascale' == 'terrascale' -> 1 sub ('itcher'), 'terascale' != 'terrascale' (missing r) -> 2 subs!
  eq(s.wordsAdded, 3, "3 added words")
  near(s.wer, 5 / 4, "WER = 5/4")
  eq(s.namesRight, 0, "neither itcher nor terascale is right")
}

// 3. Name scoring handles repeated names and rejects partial/wrong-case matches.
{
  const n = scoreNames("Ichor talks to TerraScale. Ichor is on gamma, not Terrascale or ichor.", [
    "Ichor",
    "Ichor",
    "Ichor",
    "TerraScale",
    "TerraScale",
    "gamma",
    "Sable",
  ])
  eq(n.namesSpoken, 7, "7 name occurrences spoken")
  eq(n.namesRight, 4, "2 Ichor + 1 TerraScale + 1 gamma = 4 right")
  const ichor = n.nameDetails.find(d => d.name === "Ichor")
  eq(ichor?.spoken, 3, "Ichor spoken 3")
  eq(ichor?.right, 2, "Ichor right 2 (lowercase 'ichor' excluded)")
}

// 4. Fillers left: keeps real Portuguese 'um', 'é', and 'há' while catching 'um', 'uh', 'hã', 'éé', 'é, é'.
{
  const ptReal = "O Ichor precisa de um botão que é rápido e há um log no gamma."
  eq(countFillersLeft(ptReal, ptReal), 0, "real PT 'um', 'é' and 'há' are never counted as fillers")

  const ptWithFillers = "Hã, o Ichor precisa de um botão que éé, é rápido e há um log no gamma."
  eq(countFillersLeft(ptReal, ptWithFillers, ["hã", "éé"]), 2, "catches 'hã' and 'éé' while keeping real 'um' and 'é'")

  const ptWithRepeatedE = "O Ichor precisa de um botão que é, é rápido e há um log no gamma."
  eq(countFillersLeft(ptReal, ptWithRepeatedE, ["éé"]), 1, "catches 'é, é' as leftover filler")

  const enRef = "Tell Sable to restart gamma."
  const enHyp = "Um, uh, tell Sable to, um, restart gamma."
  eq(countFillersLeft(enRef, enHyp, ["um", "uh"]), 3, "counts every English um/uh filler")

  const mixedRef = "Um servidor é bom. Check gamma."
  const mixedHyp = "Um, um servidor é bom. Uh, check gamma."
  eq(countFillersLeft(mixedRef, mixedHyp, ["um", "uh"]), 2, "excess 'um' above 1 real PT 'um' + 'uh' = 2")
}

// 5. Silence and noise recordings count made-up words accurately.
{
  const silentOk = scoreText("", "   ", { silenceOrNoise: true })
  eq(silentOk.madeUpWords, 0, "empty output on silence = 0 made-up words")
  eq(silentOk.wer, 0, "empty output on silence = 0 WER")

  const hallucinated = scoreText("", "Thank you. Legendas pela comunidade.", { silenceOrNoise: true })
  eq(hallucinated.madeUpWords, 5, "5 made-up words on silence")
  eq(hallucinated.wordsAdded, 5, "5 words added on silence")
  eq(hallucinated.wer, 1, "non-empty output on silence gives WER 1")
}

// 6. scoreRecording scores wanted and literal separately; aggregateScores totals cleanly.
{
  const rec = {
    literal: "Um, set retries to three, no, I mean five on gamma.",
    wanted: "Set retries to five on gamma.",
    names: ["gamma"],
    fillers: ["um"],
  }
  const rawOnly = scoreRecording(rec, {
    wanted: "Um, set retries to three, no, I mean five on gamma.",
  })
  eq(rawOnly.literal.wer, 0, "raw output matches literal perfectly")
  need(rawOnly.wanted.wer > 0, "raw output has non-zero WER against wanted tidied text")
  eq(rawOnly.wanted.fillersLeft, 1, "raw output leaves 1 filler against wanted")
  eq(rawOnly.wanted.wordsAdded, 5, "raw output has 5 added words against wanted")

  const agg = aggregateScores([
    rawOnly.wanted,
    scoreText("", "Thank you.", { silenceOrNoise: true }),
  ])
  eq(agg.recordings, 2, "2 total recordings")
  eq(agg.speechRecordings, 1, "1 speech recording")
  eq(agg.silenceOrNoiseRecordings, 1, "1 silence/noise recording")
  eq(agg.madeUpWords, 2, "2 made-up words total")
  eq(agg.namesRight, 1, "1 name right")
  eq(agg.namesSpoken, 1, "1 name spoken")
}

// 7. Validate deploy/voice/set.json schema and coverage requirements.
{
  const setPath = join(import.meta.dir, "..", "voice", "set.json")
  const set = JSON.parse(readFileSync(setPath, "utf8")) as VoiceSet
  need(Array.isArray(set.recordings) && set.recordings.length >= 12, "set.json has recordings")
  const ids = new Set<string>()
  for (const r of set.recordings) {
    need(!ids.has(r.id), `duplicate recording id: ${r.id}`)
    ids.add(r.id)
    need(["en", "pt", "mixed"].includes(r.language), `bad language on ${r.id}`)
    need(r.segments.length > 0, `no segments on ${r.id}`)
    if (r.silenceOrNoise) {
      eq(r.wanted, "", `${r.id} wanted must be empty`)
      eq(r.literal, "", `${r.id} literal must be empty`)
    } else {
      need(r.wanted.length > 0 && r.literal.length > 0, `${r.id} must have literal and wanted`)
      // Check every tracked name in r.names actually appears in r.wanted.
      const ns = scoreNames(r.wanted, r.names)
      eq(ns.namesRight, ns.namesSpoken, `${r.id} wanted text must contain all declared names verbatim`)
    }
  }
  need(set.recordings.some(r => r.silenceOrNoise && r.noise?.kind === "none"), "has silence-only recording")
  need(set.recordings.some(r => r.silenceOrNoise && r.noise?.kind !== "none"), "has noise-only recording")
  need(set.recordings.some(r => r.noise?.kind === "steady"), "has steady noise recording")
  need(set.recordings.some(r => r.noise?.kind === "babble"), "has babble noise recording")
  need(set.recordings.some(r => r.id.includes("3min") && r.language === "en"), "has 3-minute English recording")
  need(set.recordings.some(r => r.id.includes("3min") && r.language === "mixed"), "has 3-minute mixed recording")
  need(set.recordings.some(r => r.keepWords?.includes("um") && r.keepWords?.includes("é")), "has PT real um and é recording")
}

console.log("voice-score tests passed")
