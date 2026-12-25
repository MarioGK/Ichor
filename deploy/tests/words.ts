/**
 * Checks for src/words.ts:
 * - pure module (no imports except src/secret.ts)
 * - right(): heard-as replacement (whole words, case/accent-insensitive, split & joined, possessive),
 *   careful near-match only for distinctive >=6-letter names and never common EN/PT words,
 *   fillers removed, Portuguese "um" & "é" traps preserved, mixed-language parts,
 *   "no, I mean ..." left for the model, spaces/punctuation/capitals tidied, idempotent
 * - offer(): 1..3 word phonetic/spelling corrections, skips known, rewrites, common-word typos,
 *   numbers, and secrets
 */
import { readFileSync } from "node:fs"
import { offer, right, type Part, type Word } from "../../src/words.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// 1. Purity check: src/words.ts imports nothing except ./secret.ts
const src = readFileSync(new URL("../../src/words.ts", import.meta.url), "utf8")
const imports = [...src.matchAll(/^\s*import\s+.+?\s+from\s+["']([^"']+)["']/gm)].map(m => m[1]!)
need(imports.length === 1 && imports[0] === "./secret.ts", `src/words.ts must only import ./secret.ts, found: ${JSON.stringify(imports)}`)

const vocab: Word[] = [
  { word: "Ichor", heard: ["itcher", "ichter", "icker", "ikor", "icor", "itchor"] },
  { word: "TerraScale", heard: ["terascale", "terra scale", "tera scale"] },
  { word: "OpenTofu", heard: [] },
  { word: "Cloudflare", heard: [] },
  { word: "Kubernetes", heard: [] },
  { word: "Karakter", heard: [] },
  { word: "Mercato", heard: [] },
  { word: "Walter", heard: [] },
  { word: "ScaleX", heard: [] },
  { word: "iPhone", heard: [] },
  { word: "Marcus", heard: ["marcos"] },
]

// 2. right(): heard-as, accents, case, split/joined, boundaries, possessive
const cases: [string, Part[], string][] = [
  [
    "English filler + heard-as",
    [{ text: "um so itcher and terascale", lang: "en" }],
    "So Ichor and TerraScale",
  ],
  [
    "English filler + heard-as without explicit lang",
    [{ text: "um so itcher and terascale" }],
    "So Ichor and TerraScale",
  ],
  [
    "Whole words only (pitcher/witcher untouched, possessive handled)",
    [{ text: "the pitcher and witcher used itcher's API and terascale's cache.", lang: "en" }],
    "The pitcher and witcher used Ichor's API and TerraScale's cache.",
  ],
  [
    "Case & accents ignored on heard-as and split/joined names",
    [{ text: "deploy ÍTCHER on TERA SCALE and open tofu or opentofu.", lang: "en" }],
    "Deploy Ichor on TerraScale and OpenTofu or OpenTofu.",
  ],
  [
    "Split name across two consecutive parts",
    [{ text: "check terra", lang: "en" }, { text: "scale now", lang: "en" }],
    "Check TerraScale now",
  ],
  [
    "Careful near-match on distinctive >= 6 letter names",
    [{ text: "check cloudfare and kubernetis and terrascal", lang: "en" }],
    "Check Cloudflare and Kubernetes and TerraScale",
  ],
  [
    "Never near-match ordinary English or Portuguese words, nor < 6 letter names",
    [{ text: "the character drank water at the mercado on a big scale with an echo", lang: "en" }],
    "The character drank water at the mercado on a big scale with an echo",
  ],
  [
    "All listed fillers removed with clean punctuation",
    [{ text: "Uh, well, uhm, er, hmm, hã, ãh, ahn, éé, ééé, we deploy it, uh.", lang: "en" }],
    "Well, we deploy it.",
  ],
  [
    "Portuguese 'hum' filler removed while English 'hum a song' stays intact",
    [
      { text: "Hum, precisa rodar os testes no itcher.", lang: "pt" },
      { text: "Do not hum a song on the call.", lang: "en" },
    ],
    "Precisa rodar os testes no Ichor. Do not hum a song on the call.",
  ],
  [
    "Portuguese trap: keep 'um' (article), single 'é' (is), and 'há' (there is); remove 'éé' and 'hã'",
    [{ text: "éé, há um problema, hã, e é um bug no itcher e no terra scale", lang: "pt" }],
    "Há um problema, e é um bug no Ichor e no TerraScale",
  ],
  [
    "Portuguese trap without explicit lang: keep 'um'",
    [{ text: "preciso de um teste no itcher" }],
    "Preciso de um teste no Ichor",
  ],
  [
    "Portuguese counting 'um, dois, três' kept",
    [{ text: "quero um, dois, três servidores no itcher", lang: "pt" }],
    "Quero um, dois, três servidores no Ichor",
  ],
  [
    "Standalone 'um' between commas surrounded by English words is removed even in pt part",
    [{ text: "I think, um, we should fix itcher", lang: "pt" }],
    "I think, we should fix Ichor",
  ],
  [
    "Mixed English + Portuguese parts: strip EN 'um', keep PT 'um'",
    [
      { text: "um so deploy itcher", lang: "en" },
      { text: "com um teste novo no terascale", lang: "pt" },
    ],
    "So deploy Ichor com um teste novo no TerraScale",
  ],
  [
    "Do NOT resolve spoken self-correction ('no, I mean ...') by fixed rules",
    [{ text: "deploy at 3pm, no, I mean 4pm on itcher.", lang: "en" }],
    "Deploy at 3pm, no, I mean 4pm on Ichor.",
  ],
  [
    "Tidy spaces, double punctuation, capitals, preserve ellipsis, decimals, filenames and iPhone",
    [{ text: "  check   src/main.ts ,,  version 3.14 ..  and iPhone ...  is it ready ??  yes , it is !! ", lang: "en" }],
    "Check src/main.ts, version 3.14. And iPhone... Is it ready? Yes, it is!",
  ],
  [
    "Capitalize after sentence boundary but keep lowercase-initial camelCase brand",
    [{ text: "iPhone works great. itcher works too!", lang: "en" }],
    "iPhone works great. Ichor works too!",
  ],
  [
    "Empty and filler-only parts return empty string",
    [{ text: "uh, hmm", lang: "en" }, { text: "  ", lang: "pt" }],
    "",
  ],
  [
    "Never change or split file names, links, paths, and code even when a heard-as word is inside them",
    [{ text: "Change favicon.ico, main.ts, src/web/app.tsx, https://itcher.example/favicon.ico?v=2&lang=en, git@github.com:MarioGK/ichor.git, `itcher`, and checkTakeLimit() on itcher.", lang: "en" }],
    "Change favicon.ico, main.ts, src/web/app.tsx, https://itcher.example/favicon.ico?v=2&lang=en, git@github.com:MarioGK/ichor.git, `itcher`, and checkTakeLimit() on Ichor.",
  ],
  [
    "File name at start of sentence stays lowercase",
    [{ text: "main.ts and src/web/app.tsx work with itcher.", lang: "en" }],
    "main.ts and src/web/app.tsx work with Ichor.",
  ],
  [
    "Ordinary English and Portuguese sentences with core, icon, eco, eye, ico, i-core stay intact",
    [
      { text: "The core icon has an eco mode, catches the eye, uses an ico file, and runs on Intel i-core.", lang: "en" },
      { text: "O core do sistema tem um ícone novo, modo eco e arquivo favicon.ico.", lang: "pt" },
    ],
    "The core icon has an eco mode, catches the eye, uses an ico file, and runs on Intel i-core. O core do sistema tem um ícone novo, modo eco e arquivo favicon.ico.",
  ],
]

for (const [label, parts, want] of cases) {
  const got = right(parts, vocab)
  need(got === want, `[${label}]\n  got:  ${JSON.stringify(got)}\n  want: ${JSON.stringify(want)}`)
  // Idempotence: running right() a second time on its own output must produce the exact same string.
  const twice = right([{ text: got }], vocab)
  need(twice === got, `[${label}] not idempotent:\n  once:  ${JSON.stringify(got)}\n  twice: ${JSON.stringify(twice)}`)
}

// Even if an owner custom word explicitly lists "ico" or "ts", filenames/paths/links/code stay protected!
const riskyVocab: Word[] = [
  { word: "Ichor", heard: ["ico", "itcher"] },
  { word: "TypeScript", heard: ["ts"] },
  { word: "WebApp", heard: ["web", "app"] },
]
need(
  right([{ text: "Change favicon.ico, main.ts, and src/web/app.tsx for itcher.", lang: "en" }], riskyVocab)
    === "Change favicon.ico, main.ts, and src/web/app.tsx for Ichor.",
  "Protected filenames/paths were altered by risky vocabulary entries.",
)

// Ambiguous near-match must not guess when two targets are equally close
const ambigVocab: Word[] = [
  { word: "Vortexia", heard: [] },
  { word: "Vortexio", heard: [] },
]
need(right([{ text: "check vortexiu now", lang: "en" }], ambigVocab) === "Check vortexiu now", "Ambiguous near-match must not guess.")

// 3. offer() checks
const knownWords: Word[] = [
  { word: "Ichor", heard: ["itcher", "ichter"] },
  { word: "TerraScale", heard: ["terascale", "terra scale"] },
]

// Should offer:
const o1 = offer("Open itcher please", "Open Ichor please", [])
need(o1?.heard === "itcher" && o1?.word === "Ichor", `Expected itcher->Ichor offer, got ${JSON.stringify(o1)}`)

const o2 = offer("Deploy with open tofu today", "Deploy with OpenTofu today", knownWords)
need(o2?.heard === "open tofu" && o2?.word === "OpenTofu", `Expected open tofu->OpenTofu offer, got ${JSON.stringify(o2)}`)

const o3 = offer("Use super base for storage.", "Use Supabase for storage.", knownWords)
need(o3?.heard === "super base" && o3?.word === "Supabase", `Expected super base->Supabase offer, got ${JSON.stringify(o3)}`)

const o4 = offer("Talk to marcos later", "Talk to Marcus later", knownWords)
need(o4?.heard === "marcos" && o4?.word === "Marcus", `Expected marcos->Marcus offer, got ${JSON.stringify(o4)}`)

const o5 = offer("Check clod flare routing", "Check Cloudflare routing", knownWords)
need(o5?.heard === "clod flare" && o5?.word === "Cloudflare", `Expected clod flare->Cloudflare offer, got ${JSON.stringify(o5)}`)

// Should NOT offer:
const noOffers: [string, string, string][] = [
  ["already known", "Open itcher please", "Open Ichor please"],
  ["already known split", "Deploy on terra scale", "Deploy on TerraScale"],
  ["common word typo (teh -> the)", "Fix teh bug", "Fix the bug"],
  ["common word typo (form -> from)", "Read form disk", "Read from disk"],
  ["common PT word change", "Abrir a casa", "Abrir o caso"],
  ["rewrite (unrelated words)", "Check the server now", "Check the database now"],
  ["rewrite (>3 words)", "Fix the old login page", "Rebuild the whole billing screen"],
  ["numbers", "Use port 3000 please", "Use port 4000 please"],
  ["secret in dictated", `Use ${["sk", "live", "1234567890abcdef"].join("_")}`, `Use ${["sk", "live", "1234567890abcdeg"].join("_")}`],
  ["secret in edited", "Use password is hunter2!", "Use password is hunter3!"],
  ["punctuation only", "Fix Ichor", "Fix Ichor."],
  ["pure insertion", "Fix the bug", "Fix the urgent bug"],
  ["pure deletion", "Fix the urgent bug", "Fix the bug"],
  ["two separate edits", "Fix itcher and terascale", "Fix Ichor and OpenTofu"],
]
for (const [label, d, e] of noOffers) {
  const got = offer(d, e, knownWords)
  need(got === undefined, `[${label}] expected undefined offer, got ${JSON.stringify(got)}`)
}

console.log("Word rules and offer checks passed.")
