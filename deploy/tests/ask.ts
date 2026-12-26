/**
 * Unit checks for agent questions: parsing, credential detection, prompts,
 * status/waitsForOwner/needsYou, history owner-time accounting, and server/elastic rules.
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Bun.spawn without `env` in src/servers.ts inherits startup OS environ, so re-exec once in a clean isolated HOME/T3CODE_HOME.
if (!process.env.ICHOR_ASK_CHILD) {
  const home = mkdtempSync(join(tmpdir(), "ichor-ask-test-"))
  try {
    const res = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        ICHOR_HOME: home,
        T3CODE_HOME: join(home, "t3"),
        ICHOR_TEST: "1",
        ICHOR_ASK_CHILD: "1",
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    process.exit(res.exitCode || 0)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const home = process.env.ICHOR_HOME!

const { past, PARTS } = await import("../../src/history.ts")
const { reallyWorking } = await import("../../src/line.ts")
const { openNeeds } = await import("../../src/needs.ts")
const prompts = await import("../../src/prompts.ts")
const memberMod = await import("../../src/member.ts")
const { room, running } = await import("../../src/servers.ts")
const { badge, line, needsYou, say, taskSay, whoLabel: statusWhoLabel } = await import("../../src/status.ts")
const store = await import("../../src/store.ts")
const t3 = await import("../../src/t3.ts")
import type { Project, Quest, Question, Run, Task, User } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}
function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const FORBIDDEN = /\b(branch|branches|commit|commits|committed|merge|merges|merged|merging|push|pushes|pushed|pushing|main|origin|conflict|conflicts|worktree|worktrees|thread|threads|rebase|rebased|rebasing|undefined|nan|t3 code)\b/i

try {
  // Run behavioral checks against pre-existing modules before importing new src/ask.ts so a `before` run on main fails on missing behavior rather than a startup module error.
  const proj: Project = store.save("project", {
    id: "p-ask", name: "AskProj", url: "https://example.invalid/ask.git", branch: "main",
    rule: "any", servers: [], push: "ask",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
  })

  // 0a. openNeeds gives each open agent question its own stable identity and body text.
  {
    const qA: Question = {
      id: "a", n: 1, who: "task", task: 1, thread: "thr-na", server: "alpha", at: 1_000,
      parts: [{ text: "Which format?", choices: ["JSON", "YAML"] }],
      about: "other", kind: "asked", state: "open",
    }
    const qB: Question = {
      id: "b", n: 2, who: "task", task: 2, thread: "thr-nb", server: "alpha", at: 2_000,
      parts: [{ text: "Which language?", choices: ["English", "Spanish"] }],
      about: "other", kind: "asked", state: "open",
    }
    const baseNeedQuest: Quest = {
      id: "q-multi-need", n: 80, project: proj.id, title: "Multi question notifications", goal: "Notify once per question",
      state: "working", round: 1, at: 1, events: [{ at: 1, what: "posted" }],
    }
    const ownerU: User = { id: "u-need-owner", name: "Owner", email: "o@example.test", role: "owner", at: 1 }

    const onlyA = openNeeds({
      quests: [{ ...baseNeedQuest, questions: [qA] }],
      messages: [], projects: [proj], users: [ownerU],
    })
    eq(onlyA.length, 1, "one open question produces one need")
    const keyA = onlyA[0]!.key
    eq(onlyA[0]!.body, "Which format?", "single open question uses its own text")
    eq(onlyA[0]!.at, 1_000, "single open question uses its own timestamp")

    const bothAB = openNeeds({
      quests: [{ ...baseNeedQuest, questions: [qA, qB] }],
      messages: [], projects: [proj], users: [ownerU],
    })
    eq(bothAB.length, 2, "two open questions produce two distinct needs")
    eq(bothAB[0]!.key, keyA, "opening second question must not change first question's key")
    eq(bothAB[0]!.body, "Which format?", "first question keeps its own text")
    const keyB = bothAB[1]!.key
    need(keyB !== keyA, `second question must have a distinct key from first: ${keyA} vs ${keyB}`)
    eq(bothAB[1]!.body, "Which language?", "second question uses its own text")
    eq(bothAB[1]!.at, 2_000, "second question uses its own timestamp")

    const onlyB = openNeeds({
      quests: [{ ...baseNeedQuest, questions: [{ ...qA, state: "answered", answer: "JSON", by: "owner", ended: 2_500 }, qB] }],
      messages: [], projects: [proj], users: [ownerU],
    })
    eq(onlyB.length, 1, "answering a leaves only b open")
    eq(onlyB[0]!.key, keyB, "answering first question must not change second question's key")
    eq(onlyB[0]!.body, "Which language?", "remaining question keeps its own text")

    const onlyBAfterAdd = openNeeds({
      quests: [{
        ...baseNeedQuest,
        events: [{ at: 1, what: "posted" }, { at: 3_000, what: "added" }],
        questions: [{ ...qA, state: "answered", answer: "JSON", by: "owner", ended: 2_500 }, qB],
      }],
      messages: [], projects: [proj], users: [ownerU],
    })
    eq(onlyBAfterAdd.length, 1, "b still open after added words")
    eq(onlyBAfterAdd[0]!.key, keyB, "adding quest words must not change an open question's notification key")
  }

  // 0b. line.ts: a quest with onlyQuestions=true does not hold back overlapping quests.
  eq(reallyWorking({ state: "working", begun: true, onlyQuestions: true }), false, "onlyQuestions quest is not reallyWorking")
  eq(reallyWorking({ state: "working", begun: true, onlyQuestions: false }), true, "active quest without onlyQuestions is reallyWorking")

  const {
    SECRET_CHOICES,
    SECRET_NOTICE,
    TRY_AGAIN,
    answerQuestion,
    approvalParts,
    asksForSecret,
    closeQuestions,
    ensureQuestionMessage,
    formatAnswerForAgent,
    hasUnreadAsk,
    hear,
    onlyQuestions,
    openQuestions,
    parseAsk,
    parsePendingRequests,
    questionMessageText,
    recordQuestion,
    setAnswerHandler,
    unheard,
    unreadParts,
    waitsForOwner,
    whoLabel,
    wordsTotal,
  } = await import("../../src/ask.ts")
  // 1. parseAsk: boolean ask ignored, array ask parsed without truncating parts or choices, clean() hides keys, unknown/missing about is preserved.
  eq(parseAsk({ ask: true, tasks: [] }), undefined, "boolean ask=true is not an agent question")
  eq(parseAsk({ ask: false, tasks: [] }), undefined, "boolean ask=false is not an agent question")
  eq(parseAsk({ ask: [] }), undefined, "empty ask array is ignored")

  const parsed = parseAsk({
    ask: [
      { question: "Pick one?", choices: ["A", "B", "b", "B", "README", "readme", "C", "D", "E", "F", "G"] },
      { question: "Second with sk_live_1234567890abcdef123456?", choices: ["ok"], multi: true },
      { question: "Third?", choices: ["X", "Y"], multiSelect: true },
      { question: "Fourth?", multi: true },
      { question: "Fifth (must be kept)?" },
    ],
    about: "other",
  })
  need(parsed, "valid ask array should parse")
  eq(parsed.parts.length, 5, "all 5 parts preserved without truncation")
  eq(parsed.parts[0]!.choices.length, 10, "only exact duplicates are removed while case-distinct choices are preserved")
  eq(
    JSON.stringify(parsed.parts[0]!.choices),
    JSON.stringify(["A", "B", "b", "README", "readme", "C", "D", "E", "F", "G"]),
    "choice order and case-distinct labels preserved",
  )
  eq(parsed.parts[0]!.multi, undefined, "single-select part leaves multi unset")
  eq(parsed.parts[1]!.multi, true, "multi:true preserved when choices exist")
  eq(parsed.parts[2]!.multi, true, "multiSelect:true normalized to multi:true")
  eq(parsed.parts[3]!.multi, undefined, "multi without choices stays unset")
  eq(parsed.parts[4]!.text, "Fifth (must be kept)?", "fifth part preserved")
  need(!parsed.parts[1]!.text.includes("sk_live_"), "clean() must hide secrets in question text")
  eq(parsed.about, "other", "known about preserved")

  // Template [""] in JSON ask yields free-text; incomplete parts or choices return undefined instead of silently dropping.
  const freeFromTemplate = parseAsk({ ask: [{ question: "Which port?", choices: [""] }], about: "other" })
  need(freeFromTemplate && freeFromTemplate.parts.length === 1 && freeFromTemplate.parts[0]!.choices.length === 0,
    "single empty string choice in JSON ask template parses as free-text")
  eq(parseAsk({ ask: [{ question: "Q1?" }, { question: "" }], about: "other" }), undefined,
    "incomplete ask part returns undefined instead of silently dropping")
  eq(parseAsk({ ask: [{ question: "Q1?", choices: ["ok", ""] }], about: "other" }), undefined,
    "unreadable empty choice among real choices returns undefined")

  // 1b. parsePendingRequests: complete recovery preserves all parts, case-distinct choices & long text; incomplete/over-cap returns undefined.
  const longChoice = `Keep ${"detailed-option-".repeat(16)}end`
  const longQuestion = `Explain: ${"context words ".repeat(160)}?`
  const recovered = parsePendingRequests([{
    requestId: "req-1",
    questions: [
      {
        question: longQuestion,
        options: [
          { label: "README" },
          { label: "readme" },
          { label: "C3" },
          { label: "C4" },
          { label: "C5" },
          { label: "C6" },
          { label: longChoice },
        ],
      },
      { question: "Animals?", options: ["Otter", "otter", "Fox", "Otter"], multiSelect: true },
      { question: "Port?" },
      { question: "Region?" },
      { question: "Notes?" },
    ],
  }], 1)
  need(recovered, "complete multi-question pendingRequests should recover")
  eq(recovered.parts.length, 5, "parsePendingRequests preserves all 5 parts")
  eq(recovered.parts[0]!.text, longQuestion, "question text > 2,000 chars preserved without silent clipping")
  eq(recovered.parts[0]!.choices.length, 7, "parsePendingRequests preserves all 7 distinct choices including README and readme")
  eq(recovered.parts[0]!.choices[0], "README", "README preserved")
  eq(recovered.parts[0]!.choices[1], "readme", "readme preserved beside README")
  eq(recovered.parts[0]!.choices[6], longChoice, "choice label > 200 chars preserved without silent clipping")
  eq(recovered.parts[1]!.multi, true, "parsePendingRequests preserves multiSelect")
  eq(JSON.stringify(recovered.parts[1]!.choices), JSON.stringify(["Otter", "otter", "Fox"]), "case-distinct provider choices survive")
  eq(recovered.about, "unknown", "tool requests default to unknown")

  const recoveredMultiEntries = parsePendingRequests([
    { question: "First?", choices: ["Yes", "No"] },
    { prompt: "Second?", options: [{ label: "Alpha" }, { label: "Beta" }] },
  ], 2)
  need(recoveredMultiEntries && recoveredMultiEntries.parts.length === 2, "two pendingRequests entries recover when complete")

  eq(parsePendingRequests(undefined, 1), undefined, "missing pendingRequests returns undefined")
  eq(parsePendingRequests([], 1), undefined, "empty pendingRequests returns undefined")
  eq(parsePendingRequests([{ question: "Only one?" }], 2), undefined, "fewer parts than expectedMinParts returns undefined")
  eq(parsePendingRequests([{ questions: [{ question: "Q1?" }, { question: "" }] }], 1), undefined, "missing sub-question text returns undefined")
  eq(parsePendingRequests([{ questions: [{ question: "Q1?", options: ["ok", {}] }] }], 1), undefined, "unreadable choice entry returns undefined")
  eq(parsePendingRequests([{ questions: [{ question: "Q1?", options: ["ok", "x".repeat(2_001)] }] }], 1), undefined, "over-cap choice label returns undefined instead of silently clipping")
  eq(parsePendingRequests([{ questions: [{ question: "q".repeat(20_001) }] }], 1), undefined, "over-cap question text returns undefined instead of silently clipping")
  eq(parsePendingRequests([{ questionCount: 2, questions: [{ question: "Q1?" }] }], 1), undefined, "declared questionCount > extracted returns undefined")
  eq(parsePendingRequests([{ kind: "approval", message: "Run bash?" }], 1), undefined, "approval pendingRequest returns undefined")

  const secRecovered = parsePendingRequests([{ questions: [{ question: "What is the API key?", options: ["a", "b"] }] }], 1)
  need(secRecovered && secRecovered.secret === true, "parsePendingRequests flags secret questions")
  eq(JSON.stringify(secRecovered.parts[0]!.choices), JSON.stringify([...SECRET_CHOICES]), "secret pendingRequest gets fixed secret choices")

  const unknownAbout = parseAsk({ ask: [{ question: "Do thing?" }], about: "mystery" })
  need(unknownAbout, "unknown about still parses")
  eq(unknownAbout.about, "unknown", "unknown about stored as unknown")

  const missingAbout = parseAsk({ ask: [{ question: "Do thing?" }] })
  need(missingAbout?.about === "unknown", "missing about stays unknown")

  const ordinaryCredentials = [
    "Please type your Stripe key here",
    "Please supply your Stripe key",
    "Your Stripe key?",
    "Please paste your GitHub PAT",
    "What is your account passcode?",
    "Please enter your banking PIN",
    "What is your PIN?",
    "Your PIN?",
    "Please enter your wallet seed phrase",
    "What is your 12-word recovery phrase?",
    "Please enter the code from an authenticator app",
    "What is the code from your authenticator app?",
    "What code does your authenticator app show?",
    "Your authenticator app code?",
    "Share your 24-word seed phrase",
    "Enter the 6-digit code from your 2FA app",
  ]
  for (const question of ordinaryCredentials) {
    for (const part of [{ question }, { question: "Choose", choices: [question] }]) {
      const a = parseAsk({ ask: [part], about: "other" })
      need(a?.secret && a.about === "keys", `parseAsk must classify "${question}" as secret/keys`)
      need(parsePendingRequests([{ input: { questions: [part] } }])?.secret, question)
    }
  }
  for (const flag of [{ secret: true }, { about: "keys" }]) {
    const part = { question: "Continue?", choices: ["Unsafe"] }
    need(parseAsk({ ask: [part], ...flag })?.secret, "outer flag")
    need(parseAsk({ ask: [{ ...part, ...flag }] })?.secret, "part flag")
    const parsed = parsePendingRequests([{ ...part, about: "other" }, { input: { questions: [part], ...flag } }])
    need(parsed?.secret && parsed.parts[0]!.choices.length === 0, "later nested flag protects all parts")
    eq(JSON.stringify(parsed.parts[1]!.choices), JSON.stringify(SECRET_CHOICES), "fixed choices only")
  }

  // 2. Secret detection: positive and negative cases across supported languages, fixed choices.
  for (const text of ordinaryCredentials) {
    need(asksForSecret(text), `credential request must use settings: ${text}`)
    need(parseAsk({ ask: [{ question: text }], about: "other" })?.secret, `credential question must not render free text: ${text}`)
  }
  for (const harmlessPin of [
    "Should I pin the sidebar?",
    "Pin this tab to the left?",
    "Do we need to pin the dependency version?",
    "Should I pin your favorite Gods at the top?",
    "What is the map pin color?",
    "Should we write a key-value store?",
  ]) {
    need(!asksForSecret(harmlessPin), `non-credential wording must not trigger secret: ${harmlessPin}`)
    const okPin = parseAsk({ ask: [{ question: harmlessPin, choices: ["Yes", "No"] }], about: "other" })
    need(okPin && !okPin.secret && okPin.about === "other", `non-credential parseAsk must stay about:other without secret: ${harmlessPin}`)
    eq(JSON.stringify(okPin.parts[0]!.choices), JSON.stringify(["Yes", "No"]), `non-credential choices must be preserved: ${harmlessPin}`)
  }
  for (const text of ["Tell me the Stripe key", "Copy your Stripe key into this chat", "What do you log in with?", "Send me the verification code from your phone", "What are your login details?"]) {
    need(parseAsk({ ask: [{ question: text }], about: "other" })?.secret, `everyday credential wording: ${text}`)
  }
  for (const text of [
    "Should I write the token to a cookie?",
    "Should I send the token in a header?",
    "Should the login page use a dark theme?",
    "Should I refactor the login code?",
    "Are these your key points?",
    "What are your key features?",
    "Should I seed the database with sample rows?",
    "Which random seed should the test use?",
    "What should the recovery screen say?",
    "Should we support an authenticator app?",
    "Should I write code for an authenticator app?",
    "Which 6-digit hex code should we use?",
    "Should the password reset link expire after 15 minutes or one hour?",
    "Should we require an API key for this endpoint?",
    "Should we hash passwords with Argon2 or bcrypt?",
    "How long should access tokens stay valid?",
    "Should session cookies be HttpOnly and SameSite=Lax?",
    "Should we support GitHub PATs or OAuth tokens?",
    "Should we add 2FA recovery codes to user settings?",
    "Should we show a 12-word recovery phrase during wallet onboarding?",
    "What is the minimum password length?",
    "What is the password reset link expiration?",
    "What header name should we use for the API key?",
    "Does this endpoint require an API key?",
    "¿Debería el enlace de restablecimiento de contraseña expirar en 15 minutos?",
    "Devemos exigir uma chave de API neste endpoint?",
  ]) {
    need(!asksForSecret(text), `not a request for a credential: ${text}`)
  }
  for (const [question, choices] of [
    ["Should the password reset link expire after 15 minutes or one hour?", ["15 minutes", "One hour"]],
    ["Should we require an API key for this endpoint?", ["Yes", "No"]],
    ["Which auth method should this endpoint use?", ["Require an API key", "Use session cookies", "Allow public access"]],
  ] as const) {
    const pOrd = parseAsk({ ask: [{ question, choices: [...choices] }], about: "other" })
    need(pOrd && !pOrd.secret && pOrd.about === "other", `ordinary policy decision must not become secret: ${question}`)
    eq(JSON.stringify(pOrd.parts[0]!.choices), JSON.stringify([...choices]), `ordinary policy choices must be preserved: ${question}`)
    const pFlag = parseAsk({ ask: [{ question, choices: [...choices] }], about: "keys" })
    need(pFlag && pFlag.secret === true && pFlag.about === "keys", `explicit about:keys flag must still protect: ${question}`)
    eq(JSON.stringify(pFlag.parts[0]!.choices), JSON.stringify([...SECRET_CHOICES]), `explicit about:keys replaces choices: ${question}`)
  }
  for (const text of ["Your Stripe Ｋｅｙ?", "Your API k\u200bey?", "ＰＡＳＳＷＯＲＤ?"]) {
    need(asksForSecret(text), "typography must not bypass the settings-only answer boundary")
    need(parseAsk({ ask: [{ question: "Choose", choices: [text] }], about: "other" })?.secret, "protect credential choices too")
  }
  need(asksForSecret("What is the API key for Stripe?"), "api key detected")
  need(asksForSecret("Please enter the database password."), "password detected")
  need(asksForSecret("Share your GitHub token to continue."), "github token detected")
  need(!asksForSecret("Should id be the primary key or foreign key?"), "primary/foreign key must not trigger secret")
  need(!asksForSecret("Which shortcut key should open search?"), "shortcut key must not trigger secret")
  need(!asksForSecret("What max tokens limit should we configure?"), "max tokens must not trigger secret")
  need(!asksForSecret("¿Debería ser clave primaria o clave foránea?"), "Spanish primary/foreign key must not trigger secret")
  need(!asksForSecret("¿Qué palabra clave debemos usar?"), "Spanish keyword must not trigger secret")
  need(!asksForSecret("Qual chave primária devemos usar?"), "Portuguese primary key must not trigger secret")

  for (const qText of [
    "¿Cuál es la contraseña de la cuenta?",
    "Qual é a senha da conta?",
    "Quel est le mot de passe du compte ?",
    "Wie lautet das Passwort für das Konto?",
    "Qual è la parola d'ordine dell'account?",
    "Wat is het wachtwoord van het account?",
    "Какой пароль от аккаунта?",
    "アカウントのパスワードは何ですか？",
    "账户的密码是什么？",
    "계정 비밀번호가 무엇인가요?",
    "Jakie jest hasło do konta?",
    "Hesap şifresi nedir?",
    "ما هي كلمة المرور للحساب؟",
    "¿Cuál es la clave secreta del webhook?",
    "Quelle est la clé API ?",
    "Wie lautet der API-Schlüssel?",
    "¿Cuál es tu frase semilla?",
    "Qual é a frase de recuperação da carteira?",
    "¿Cuál es el código de tu aplicación de autenticación?",
    "Qual é o código do aplicativo autenticador?",
  ]) {
    need(asksForSecret(qText), `multilingual credential ask must be detected: ${qText}`)
    const pSec = parseAsk({ ask: [{ question: qText, choices: ["a", "b"] }], about: "other" })
    need(pSec && pSec.secret === true && pSec.about === "keys",
      `mislabeled multilingual secret must become secret/keys: ${qText} -> ${JSON.stringify(pSec)}`)
    eq(JSON.stringify(pSec.parts[0]!.choices), JSON.stringify([...SECRET_CHOICES]),
      `multilingual secret gets fixed choices: ${qText}`)
  }

  const secAsk = parseAsk({ ask: [{ question: "What is the webhook secret?", choices: ["a", "b", "c"] }], about: "other" })
  need(secAsk && secAsk.secret === true, "question asking for secret marks secret=true")
  eq(JSON.stringify(secAsk.parts[0]!.choices), JSON.stringify([...SECRET_CHOICES]), "secret question gets only two fixed choices")

  // 3. Unread & approval parts have plain text (no T3 Code, no thread) and fixed Try again choice.
  for (const parts of [unreadParts("leader"), unreadParts("task", 2), unreadParts("task", 2, 2), unreadParts("check", 2), unreadParts("judge"), approvalParts("task", 1)]) {
    eq(parts.length, 1, "one part")
    eq(JSON.stringify(parts[0]!.choices), JSON.stringify([TRY_AGAIN]), "fixed Try again choice")
    need(!/t3 code|\bthread\b/i.test(parts[0]!.text), `plain wording required: ${parts[0]!.text}`)
  }
  need(unreadParts("task", 2, 2)[0]!.text.includes("2 questions that Ichor cannot read"), "multi-question unreadParts states question count")

  // 4. Prompts: ASK_RULE in all 7 agent prompts, and "Questions already answered" appears when answered.
  const qBase: Quest = store.save("quest", {
    id: "q-ask-1", n: 7, project: proj.id, title: "Add dark theme", goal: "Support dark theme",
    state: "working", round: 1, at: Date.now() - 60_000,
    questions: [{
      id: "q-ask-1-q1", n: 1, who: "leader", thread: "thr-l", server: "alpha", at: Date.now() - 50_000,
      parts: [{ text: "Keep high contrast?", choices: ["Yes", "No"] }],
      about: "other", kind: "asked", state: "answered", answer: "Yes, AA contrast.", by: "owner", sent: true, ended: Date.now() - 40_000,
    }],
  })
  const task1: Task = store.save("task", {
    id: "q-ask-1-1", quest: qBase.id, n: 1, title: "Style tokens", brief: "Add tokens", role: "builder",
    done_means: "Tokens exist", after: [], state: "running", tries: 1,
    run: { server: "alpha", thread: "thr-b1", link: "t3://x", model: "m", started: Date.now() - 30_000 },
  })
  const allPrompts = [
    ["leader", prompts.leader(proj, qBase, { brief: "Leader", tavern: "", files: "" })],
    ["replan", prompts.replan(proj, qBase, { brief: "Leader", tavern: "", files: "", questBranch: "ichor/q7", done: [], failed: [], left: [], startAt: 2 })],
    ["party", prompts.party(proj, qBase, task1, { base: "origin/ichor/q7", branch: "ichor/q7-1", before: [], files: "" })],
    ["repair", prompts.repair(proj, qBase, { ...task1, role: "repair" }, { base: "origin/ichor/q7", branch: "ichor/q7-1", questBranch: "ichor/q7" })],
    ["mend", prompts.mend(proj, qBase, task1, { questBranch: "ichor/q7", branch: "ichor/q7-1", byAngel: false })],
    ["judge", prompts.judge(proj, qBase, { tasks: [task1], files: "" })],
    ["small", prompts.small(proj, qBase, task1, { base: "origin/ichor/q7", branch: "ichor/q7-1", before: [], files: "" })],
    ["look", prompts.look(proj, qBase, { files: "" })],
  ] as const
  for (const [name, text] of allPrompts) {
    need(text.includes(prompts.ASK_RULE), `${name} prompt missing ASK_RULE`)
    need(text.includes("Questions already answered:") && text.includes("Keep high contrast?") && text.includes("Yes, AA contrast."),
      `${name} prompt missing answered questions block`)
  }

  // 5. Status: waitsForOwner, needsYou, say, badge, taskSay, hold, guest privacy, no forbidden words, unified whoLabel.
  eq(whoLabel, statusWhoLabel, "ask.ts and status.ts must share one whoLabel function")
  const now = Date.now()
  const openBuilderQ: Question = {
    id: "q-ask-1-q2", n: 2, who: "task", task: 1, thread: "thr-b1", server: "alpha", at: now - 10_000,
    parts: [{ text: "Use CSS variables?", choices: ["Yes", "No"] }],
    about: "other", kind: "asked", state: "open",
  }
  const qWithOpen: Quest = { ...qBase, questions: [...qBase.questions!, openBuilderQ] }
  eq(waitsForOwner(qWithOpen, now), true, "waitsForOwner true for open question")
  eq(needsYou(qWithOpen, now), true, "needsYou matches waitsForOwner")
  const ownerStatus = say(qWithOpen, [task1], { now })
  eq(ownerStatus.now, "The builder of task 1 asks you something.", "builder open question wording")
  eq(ownerStatus.group, "you", "open question group is you")
  eq(ownerStatus.needs, true, "open question needs=true")
  need(!FORBIDDEN.test(ownerStatus.now) && !FORBIDDEN.test(ownerStatus.next) && !FORBIDDEN.test(ownerStatus.you) && line(ownerStatus).length <= 160,
    `owner status clean: ${JSON.stringify(ownerStatus)}`)

  // Exact visible wording across message and status for all four roles.
  const roleCases: { who: Question["who"]; task?: number; phrase: string }[] = [
    { who: "task", task: 2, phrase: "The builder of task 2 asks" },
    { who: "check", task: 2, phrase: "The helper that checks task 2 asks" },
    { who: "leader", phrase: "The Leader asks" },
    { who: "judge", phrase: "The Angel asks" },
  ]
  for (const rc of roleCases) {
    const rq: Question = {
      id: `q-role-${rc.who}`, n: 10, who: rc.who, ...(rc.task !== undefined && { task: rc.task }),
      thread: `thr-${rc.who}`, server: "alpha", at: now - 1_000,
      parts: [{ text: "Continue?", choices: ["Yes"] }], about: "other", kind: "asked", state: "open",
    }
    const msg = questionMessageText(qBase, rq)
    const st = say({ ...qBase, questions: [rq] }, [task1], { now })
    need(msg.includes(`${rc.phrase}:`), `message for ${rc.who} must include "${rc.phrase}:", got:\n${msg}`)
    need(st.now.startsWith(`${rc.phrase} `), `status for ${rc.who} must start with "${rc.phrase} ", got: ${st.now}`)
    need(!/\bchat\b|\bthread\b|t3 code|https?:\/\/|t3:\/\//i.test(msg), `message must have no chat/thread/T3 Code/link:\n${msg}`)
    need(!/\bchat\b|\bthread\b|t3 code|https?:\/\/|t3:\/\//i.test(`${st.now} ${st.next} ${st.you}`), `status must have no chat/thread/T3 Code/link: ${JSON.stringify(st)}`)
  }
  need(!/\bchat\b/i.test(ownerStatus.you) && ownerStatus.you.includes("God's conversation"),
    `owner status must say God's conversation, never chat: ${ownerStatus.you}`)
  need(!/\bchat\b/i.test(SECRET_NOTICE), `SECRET_NOTICE must never say chat: ${SECRET_NOTICE}`)
  need(prompts.steer("extra").includes("not an answer to a question"), "prompts.steer must say added words are not an answer to a question")
  eq(badge(qWithOpen, { now }), "Question", "badge shows Question")
  eq(taskSay(task1, qWithOpen, [task1]).word, "Asks you", "taskSay shows Asks you")

  const guestStatus = say(qWithOpen, [task1], { guest: true, now })
  eq(guestStatus.needs, false, "guest needs=false")
  eq(guestStatus.group, "you", "guest group=you")
  need(guestStatus.you.includes("owner"), `guest reads owner answers: ${guestStatus.you}`)
  need(!FORBIDDEN.test(guestStatus.now) && !FORBIDDEN.test(guestStatus.you), "guest status clean")

  // Legacy timestamps must not delay publication or Needs you.
  const qHeld = { ...qBase, questions: [{ ...openBuilderQ, hold: now + 30_000 }] }
  need(waitsForOwner(qHeld, now) && needsYou(qHeld, now) && say(qHeld, [task1], { now }).needs, "legacy question visible now")
  const rec = recordQuestion(qBase, {
    who: "task", task: 1, run: task1.run!, parts: [{ text: "Which format?", choices: ["JSON", "Text"] }],
    about: "other", kind: "asked",
  })
  const posted = store.get("message", "ask-" + rec.question.id)
  need(rec.created && posted?.asks, "posted immediately")
  eq(openQuestions(proj.id).length, 1, "visible immediately")
  eq(ensureQuestionMessage(rec.quest, rec.question), posted, "publication is idempotent")

  // formatAnswerForAgent: single part, free-form multi-part, numbered multi-part, line-per-part multi-part.
  eq(formatAnswerForAgent({ ...openBuilderQ, state: "answered", answer: "Yes, use vars" }), "Yes, use vars", "single-part exact words")
  const multiText = formatAnswerForAgent({
    ...openBuilderQ,
    parts: [{ text: "Q1?", choices: [] }, { text: "Q2?", choices: [] }],
    state: "answered",
    answer: "A1 and A2",
  })
  need(multiText.includes("1. Q1?") && multiText.includes("2. Q2?") && multiText.includes("A1 and A2"), "multi-part includes each question")
  const numberedMulti = formatAnswerForAgent({
    ...openBuilderQ,
    parts: [{ text: "Which color?", choices: [] }, { text: "Which size?", choices: [] }],
    state: "answered",
    answer: "1. Dark blue\n2. Large",
  })
  eq(numberedMulti, "1. Which color?\nAnswer: Dark blue\n\n2. Which size?\nAnswer: Large", "numbered multi-part pairs each question with its answer")
  const lineMulti = formatAnswerForAgent({
    ...openBuilderQ,
    parts: [{ text: "Which color?", choices: [] }, { text: "Which size?", choices: [] }],
    state: "answered",
    answer: "Dark blue\nLarge",
  })
  eq(lineMulti, "1. Which color?\nAnswer: Dark blue\n\n2. Which size?\nAnswer: Large", "line-per-part multi-part pairs each question with its answer")

  // hasUnreadAsk: finished answer beats ask for every role.
  eq(hasUnreadAsk("leader", { ask: [{ question: "Q?" }] }), true, "leader pure ask")
  eq(hasUnreadAsk("leader", { tasks: [{ n: 1 }], ask: [{ question: "Q?" }] }), false, "leader finished plan beats ask")
  eq(hasUnreadAsk("task", { ask: [{ question: "Q?" }] }), true, "task pure ask")
  eq(hasUnreadAsk("task", { done: true, ask: [{ question: "Q?" }] }), false, "task finished done beats ask")
  eq(hasUnreadAsk("check", { ask: [{ question: "Q?" }] }), true, "check pure ask")
  eq(hasUnreadAsk("check", { passed: true, ask: [{ question: "Q?" }] }), false, "check finished passed beats ask")
  eq(hasUnreadAsk("judge", { ask: [{ question: "Q?" }] }), true, "judge pure ask")
  eq(hasUnreadAsk("judge", { passed: false, ask: [{ question: "Q?" }] }), false, "judge finished verdict beats ask")

  // 7. Servers: open question run takes no room and is excluded from running().
  store.save("server", { id: "alpha", ssh: null, on: true })
  store.show("server", { id: "alpha", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 4, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 } })
  store.save("quest", { ...qWithOpen })
  need(!running("alpha").some(r => r.thread === "thr-b1"), "open question run excluded from running()")
  need(room(store.get("server", "alpha")!, qWithOpen.id) > 0, "server still has room")
  need(onlyQuestions(qWithOpen, [task1]), "onlyQuestions true when only asking task remains")

  // Close open question -> no longer waitsForOwner.
  eq(closeQuestions(qWithOpen, "Done testing"), 1, "closeQuestions closes 1 open question")
  eq(waitsForOwner(store.get("quest", qWithOpen.id)!), false, "closed question does not wait for owner")

  // 8. History: asks/answered counts time as owner ONLY when nothing else of the quest ran.
  const M = 60_000
  const t0 = now - 30 * M
  const qHist: Quest = {
    id: "q-hist", n: 8, project: proj.id, title: "Hist", goal: "Hist", state: "delivered", round: 1,
    at: t0, ended: t0 + 30 * M,
    events: [
      { at: t0, what: "posted" },
      { at: t0, what: "begun", n: 1, server: "alpha", model: "m" },
      { at: t0, what: "begun", n: 2, server: "alpha", model: "m" },
      // 0..5m: both tasks building (5m building)
      { at: t0 + 5 * M, what: "asks", who: "task", n: 1, why: "Q?" },
      // 5..10m: task 1 asks, but task 2 is STILL building! -> counts as building (5m building)
      { at: t0 + 10 * M, what: "done", n: 2, server: "alpha" },
      // 10..20m: task 2 done, ONLY task 1's question open -> counts as owner (10m owner)
      { at: t0 + 20 * M, what: "answered", who: "task", n: 1, why: "A" },
      // 20..25m: task 1 resumes building (5m building)
      { at: t0 + 25 * M, what: "done", n: 1, server: "alpha" },
      { at: t0 + 25 * M, what: "judge", n: 1, server: "alpha", model: "m" },
      { at: t0 + 26 * M, what: "asks", who: "judge", why: "Ship?" },
      // 26..29m: judge asks, nothing else running -> counts as owner (3m owner)
      { at: t0 + 29 * M, what: "answered", who: "judge", why: "Yes" },
      // 29..30m: judge finishes (1m judging)
      { at: t0 + 30 * M, what: "passed", n: 1, server: "alpha", model: "m" },
      { at: t0 + 30 * M, what: "delivered" },
    ],
  }
  const h = past(qHist, [], t0 + 30 * M)
  const sum = PARTS.reduce((acc, k) => acc + h.parts[k], 0)
  need(Math.abs(sum - 30) < 1e-6, `Parts must add up to 30m, got ${sum}`)
  need(Math.abs(h.parts.building - 15) < 1e-6, `Expected 15m building (5 + 5 while T2 ran + 5 after answer), got ${h.parts.building}`)
  need(Math.abs(h.parts.owner - 13) < 1e-6, `Expected 13m owner (10 after T2 finished + 3 during judge ask), got ${h.parts.owner}`)
  need(Math.abs(h.parts.judging - 2) < 1e-6, `Expected 2m judging (1 before ask + 1 after answer), got ${h.parts.judging}`)

  // 9. Message text has no link, no T3 Code, no thread, and shows multi-select hint when multi=true.
  const msgText = questionMessageText(qWithOpen, openBuilderQ)
  need(msgText.includes("Quest 7:") && msgText.includes("Add dark theme") && msgText.includes("Use CSS variables?") && msgText.includes("Yes"),
    `Message text incomplete:\n${msgText}`)
  need(!msgText.includes("(pick one or more)"), "Single-select message must not show multi-select hint")
  need(!/t3 code|t3:\/\/|https?:\/\/|\bthread\b/i.test(msgText), `Message text has forbidden terms:\n${msgText}`)
  const multiMsgText = questionMessageText(qWithOpen, {
    ...openBuilderQ,
    parts: [{ text: "Which themes?", choices: ["Light", "Dark", "Sepia"], multi: true }],
  })
  need(multiMsgText.includes("Which themes? (pick one or more)") && multiMsgText.includes("- Sepia"),
    `Multi-select message must show hint and choices:\n${multiMsgText}`)
  // Cross-God openQuestions() lists open questions across multiple workspaces for an inbox.
  const proj2: Project = store.save("project", {
    id: "p-ask-2", name: "SecondGod", url: "https://example.invalid/ask2.git", branch: "main",
    rule: "any", servers: [], push: "ask",
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
  })
  const qOtherGod: Quest = store.save("quest", {
    id: "q-ask-2", n: 12, project: proj2.id, title: "Inbox item two", goal: "Check inbox",
    state: "working", round: 1, at: now - 5_000,
    questions: [{
      id: "q-ask-2-q1", n: 1, who: "leader", thread: "thr-g2", server: "alpha", at: now - 4_000,
      parts: [{ text: "Which targets?", choices: ["Web", "Phone"], multi: true }],
      about: "other", kind: "asked", state: "open",
    }],
  })
  const qReopened = store.save("quest", { ...qWithOpen, questions: [openBuilderQ] })
  const inbox = openQuestions()
  need(inbox.some(x => x.quest.id === qReopened.id) && inbox.some(x => x.quest.id === qOtherGod.id),
    `openQuestions() without project must list open questions across all Gods: ${JSON.stringify(inbox.map(x => x.quest.id))}`)
  const multiAns = answerQuestion(qOtherGod.id, "q-ask-2-q1", "Web, Phone, and tablet too", "owner")
  eq(multiAns.ok, true, "cross-God answer with multi-select + free text succeeds")
  eq(store.get("quest", qOtherGod.id)?.questions?.[0]?.answer, "Web, Phone, and tablet too", "exact multi + free text stored")
  closeQuestions(qReopened, "Done testing")

  // 10. answerQuestion refuses nonexistent quest/question cleanly.
  eq(answerQuestion("no-quest", "no-q", "hi", "owner").ok, false, "unknown quest refused")
  eq(answerQuestion(qWithOpen.id, "no-q", "hi", "owner").ok, false, "unknown question refused")

  // 12. t3.send refuses a waiting thread with t3.Asking unless { answers: true }, on try 1 and on later tries.
  {
    const stateFile = join(home, "fake-t3-state.json")
    const logFile = join(home, "fake-t3-sends.log")
    const t3Home = process.env.T3CODE_HOME!
    const fakeT3Dir = join(t3Home, "runtime", "versions", "fake")
    mkdirSync(join(t3Home, "userdata"), { recursive: true })
    mkdirSync(fakeT3Dir, { recursive: true })
    writeFileSync(join(t3Home, "userdata", "server-runtime.json"), JSON.stringify({ serverVersion: "fake" }))
    const fakeT3 = join(fakeT3Dir, "t3")
    writeFileSync(fakeT3, `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
const args = process.argv.slice(2)
const st = JSON.parse(readFileSync(${JSON.stringify(stateFile)}, "utf8"))
if (args[0] === "thread" && args[1] === "show") {
  st.shows = (st.shows ?? 0) + 1
  const pending = Array.isArray(st.pendingSeq) ? (st.pendingSeq[Math.min(st.shows - 1, st.pendingSeq.length - 1)] ?? 0) : (st.pending ?? 0)
  writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(st))
  console.log(JSON.stringify({
    thread: {
      status: pending ? "running" : "completed",
      link: "t3://fake",
      updatedAt: new Date().toISOString(),
      runCount: st.runCount ?? 1,
      pendingRequestCount: pending,
      pendingQuestionRequestIds: pending ? undefined : [],
      ...(pending && st.pendingRequests ? { pendingRequests: st.pendingRequests } : {}),
    },
    messages: [],
  }))
  process.exit(0)
}
if (args[0] === "thread" && args[1] === "send") {
  const body = await new Response(Bun.stdin.stream()).text()
  appendFileSync(${JSON.stringify(logFile)}, body + "\\n---\\n")
  if (st.failFirstSend && !st.failedOnce) {
    st.failedOnce = true
    writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(st))
    console.error("timed out")
    process.exit(1)
  }
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}
process.exit(1)
`)
    chmodSync(fakeT3, 0o755)
    const srv = store.save("server", { id: "local-ask", ssh: null, on: true })
    const run = { server: srv.id, thread: "thr-wait", link: "t3://fake", model: "m", started: Date.now() }

    // 12a. Pending request on try 1 -> throws t3.Asking (forwarding pendingRequests) and sends nothing.
    const exposedReqs = [{ questions: [{ question: "Q1?", choices: ["A", "B"] }, { question: "Q2?", choices: ["C", "D"] }] }]
    writeFileSync(stateFile, JSON.stringify({ pending: 1, runCount: 1, pendingRequests: exposedReqs }))
    writeFileSync(logFile, "")
    const looked = await t3.look(run, true)
    eq(looked.state, "asks", "t3.look sees asks state")
    need(!looked.why?.includes("permission"), "missing IDs do not imply permission")
    eq(JSON.stringify(looked.pendingRequests), JSON.stringify(exposedReqs), "t3.look forwards pendingRequests")
    let threwAsking = false
    let errSeen: unknown
    try {
      await t3.send(run, "extra words", srv)
    } catch (e) {
      errSeen = e
      threwAsking = e instanceof t3.Asking
    }
    need(threwAsking, `t3.send must throw t3.Asking when pendingRequestCount > 0 without answers:true, got ${String(errSeen)}`)
    eq(JSON.stringify((errSeen as InstanceType<typeof t3.Asking>).pendingRequests), JSON.stringify(exposedReqs), "t3.Asking forwards pendingRequests")
    eq(readFileSync(logFile, "utf8"), "", "t3.send must send nothing when refused")

    // 12b. With { answers: true }, t3.send delivers to the waiting thread.
    await t3.send(run, "owner answer", srv, { answers: true })
    need(readFileSync(logFile, "utf8").includes("owner answer"), "t3.send with answers:true must send")

    // 12c. Becomes pending between try 1 (transient failure) and try 2 -> throws t3.Asking on try 2, no 2nd send.
    writeFileSync(stateFile, JSON.stringify({ pendingSeq: [0, 1], runCount: 1, failFirstSend: true }))
    writeFileSync(logFile, "")
    let threwOnRetry = false
    try {
      await t3.send(run, "retry words", srv)
    } catch (e) {
      threwOnRetry = e instanceof t3.Asking
    }
    need(threwOnRetry, "t3.send must check pendingRequestCount before EACH try and throw t3.Asking on try 2")
    eq(readFileSync(logFile, "utf8").split("---").filter(s => s.trim()).length, 1, "t3.send must not send on try 2 after thread became pending")
  }

  // 13. Member view of a quest in src/member.ts exposes ONLY the 12 allowed question fields including previously held questions.
  {
    const guestUser: User = store.save("user", { id: "u-guest", name: "Guest", email: "g@example.test", role: "guest", at: now })
    store.save("user", { id: "u-owner", name: "Owner", email: "o@example.test", role: "owner", at: now })
    store.savePeople(proj.id, [guestUser.id], [])
    const sharedQuest: Quest = store.save("quest", {
      id: "q-shared-guest", n: 9, project: proj.id, title: "Shared quest", goal: "Secret goal",
      state: "working", round: 1, at: now - 5_000,
      questions: [
        {
          id: "q-rg-1", n: 1, who: "task", task: 2, thread: "thr-secret-1", server: "alpha-secret",
          at: now - 4_000, parts: [{ text: "Public open?", choices: ["Yes", "No"] }],
          about: "other", kind: "asked", secret: false, state: "open",
        },
        {
          id: "q-rg-2", n: 2, who: "leader", thread: "thr-secret-2", server: "alpha-secret",
          at: now - 3_000, parts: [{ text: "Held by God?", choices: [] }],
          about: "other", kind: "asked", ...{ hold: now + 60_000 }, state: "open",
        },
        {
          id: "q-rg-3", n: 3, who: "task", task: 2, thread: "thr-secret-3", server: "alpha-secret",
          at: now - 2_000, parts: [{ text: "Answered Q?", choices: ["A"] }],
          about: "keys", kind: "asked", secret: true, state: "answered", answer: "In settings", by: "owner",
          why: "internal-why", sent: true, ended: now - 1_000,
          ...({ atRunCount: 2, atTextHash: "abc" } as object),
        } as Question,
        {
          id: "q-rg-4", n: 4, who: "check", task: 1, thread: "thr-secret-4", server: "alpha-secret",
          at: now - 1_500, parts: [{ text: "Closed Q?", choices: [] }],
          about: "delete", kind: "unread", state: "closed", why: "The agent went on", ended: now - 500,
        },
      ],
    })
    const guestMe = { id: guestUser.id, name: guestUser.name, email: guestUser.email, role: "member" as const, owner: false, session: "s-guest" }
    const view = memberMod.member(memberMod.seen(guestMe), "quest", sharedQuest) as Quest | undefined
    need(view && Array.isArray(view.questions), `Guest quest view must include visible questions: ${JSON.stringify(view)}`)
    eq(view.questions!.length, 4, "Guest sees all questions")
    need(view.questions!.some(x => x.id === "q-rg-2"), "Legacy question is visible")

    const ALLOWED = ["id", "n", "who", "task", "at", "parts", "kind", "secret", "state", "answer", "by", "ended"]
    const ALLOWED_SET = new Set(ALLOWED)
    const FORBIDDEN_KEYS = ["thread", "server", "why", "hold", "about", "sent", "atRunCount", "atTextHash"]
    for (const qItem of view.questions!) {
      for (const k of Object.keys(qItem)) {
        need(ALLOWED_SET.has(k), `Guest question leaked disallowed key "${k}": ${JSON.stringify(qItem)}`)
      }
      for (const fk of FORBIDDEN_KEYS) {
        need(!(fk in qItem), `Guest question must never contain "${fk}"`)
      }
    }
    const fullGuestQ = view.questions!.find(x => x.id === "q-rg-3")!
    eq(
      JSON.stringify(Object.keys(fullGuestQ).sort()),
      JSON.stringify([...ALLOWED].sort()),
      "Fully populated guest question must have the exact 12 allowed fields",
    )
    const rawJson = JSON.stringify(view)
    for (const secretStr of ["thr-secret", "alpha-secret", "internal-why", "The agent went on"]) {
      need(!rawJson.includes(secretStr), `Guest quest JSON leaked "${secretStr}": ${rawJson}`)
    }
  }

  // 14. wordsTotal, unheard, and hear: >30 words with wordsCut, same number twice, older copy must not lower heard, run without heard.
  {
    const baseRun: Run = { server: "alpha", thread: "thr-h", link: "t3://h", model: "m", started: now }
    const q3: Pick<Quest, "words" | "wordsCut"> = { words: ["w1", "w2", "w3"] }
    eq(wordsTotal({}), 0, "empty quest wordsTotal is 0")
    eq(wordsTotal(q3), 3, "3-word quest wordsTotal is 3")

    // Run without heard (stored before this change) counts as told everything.
    eq(JSON.stringify(unheard(q3, baseRun)), "[]", "run without heard counts as told everything")
    eq(JSON.stringify(unheard(q3, undefined)), "[]", "undefined run counts as told everything")

    // Starting at heard=0 sees all words; advancing hears them.
    const r0 = hear(baseRun, 0)
    eq(r0.heard, 0, "hear initializes heard=0 on new run")
    eq(JSON.stringify(unheard(q3, r0)), JSON.stringify(["w1", "w2", "w3"]), "heard=0 sees all 3 words")
    const r2 = hear(r0, 2)
    eq(r2.heard, 2, "hear advances to 2")
    eq(JSON.stringify(unheard(q3, r2)), JSON.stringify(["w3"]), "heard=2 leaves only w3")
    const r3 = hear(r2, 3)
    eq(JSON.stringify(unheard(q3, r3)), "[]", "heard=3 leaves nothing unheard")

    // Same number twice is idempotent.
    const r3Again = hear(r3, 3)
    eq(r3Again.heard, 3, "hear with same number twice keeps heard=3")
    eq(JSON.stringify(unheard(q3, r3Again)), "[]", "unheard still empty after same number twice")

    // Older copy of the run must not lower heard.
    const oldCopy = hear(r0, 1)
    const newer = hear(oldCopy, 3)
    eq(oldCopy.heard, 1, "hear does not mutate older copy")
    eq(newer.heard, 3, "newer copy has heard=3")
    const afterOlder = hear(newer, oldCopy.heard!)
    eq(afterOlder.heard, 3, "applying older copy's heard must not lower heard")
    eq(hear(newer, 0).heard, 3, "hear(newer, 0) must not lower heard")
    eq(hear(newer, -5).heard, 3, "negative n must not lower heard")

    // More than 30 words: Quest.words keeps only the last 30 and Quest.wordsCut counts dropped ones at front.
    const all35 = Array.from({ length: 35 }, (_, i) => `word-${i + 1}`)
    const q35: Pick<Quest, "words" | "wordsCut"> = { words: all35.slice(-30), wordsCut: 5 }
    eq(wordsTotal(q35), 35, "35 total words with wordsCut=5")
    eq(JSON.stringify(unheard(q35, baseRun)), "[]", "run without heard still told everything even with wordsCut")

    const rAt30 = hear(baseRun, 30)
    eq(
      JSON.stringify(unheard(q35, rAt30)),
      JSON.stringify(["word-31", "word-32", "word-33", "word-34", "word-35"]),
      "heard=30 with 35 total words returns last 5 words",
    )
    const rAt35 = hear(rAt30, 35)
    eq(JSON.stringify(unheard(q35, rAt35)), "[]", "heard=35 has nothing unheard")
    eq(hear(rAt35, 35).heard, 35, "same number twice at 35 keeps 35")
    eq(hear(rAt35, rAt30.heard!).heard, 35, "older copy at 30 must not lower 35")

    // If heard is behind wordsCut, unheard returns all 30 stored words without error.
    const rBehind = hear(baseRun, 2)
    const behindWords = unheard(q35, rBehind)
    eq(behindWords.length, 30, "heard < wordsCut returns all 30 stored words")
    eq(behindWords[0], "word-6", "first stored word is word-6")
    eq(behindWords[29], "word-35", "last stored word is word-35")

    // Adding 3 more words (38 total, wordsCut=8) still lets rAt35 see exactly the 3 new words.
    const all38 = Array.from({ length: 38 }, (_, i) => `word-${i + 1}`)
    const q38: Pick<Quest, "words" | "wordsCut"> = { words: all38.slice(-30), wordsCut: 8 }
    eq(wordsTotal(q38), 38, "38 total words with wordsCut=8")
    eq(
      JSON.stringify(unheard(q38, rAt35)),
      JSON.stringify(["word-36", "word-37", "word-38"]),
      "rAt35 sees only the 3 newly added words after wordsCut grows to 8",
    )
  }

  // Secret and retry-only questions take fixed choices only.
  const one = (n: number, kind: Question["kind"], secret?: boolean): Question => ({ id: `q-fixed-q${n}`, n, who: "leader", thread: `thr-fixed-${n}`, server: "alpha", at: Date.now(), parts: [{ text: "Q?", choices: [] }], about: "unknown", kind, ...(secret && { secret }), state: "open" })
  store.save("quest", { id: "q-fixed", n: 90, project: proj.id, title: "Fixed", goal: "Fixed", state: "paused", round: 1, at: Date.now(), questions: [one(1, "asked", true), one(2, "unread"), one(3, "approval")] } as Quest)
  for (const n of [1, 2, 3]) eq(answerQuestion("q-fixed", `q-fixed-q${n}`, "Use hunter two", "owner").ok, false, `free words refused for question ${n}`)
  eq(answerQuestion("q-fixed", "q-fixed-q1", "go on without it", "owner").ok, true, "fixed secret choice taken")
  eq(answerQuestion("q-fixed", "q-fixed-q2", "Try again", "owner").ok, true, "Try again taken")
  eq(store.get("quest", "q-fixed")?.questions?.[0]?.answer, SECRET_CHOICES[1], "the choice is stored as written")

  // 15. Shared answer boundary enforces permitted choices for secret, unread, and approval questions,
  //     and deliverAnswer refuses to restart or send if a stored answer violates those choices.
  {
    const { createAskRunner } = await import("../../src/ask-run.ts")
    let hookCalls = 0
    setAnswerHandler(() => { hookCalls++ })
    try {
      const mkRestricted = (id: string, n: number, question: Question) => {
        const q = store.save("quest", {
          id,
          n,
          project: proj.id,
          title: `Restricted ${id}`,
          goal: "Enforce restricted choices",
          state: "working",
          round: 1,
          at: now - 10_000,
          questions: [question],
        })
        const t = store.save("task", {
          id: `${id}-1`,
          quest: q.id,
          n: 1,
          title: "Restricted task",
          brief: "Do work",
          role: "builder",
          done_means: "Done",
          after: [],
          state: "running",
          tries: 1,
          run: { server: "alpha", thread: question.thread, link: "t3://r", model: "m", started: now - 5_000 },
        })
        return { q, t }
      }

      const spanish = parseAsk({ ask: [{ question: "¿Cuál es la contraseña del servidor?" }], about: "other" })
      need(spanish?.secret && spanish.about === "keys", "Spanish password question must point to settings")
      eq(JSON.stringify(spanish.parts[0]!.choices), JSON.stringify(SECRET_CHOICES), "only fixed choices for a password")
      const old = { ...one(1, "asked"), id: "q-es-q1", parts: [{ text: spanish.parts[0]!.text, choices: [] }] }
      const es = mkRestricted("q-es", 69, old)
      eq(answerQuestion(es.q.id, old.id, "pretend-pass-27", "owner").ok, false, "protect questions stored before the fix")
      need(!JSON.stringify(store.get("quest", es.q.id)).includes("pretend-pass-27"), "password absent from question and events")

      // 15a. Secret question refuses arbitrary non-secret-looking text (e.g. "pretend-pass-27") and accepts only SECRET_CHOICES.
      const sec = mkRestricted("q-restrict-secret", 70, {
        id: "q-restrict-secret-q1", n: 1, who: "task", task: 1, thread: "thr-r-sec", server: "alpha", at: now - 4_000,
        parts: [{ text: "What is the staging password?", choices: [...SECRET_CHOICES] }],
        about: "keys", kind: "asked", secret: true, state: "open",
      })
      const badSecret = answerQuestion(sec.q.id, "q-restrict-secret-q1", "pretend-pass-27", "owner")
      eq(badSecret.ok, false, "secret question must refuse non-choice text like pretend-pass-27")
      need(!!badSecret.why && badSecret.why.includes(SECRET_NOTICE), `secret refusal must point to Ichor's settings: ${JSON.stringify(badSecret)}`)
      eq(hookCalls, 0, "refused secret answer must not trigger delivery")
      const secAfterBad = store.get("quest", sec.q.id)!
      eq(secAfterBad.questions?.[0]?.state, "open", "refused secret question must stay open")
      eq(secAfterBad.questions?.[0]?.answer, undefined, "refused secret text must never be stored")
      eq((secAfterBad.events ?? []).some(e => e.what === "answered"), false, "refused secret answer must not emit answered event")

      const okSecret = answerQuestion(sec.q.id, "q-restrict-secret-q1", "  go on without it. ", "owner")
      eq(okSecret.ok, true, "secret question must accept permitted choice")
      eq(store.get("quest", sec.q.id)?.questions?.[0]?.answer, SECRET_CHOICES[1], "secret question stores canonical choice")
      eq(hookCalls, 1, "accepted secret choice triggers delivery once")

      // Also enforce when about === "keys" even if secret flag was omitted.
      const keysOnly = mkRestricted("q-restrict-keys", 701, {
        id: "q-restrict-keys-q1", n: 1, who: "task", task: 1, thread: "thr-r-keys", server: "alpha", at: now - 4_000,
        parts: [{ text: "Need signing key", choices: [...SECRET_CHOICES] }],
        about: "keys", kind: "asked", state: "open",
      })
      eq(answerQuestion(keysOnly.q.id, "q-restrict-keys-q1", "my-custom-value", "owner").ok, false, "about=keys question must refuse arbitrary text")
      eq(answerQuestion(keysOnly.q.id, "q-restrict-keys-q1", SECRET_CHOICES[0], "owner").ok, true, "about=keys question accepts settings choice")

      // Non-English credential ask labeled about:"other" must be flagged before presenting an answer field and refuse storing 'pretend-pass-27'.
      const esQuest = store.save("quest", {
        id: "q-restrict-es", n: 702, project: proj.id, title: "Spanish secret", goal: "Block Spanish password",
        state: "working", round: 1, at: now - 10_000,
      })
      const esRec = recordQuestion(esQuest, {
        who: "task", task: 1,
        run: { server: "alpha", thread: "thr-r-es", link: "t3://es", model: "m", started: now - 5_000 },
        parts: [{ text: "¿Cuál es la contraseña de la cuenta?", choices: [] }],
        about: "other", kind: "asked",
      })
      eq(esRec.question.secret, true, "recordQuestion must flag Spanish password ask as secret even when labeled other")
      eq(esRec.question.about, "keys", "recordQuestion must upgrade Spanish password ask about to keys")
      eq(JSON.stringify(esRec.question.parts[0]!.choices), JSON.stringify([...SECRET_CHOICES]), "recordQuestion must replace choices with SECRET_CHOICES")
      const esBad = answerQuestion(esQuest.id, esRec.question.id, "pretend-pass-27", "owner")
      eq(esBad.ok, false, "Spanish password ask must refuse 'pretend-pass-27'")
      eq(store.get("quest", esQuest.id)?.questions?.[0]?.state, "open", "refused Spanish secret question must stay open")
      eq(store.get("quest", esQuest.id)?.questions?.[0]?.answer, undefined, "refused Spanish password value must never be stored")
      eq(answerQuestion(esQuest.id, esRec.question.id, SECRET_CHOICES[0], "owner").ok, true, "Spanish secret question accepts settings choice")

      // Even if a stored Question bypassed parseAsk and recordQuestion with about:"other" and no secret flag, answerQuestion still blocks it.
      const esBypass = mkRestricted("q-restrict-es-raw", 703, {
        id: "q-restrict-es-raw-q1", n: 1, who: "task", task: 1, thread: "thr-r-es-raw", server: "alpha", at: now - 4_000,
        parts: [{ text: "¿Cuál es la contraseña de la cuenta?", choices: [] }],
        about: "other", kind: "asked", state: "open",
      })
      eq(answerQuestion(esBypass.q.id, "q-restrict-es-raw-q1", "pretend-pass-27", "owner").ok, false,
        "raw stored Spanish password ask with about=other must still refuse 'pretend-pass-27'")
      eq(store.get("quest", esBypass.q.id)?.questions?.[0]?.answer, undefined,
        "raw stored Spanish password ask must never store refused answer")

      for (const [i, text] of ordinaryCredentials.entries()) {
        const id = "q-credential-" + i
        const raw = mkRestricted(id, 760 + i, {
          id: id + "-q1", n: 1, who: "task", task: 1, thread: id, server: "alpha", at: now,
          parts: [{ text, choices: [] }], about: "other", kind: "asked", state: "open",
        })
        eq(answerQuestion(raw.q.id, id + "-q1", "arbitrary reply", "owner").ok, false, `credentials require settings: ${text}`)
        eq(store.get("quest", raw.q.id)?.questions?.[0]?.answer, undefined, `no credential reply stored: ${text}`)
      }
      const pinNormal = mkRestricted("q-pin-sidebar", 790, {
        id: "q-pin-sidebar-q1", n: 1, who: "task", task: 1, thread: "thr-pin-sidebar", server: "alpha", at: now,
        parts: [{ text: "Should I pin the sidebar?", choices: ["Yes", "No"] }], about: "other", kind: "asked", state: "open",
      })
      eq(answerQuestion(pinNormal.q.id, "q-pin-sidebar-q1", "Yes", "owner").ok, true, "pinning verb question must accept Yes")
      eq(store.get("quest", pinNormal.q.id)?.questions?.[0]?.answer, "Yes", "pinning verb question stores Yes")

      const resetPolicy = mkRestricted("q-policy-reset", 791, {
        id: "q-policy-reset-q1", n: 1, who: "task", task: 1, thread: "thr-policy-reset", server: "alpha", at: now,
        parts: [{ text: "Should the password reset link expire after 15 minutes or one hour?", choices: ["15 minutes", "One hour"] }],
        about: "other", kind: "asked", state: "open",
      })
      eq(answerQuestion(resetPolicy.q.id, "q-policy-reset-q1", "sk_live_1234567890abcdef123456", "owner").ok, false,
        "secret-looking reply to ordinary policy question must still be refused")
      eq(store.get("quest", resetPolicy.q.id)?.questions?.[0]?.answer, undefined,
        "refused secret-looking reply to ordinary policy question must never be stored")
      eq(answerQuestion(resetPolicy.q.id, "q-policy-reset-q1", "15 minutes", "owner").ok, true,
        "ordinary password reset expiry decision must accept 15 minutes")
      eq(store.get("quest", resetPolicy.q.id)?.questions?.[0]?.answer, "15 minutes",
        "ordinary password reset expiry decision stores 15 minutes")

      const apiKeyPolicy = mkRestricted("q-policy-apikey", 792, {
        id: "q-policy-apikey-q1", n: 1, who: "task", task: 1, thread: "thr-policy-apikey", server: "alpha", at: now,
        parts: [{ text: "Should we require an API key for this endpoint?", choices: ["Yes", "No"] }],
        about: "other", kind: "asked", state: "open",
      })
      eq(answerQuestion(apiKeyPolicy.q.id, "q-policy-apikey-q1", "Yes", "owner").ok, true,
        "ordinary API key requirement decision must accept Yes")
      eq(store.get("quest", apiKeyPolicy.q.id)?.questions?.[0]?.answer, "Yes",
        "ordinary API key requirement decision stores Yes")

      // 15b. Unread question refuses arbitrary text ("no") and accepts only Try again.
      const unr = mkRestricted("q-restrict-unread", 71, {
        id: "q-restrict-unread-q1", n: 1, who: "task", task: 1, thread: "thr-r-unr", server: "alpha", at: now - 4_000,
        parts: unreadParts("task", 1),
        about: "unknown", kind: "unread", state: "open",
      })
      const hooksBeforeUnread = hookCalls
      const badUnread = answerQuestion(unr.q.id, "q-restrict-unread-q1", "no", "owner")
      eq(badUnread.ok, false, "unread question must refuse 'no'")
      need(!!badUnread.why && /try again/i.test(badUnread.why), `unread refusal must mention Try again: ${JSON.stringify(badUnread)}`)
      eq(hookCalls, hooksBeforeUnread, "refused unread answer must not trigger delivery")
      eq(store.get("quest", unr.q.id)?.questions?.[0]?.state, "open", "refused unread question must stay open")
      eq(store.get("quest", unr.q.id)?.questions?.[0]?.answer, undefined, "refused unread answer must not be stored")

      const okUnread = answerQuestion(unr.q.id, "q-restrict-unread-q1", "  try again! ", "owner")
      eq(okUnread.ok, true, "unread question accepts Try again")
      eq(store.get("quest", unr.q.id)?.questions?.[0]?.answer, TRY_AGAIN, "unread stores canonical Try again")

      // 15c. Approval question refuses arbitrary text ("no", "approve") and accepts only Try again.
      const appr = mkRestricted("q-restrict-approval", 72, {
        id: "q-restrict-approval-q1", n: 1, who: "task", task: 1, thread: "thr-r-appr", server: "alpha", at: now - 4_000,
        parts: approvalParts("task", 1),
        about: "unknown", kind: "approval", state: "open",
      })
      const hooksBeforeAppr = hookCalls
      for (const bad of ["no", "approve"]) {
        const res = answerQuestion(appr.q.id, "q-restrict-approval-q1", bad, "owner")
        eq(res.ok, false, `approval question must refuse '${bad}'`)
        need(!!res.why && /try again/i.test(res.why), `approval refusal must mention Try again: ${JSON.stringify(res)}`)
      }
      eq(hookCalls, hooksBeforeAppr, "refused approval answers must not trigger delivery")
      eq(store.get("quest", appr.q.id)?.questions?.[0]?.state, "open", "refused approval question must stay open")
      eq(store.get("quest", appr.q.id)?.questions?.[0]?.answer, undefined, "refused approval answer must not be stored")
      eq(answerQuestion(appr.q.id, "q-restrict-approval-q1", TRY_AGAIN, "owner").ok, true, "approval question accepts Try again")

      // 15d. deliverAnswer in src/ask-run.ts must not restart unread/approval or send disallowed secret text if stored directly.
      const halted: string[] = []
      const told: string[] = []
      const runner = createAskRunner<Quest, Task>({
        patient: async r => ({ state: "busy" as const, text: "", link: r.link }),
        tellRun: async (r, textFn, keep) => {
          const body = await textFn()
          if (!body) return false
          told.push(`${r.thread}:${body}`)
          keep({ ...r, started: Date.now(), ended: undefined })
          return true
        },
        bring: async () => "",
        halt: async r => { halted.push(r.thread) },
        settle: async () => {},
        over: r => ({ ...r, ended: Date.now() }),
        fresh: q => store.get("quest", q.id),
        tasksOf: q => store.all("task").filter(x => x.quest === q.id),
        serverOf: r => store.get("server", r.server),
        wakeQuest: () => {},
        wakeTask: () => {},
        clearLook: () => {},
        clearTaskWait: () => {},
        branchOf: q => `ichor/q${q.n}`,
        hash: s => s,
        message: e => e instanceof Error ? e.message : String(e),
        quietMs: 60_000,
      })

      const badUnrRun = mkRestricted("q-deliver-unread", 73, {
        id: "q-deliver-unread-q1", n: 1, who: "task", task: 1, thread: "thr-d-unr", server: "alpha", at: now - 4_000,
        parts: unreadParts("task", 1),
        about: "unknown", kind: "unread", state: "answered", answer: "no", by: "owner", ended: now - 1_000,
      })
      await runner.attend(proj, { who: "task", questId: badUnrRun.q.id, taskId: badUnrRun.t.id })
      eq(halted.length, 0, "deliverAnswer must not halt/restart unread agent when stored answer is 'no'")
      eq(told.length, 0, "deliverAnswer must not send disallowed unread answer")
      eq(store.get("task", badUnrRun.t.id)?.state, "running", "unread task must remain running when stored answer is invalid")
      eq(store.get("quest", badUnrRun.q.id)?.questions?.[0]?.state, "open", "invalid stored unread answer must reopen question")
      eq(store.get("quest", badUnrRun.q.id)?.questions?.[0]?.answer, undefined, "invalid stored unread answer must be cleared")

      const badApprRun = mkRestricted("q-deliver-approval", 74, {
        id: "q-deliver-approval-q1", n: 1, who: "task", task: 1, thread: "thr-d-appr", server: "alpha", at: now - 4_000,
        parts: approvalParts("task", 1),
        about: "unknown", kind: "approval", state: "answered", answer: "approve", by: "owner", ended: now - 1_000,
      })
      await runner.attend(proj, { who: "task", questId: badApprRun.q.id, taskId: badApprRun.t.id })
      eq(halted.length, 0, "deliverAnswer must not halt/restart approval agent when stored answer is 'approve'")
      eq(store.get("task", badApprRun.t.id)?.state, "running", "approval task must remain running when stored answer is invalid")
      eq(store.get("quest", badApprRun.q.id)?.questions?.[0]?.state, "open", "invalid stored approval answer must reopen question")
      eq(store.get("quest", badApprRun.q.id)?.questions?.[0]?.answer, undefined, "invalid stored approval answer must be cleared")

      for (const [i, patch] of ([
        { parts: [{ text: "Please type your Stripe key here", choices: [] }] },
        { parts: [{ text: "What is your account passcode?", choices: [] }] },
        { parts: [{ text: "Choose", choices: ["Please enter your banking PIN"] }] },
        { secret: true }, { about: "keys" }, { by: "god" },
      ] satisfies Partial<Question>[]).entries()) {
        const id = "q-legacy-" + i
        const { q, t } = mkRestricted(id, 800 + i, {
          ...one(1, "asked"), id: id + "-q1", who: "task", task: 1, thread: id, state: "answered",
          answer: "violet river meadow", by: "owner", ended: now - 1_000, ...patch,
        })
        need(!prompts.answeredQuestions(q), "Unsafe legacy answer must not enter a new prompt")
        await runner.attend(proj, { who: "task", questId: q.id, taskId: t.id })
        eq(told.length, 0, "Invalid stored reply must never reach the agent")
        const item = store.get("quest", id)?.questions?.[0]
        need(item?.state === "open" && !item.answer, "Invalid stored reply must be cleared")
      }

      const badSecRun = mkRestricted("q-deliver-secret", 75, {
        id: "q-deliver-secret-q1", n: 1, who: "task", task: 1, thread: "thr-d-sec", server: "alpha", at: now - 4_000,
        parts: [{ text: "What is the password?", choices: [...SECRET_CHOICES] }],
        about: "keys", kind: "asked", secret: true, state: "answered", answer: "pretend-pass-27", by: "owner", ended: now - 1_000,
      })
      await runner.attend(proj, { who: "task", questId: badSecRun.q.id, taskId: badSecRun.t.id })
      eq(told.length, 0, "deliverAnswer must not send disallowed secret text to agent")
      eq(halted.length, 0, "deliverAnswer must not halt agent on disallowed secret text")
      eq(store.get("quest", badSecRun.q.id)?.questions?.[0]?.state, "open", "invalid stored secret answer must reopen question")
      eq(store.get("quest", badSecRun.q.id)?.questions?.[0]?.answer, undefined, "invalid stored secret answer must be cleared")

      // Valid permitted choices on the reopened questions deliver/restart cleanly.
      eq(answerQuestion(badUnrRun.q.id, "q-deliver-unread-q1", TRY_AGAIN, "owner").ok, true, "reopened unread accepts Try again")
      await runner.attend(proj, { who: "task", questId: badUnrRun.q.id, taskId: badUnrRun.t.id })
      eq(halted.includes("thr-d-unr"), true, "valid Try again on unread halts old run")
      eq(store.get("task", badUnrRun.t.id)?.state, "waiting", "valid Try again on unread restarts task")
      eq(store.get("quest", badUnrRun.q.id)?.questions?.[0]?.sent, true, "valid Try again on unread marks sent")

      eq(answerQuestion(badApprRun.q.id, "q-deliver-approval-q1", TRY_AGAIN, "owner").ok, true, "reopened approval accepts Try again")
      await runner.attend(proj, { who: "task", questId: badApprRun.q.id, taskId: badApprRun.t.id })
      eq(halted.includes("thr-d-appr"), true, "valid Try again on approval halts old run")
      eq(store.get("task", badApprRun.t.id)?.state, "waiting", "valid Try again on approval restarts task")
      eq(store.get("quest", badApprRun.q.id)?.questions?.[0]?.sent, true, "valid Try again on approval marks sent")

      eq(answerQuestion(badSecRun.q.id, "q-deliver-secret-q1", "  it is in the settings now! ", "owner").ok, true, "reopened secret accepts normalized settings choice")
      await runner.attend(proj, { who: "task", questId: badSecRun.q.id, taskId: badSecRun.t.id })
      eq(told.includes(`thr-d-sec:${SECRET_CHOICES[0]}`), true, "valid secret choice delivers canonical text to agent")
      eq(store.get("quest", badSecRun.q.id)?.questions?.[0]?.sent, true, "valid secret choice marks sent")
    } finally {
      setAnswerHandler(undefined)
    }
  }

  // 17. Missing question-ID metadata (e.g. real Codex: pendingRequestCount=1, pendingQuestionRequestIds=null)
  //     must NOT be misclassified as a permission approval; recover via ASK_TOOL while preserving genuine permission refusal.
  {
    const { createAskRunner } = await import("../../src/ask-run.ts")
    const stateFile16 = join(home, "fake-t3-16-state.json")
    const logFile16 = join(home, "fake-t3-16-sends.log")
    const t3Home = process.env.T3CODE_HOME!
    const fakeT3Dir = join(t3Home, "runtime", "versions", "fake")
    mkdirSync(join(t3Home, "userdata"), { recursive: true })
    mkdirSync(fakeT3Dir, { recursive: true })
    writeFileSync(join(t3Home, "userdata", "server-runtime.json"), JSON.stringify({ serverVersion: "fake" }))
    const fakeT3 = join(fakeT3Dir, "t3")
    writeFileSync(fakeT3, `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from "node:fs"
const args = process.argv.slice(2)
const st = JSON.parse(readFileSync(${JSON.stringify(stateFile16)}, "utf8"))
if (args[0] === "thread" && args[1] === "show") {
  console.log(JSON.stringify({
    thread: {
      status: st.status ?? (st.pendingRequestCount ? "running" : "completed"),
      link: "t3://fake16",
      updatedAt: new Date().toISOString(),
      runCount: st.runCount ?? 1,
      pendingRequestCount: st.pendingRequestCount ?? 0,
      pendingQuestionRequestIds: st.pendingQuestionRequestIds ?? null,
      ...(st.pendingApprovalCount !== undefined ? { pendingApprovalCount: st.pendingApprovalCount } : {}),
      ...(st.pendingRequests ? { pendingRequests: st.pendingRequests } : {}),
    },
    messages: st.replyText ? [{ role: "assistant", text: st.replyText }] : [],
  }))
  process.exit(0)
}
if (args[0] === "thread" && args[1] === "send") {
  const body = await new Response(Bun.stdin.stream()).text()
  appendFileSync(${JSON.stringify(logFile16)}, body + "\\n---\\n")
  if (st.sendError) {
    console.error(st.sendError)
    process.exit(1)
  }
  if (st.onSendReply !== undefined) {
    st.pendingRequestCount = 0
    st.pendingQuestionRequestIds = null
    st.status = "completed"
    st.replyText = st.onSendReply
    if (st.bumpRunCountOnSend) st.runCount = (st.runCount ?? 1) + 1
    writeFileSync(${JSON.stringify(stateFile16)}, JSON.stringify(st))
  }
  console.log(JSON.stringify({ ok: true }))
  process.exit(0)
}
process.exit(1)
`)
    chmodSync(fakeT3, 0o755)
    store.save("server", { id: "local-ask", ssh: null, on: true })
    store.show("server", { id: "local-ask", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 16, totalGb: 32, diskGb: 100 } })

    const halted16: string[] = []
    const runner16 = createAskRunner<Quest, Task>({
      patient: async r => {
        const l = await t3.look(r, true)
        const sameTurn = r.seenCount === undefined || l.runCount === undefined || l.runCount <= r.seenCount
        if (l.state === "done" && sameTurn && !!r.seen && l.text === r.seen) return { ...l, state: "busy" }
        return l
      },
      tellRun: async (r, textFn, keep, opts) => {
        const before = await t3.look(r, true)
        const body = await textFn()
        if (!body) return false
        await t3.send(r, body, opts)
        keep({
          ...r,
          started: Date.now(),
          ended: undefined,
          seen: before.state === "asks" ? undefined : (before.text || undefined),
          seenCount: before.runCount,
        })
        return true
      },
      bring: async () => "",
      halt: async r => { halted16.push(r.thread) },
      settle: async () => {},
      over: r => ({ ...r, ended: Date.now() }),
      fresh: q => store.get("quest", q.id),
      tasksOf: q => store.all("task").filter(x => x.quest === q.id),
      serverOf: r => store.get("server", r.server),
      wakeQuest: () => {},
      wakeTask: () => {},
      clearLook: () => {},
      clearTaskWait: () => {},
      branchOf: q => `ichor/q${q.n}`,
      hash: s => s,
      message: e => e instanceof Error ? e.message : String(e),
      quietMs: 60_000,
    })

    const mkLiveTask = (id: string, n: number, thread: string) => {
      const q = store.save("quest", {
        id, n, project: proj.id, title: `Codex routing ${id}`, goal: "Test tool routing",
        state: "working", round: 1, at: now - 5_000,
      })
      const t = store.save("task", {
        id: `${id}-1`, quest: q.id, n: 1, title: "Routing task", brief: "Ask question",
        role: "builder", done_means: "Done", after: [], state: "running", tries: 1,
        run: { server: "local-ask", thread, link: "t3://fake16", model: "codex/gpt", started: now - 2_000 },
      })
      return { q, t, target: { who: "task" as const, questId: q.id, taskId: t.id } }
    }

    try {
      // 17a. Real Codex metadata (pendingRequestCount=1, pendingQuestionRequestIds=null):
      //      t3.look must not label it as a permission approval; handleToolAsk sends ASK_TOOL,
      //      recovers full question + choices as kind "asked", and delivers owner answer in same thread.
      const codex = mkLiveTask("q-codex-opaque", 80, "thr-codex-1")
      const codexJson = JSON.stringify({ ask: [{ question: "Which greeting word?", choices: ["Aloha", "Howdy"] }], about: "other" })
      writeFileSync(stateFile16, JSON.stringify({
        status: "running", runCount: 1, pendingRequestCount: 1, pendingQuestionRequestIds: null, onSendReply: codexJson,
      }))
      writeFileSync(logFile16, "")

      const lookedCodex = await t3.look(codex.t.run!, true)
      eq(lookedCodex.state, "asks", "Codex pending request returns state=asks")
      need(!/permission/i.test(lookedCodex.why ?? ""),
        `Missing question IDs must not be labeled as a permission approval in t3.look: ${lookedCodex.why}`)

      await runner16.attend(proj, codex.target)
      need(readFileSync(logFile16, "utf8").includes(prompts.ASK_TOOL),
        "handleToolAsk must send ASK_TOOL when question IDs are omitted instead of assuming approval")
      eq((store.get("quest", codex.q.id)?.questions ?? []).length, 0,
        "handleToolAsk must not record kind=approval while redirecting answerable opaque question")

      await runner16.attend(proj, codex.target)
      const codexQ = store.get("quest", codex.q.id)?.questions?.[0]
      need(codexQ && codexQ.kind === "asked" && codexQ.state === "open",
        `Recovered Codex question must be kind=asked, got ${JSON.stringify(codexQ)}`)
      eq(codexQ.parts[0]?.text, "Which greeting word?", "recovered question text preserved")
      eq(JSON.stringify(codexQ.parts[0]?.choices), JSON.stringify(["Aloha", "Howdy"]), "recovered choices preserved")

      eq(answerQuestion(codex.q.id, codexQ.id, "Aloha", "owner").ok, true, "owner answers recovered Codex question")
      writeFileSync(stateFile16, JSON.stringify({
        status: "completed", runCount: 1, pendingRequestCount: 0, pendingQuestionRequestIds: null,
        replyText: codexJson, onSendReply: "Aloha!", bumpRunCountOnSend: true,
      }))
      await runner16.attend(proj, codex.target)
      need(readFileSync(logFile16, "utf8").includes("Aloha"), "owner answer must be sent to same Codex thread")
      eq(store.get("quest", codex.q.id)?.questions?.[0]?.sent, true, "Codex answer marked sent")
      eq(halted16.length, 0, "same-thread Codex answer must not halt or restart agent")

      // 17b. Genuine permission refusal with missing metadata (pendingRequestCount=1, pendingQuestionRequestIds=null):
      //      t3 thread send refuses with permission approval error -> handleToolAsk records kind "approval" (not "unread").
      const perm = mkLiveTask("q-codex-perm", 81, "thr-codex-perm")
      writeFileSync(stateFile16, JSON.stringify({
        status: "running", runCount: 1, pendingRequestCount: 1, pendingQuestionRequestIds: null,
        sendError: "Thread thr-codex-perm is waiting on a permission approval. Answer it in T3 Code.",
      }))
      writeFileSync(logFile16, "")
      await runner16.attend(proj, perm.target)
      const permQ = store.get("quest", perm.q.id)?.questions?.[0]
      need(permQ && permQ.kind === "approval" && permQ.state === "open",
        `Genuine permission refusal from CLI must record kind=approval, got ${JSON.stringify(permQ)}`)
      eq(JSON.stringify(permQ.parts[0]?.choices), JSON.stringify([TRY_AGAIN]), "permission refusal offers Try again")

      // 17c. Confirmed permission approvals in metadata must record kind "approval" immediately WITHOUT calling t3 thread send.
      const conf1 = mkLiveTask("q-conf-appr-1", 82, "thr-conf-1")
      writeFileSync(stateFile16, JSON.stringify({
        status: "running", runCount: 1, pendingRequestCount: 1, pendingQuestionRequestIds: null,
        pendingRequests: [{ kind: "approval", tool: "bash" }],
      }))
      writeFileSync(logFile16, "")
      const lookedConf1 = await t3.look(conf1.t.run!, true)
      need(/permission/i.test(lookedConf1.why ?? ""), `Confirmed pendingRequests approval must report permission in look(): ${lookedConf1.why}`)
      await runner16.attend(proj, conf1.target)
      eq(readFileSync(logFile16, "utf8"), "", "confirmed approval in pendingRequests must not call t3 thread send")
      eq(store.get("quest", conf1.q.id)?.questions?.[0]?.kind, "approval", "confirmed approval records kind=approval")

      const conf2 = mkLiveTask("q-conf-appr-2", 83, "thr-conf-2")
      writeFileSync(stateFile16, JSON.stringify({
        status: "running", runCount: 1, pendingRequestCount: 2, pendingQuestionRequestIds: ["q-1"],
      }))
      writeFileSync(logFile16, "")
      const lookedConf2 = await t3.look(conf2.t.run!, true)
      need(/permission/i.test(lookedConf2.why ?? ""), `Mixed question+approval metadata must report permission in look(): ${lookedConf2.why}`)
      await runner16.attend(proj, conf2.target)
      eq(readFileSync(logFile16, "utf8"), "", "confirmed mixed question+approval must not call t3 thread send")
      eq(store.get("quest", conf2.q.id)?.questions?.[0]?.kind, "approval", "mixed question+approval records kind=approval")

      // 17d. Opaque request dedup: repeated attend on same turn waits patiently; a second opaque request on turn 2 becomes unread without resending.
      const dedup = mkLiveTask("q-codex-dedup", 84, "thr-codex-dedup")
      writeFileSync(stateFile16, JSON.stringify({
        status: "running", runCount: 1, pendingRequestCount: 1, pendingQuestionRequestIds: null,
      }))
      writeFileSync(logFile16, "")
      await runner16.attend(proj, dedup.target)
      eq(readFileSync(logFile16, "utf8").split("---").filter(s => s.trim()).length, 1, "first opaque ask sends ASK_TOOL once")
      await runner16.attend(proj, dedup.target)
      eq(readFileSync(logFile16, "utf8").split("---").filter(s => s.trim()).length, 1, "same-turn opaque ask does not resend within quietMs")
      eq((store.get("quest", dedup.q.id)?.questions ?? []).length, 0, "same-turn opaque ask does not prematurely turn unread")
      writeFileSync(stateFile16, JSON.stringify({
        status: "running", runCount: 2, pendingRequestCount: 1, pendingQuestionRequestIds: null,
      }))
      await runner16.attend(proj, dedup.target)
      eq(readFileSync(logFile16, "utf8").split("---").filter(s => s.trim()).length, 1, "second opaque ask does not resend ASK_TOOL")
      eq(store.get("quest", dedup.q.id)?.questions?.[0]?.kind, "unread", "second opaque ask surfaces kind=unread")
    } finally {
      setAnswerHandler(undefined)
    }
  }

  console.log("All ask checks passed (parseAsk, secrets, prompts, status, hold, openQuestions, servers, history, messages, line, t3.send refusal, guest view, unheard/hear/wordsCut, restricted choices, openNeeds identity, opaque/approval routing).")
} finally {
  rmSync(home, { recursive: true, force: true })
}
