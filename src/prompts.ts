/** What the agents are told. Short on purpose: they are good models. */
import { allowedFor } from "./models.ts"
import type { AbilityKey, Project, Quest, Task } from "./types.ts"

const json = (shape: string) => `End your last message with one JSON block in \`\`\`json fences, exactly this shape, and nothing after it:\n${shape}`
const part = (head: string, text: string | undefined) => text ? `\n${head}\n${text}\n` : ""
const bullets = (list: string[] | undefined) => list?.map(x => `- ${x}`).join("\n").slice(-30_000)

export const GOD_LIMIT = 400
export const ABILITIES_LIMIT = 700
export const FOLDER_LIMIT = 1_500
export const READ_LIMIT = 20_000

/** The fixed part of the God's prompt. Kept within GOD_LIMIT characters. */
export const GOD = `God of this workspace; never edit code. End each open note: quest, steer, answer, or dropped (why). Clear wish -> quest now; several -> several. Unsure -> ask (answer, asks:true). Brief reply in user's language; don't repeat plans. End with \`\`\`json:
{"reply":"","asks":false,"notes":[{"id":"","became":"quest|steer|answer|dropped","quest":0,"why":""}],"quests":[{"title":"","goal":"","notes":[""]}]}`

/** One short line per ability, sent on the first turn whenever possible in workspace state (never by word lists or guesses), and never repeated on later turns. Together <= ABILITIES_LIMIT. */
export const ABILITIES: Record<AbilityKey, string> = {
  steer: `- steer: "steer":[{"quest":N,"do":"add|pause|resume|stop","text":""}] (note "steer", quest:N).`,
  leader: `- leader: add "leader":"Name" in quests[] when a Leader is named.`,
  tell: `- tell: "tell":[{"god":"Name","text":""}] for another God (note "answer").`,
  routines: `- routines: "routines":[{"when":"English","text":""}] for repeating wishes only (note "answer").`,
  remember: `- remember: "remember":["fact"] for plain lasting facts (note "answer").`,
  folder: `- folder: "save":[{"file":"","why":""}+"add"|"text"|"old"+"new"] (how-to, not facts; say path), "read":["path|dir"]. Paths: skills/<k>/SKILL.md (--- name: <k>, description ---), god/INSTRUCTIONS.md, god/<ws>/INSTRUCTIONS.md.`,
  room: `- room: Guests read here; say nothing from owner's chat or folder.`,
}

export const ABILITIES_ORDER: readonly AbilityKey[] = ["steer", "leader", "tell", "routines", "remember", "folder", "room"]

export const abilitiesText = (keys: readonly AbilityKey[]) => keys.map(k => ABILITIES[k]).join("\n")

const FOLDER_HEAD = "\nInstructions from the folder:\n"
const FOLDER_BODY_LIMIT = FOLDER_LIMIT - FOLDER_HEAD.length - 1

function cutAtLine(text: string, max: number, note: string): string {
  if (text.length <= max) return text
  const avail = max - note.length - 1
  if (avail <= 0) return note.slice(0, max)
  const lines = text.split("\n")
  let out = ""
  for (const l of lines) {
    const next = out ? `${out}\n${l}` : l
    if (next.length > avail) break
    out = next
  }
  if (out) return `${out}\n${note}`
  const head = text.slice(0, avail)
  const sp = head.lastIndexOf(" ")
  const trimmed = (sp > avail * 0.5 ? head.slice(0, sp) : head).trimEnd()
  return trimmed ? `${trimmed}\n${note}` : note.slice(0, max)
}

export type FolderInput = {
  folder?: string
  general?: string
  workspace?: string
  skills: { name: string; path: string; description: string }[]
}

/** Formats general instructions, workspace instructions and skill summaries so the whole section fits in FOLDER_LIMIT (1,500) chars. */
export function formatFolder(x: FolderInput): string {
  const blocks: { label: string; path: string; body: string }[] = []
  const gen = x.general?.trim()
  if (gen) blocks.push({ label: "god/INSTRUCTIONS.md", path: "god/INSTRUCTIONS.md", body: gen })
  const ws = x.workspace?.trim()
  if (ws && x.folder) {
    const p = `god/${x.folder}/INSTRUCTIONS.md`
    blocks.push({ label: p, path: p, body: ws })
  }
  if (x.skills.length) {
    const list = x.skills.map(s => `- ${s.name}: ${s.description.replace(/\s+/g, " ").trim()}`).join("\n")
    blocks.push({ label: "Skills (read skills/<name>/SKILL.md)", path: "skills", body: list })
  }
  if (!blocks.length) return ""

  const full = blocks.map(b => `[${b.label}]\n${b.body}`)
  const joined = full.join("\n\n")
  if (joined.length <= FOLDER_BODY_LIMIT) return joined

  // Water-fill budget across blocks so small files are never starved by one huge file.
  const sepTotal = 2 * (blocks.length - 1)
  let rem = FOLDER_BODY_LIMIT - sepTotal
  const alloc = new Array<number>(blocks.length).fill(0)
  const order = blocks.map((_, i) => i).sort((a, b) => full[a]!.length - full[b]!.length)
  for (let idx = 0; idx < order.length; idx++) {
    const i = order[idx]!
    const left = order.length - idx
    const share = Math.floor(rem / left)
    const take = Math.min(full[i]!.length, share)
    alloc[i] = take
    rem -= take
  }

  const out = blocks.map((b, i) => {
    const limit = alloc[i]!
    const prefix = `[${b.label}]\n`
    const note = `…(cut; read ${b.path})`
    if (full[i]!.length <= limit) return full[i]!
    const bodyLimit = limit - prefix.length
    if (bodyLimit >= note.length) return prefix + cutAtLine(b.body, bodyLimit, note)
    return note.slice(0, Math.max(0, limit))
  })
  const res = out.join("\n\n")
  return res.length <= FOLDER_BODY_LIMIT ? res : res.slice(0, FOLDER_BODY_LIMIT)
}

export type GodState = {
  name: string; url: string; branch: string
  folder?: string
  abilities?: AbilityKey[]
  instructions?: string
  notes: string[]; quests: string[]; memory: string[]; routing?: string; leaders: string[]; gods: string[]; routines?: string[]
  /** Set when the turn is read by other people too. */
  room?: string
  /** Set when this turn may not save to the God's folder, with the plain reason. */
  noSave?: string
  files?: string
}

export type GodDelta = {
  abilities?: AbilityKey[]
  instructions?: string
  quests?: string[]
  memory?: string[]
  routines?: string[]
  routing?: string
  leaders?: string[]
  gods?: string[]
  room?: string
  noSave?: string
  notes: string[]
  files?: string
}

export const god = (x: GodState, chat: string[]) => `${GOD}

Workspace "${x.name}" (${x.url}, main branch ${x.branch}${!x.room && x.folder ? `, folder ${x.folder}` : ""}).${x.room ? `\nRoom: "${x.room}".` : ""}${part("Abilities:", x.abilities?.length ? abilitiesText(x.abilities) : undefined)}${!x.room ? part("Instructions from the folder:", x.instructions) : ""}${part("The chat so far:", chat.join("\n"))}${part("Quests:", x.quests.join("\n") || "none")}${!x.room ? part("What you remember:", bullets(x.memory)) : ""}${!x.room ? part("Routines:", bullets(x.routines)) : ""}${!x.room ? part("The owner about models:", x.routing) : ""}${part("Your Leaders:", x.leaders.join(", "))}${part("Other Gods:", x.gods.join(", "))}${x.noSave ? `\n${x.noSave}\n` : ""}${part("Open notes (handle every one):", x.notes.join("\n"))}${part("Files sent with the notes:", x.files)}`

export const godOn = (x: GodDelta) => `New notes. Same rules and \`\`\`json block as before.
${x.room ? `\nRoom renamed to "${x.room}".\n` : ""}${part("Abilities:", x.abilities?.length ? abilitiesText(x.abilities) : undefined)}${part("Instructions from the folder:", x.instructions)}${part("Changed quests:", x.quests?.join("\n"))}${part("Memory changes:", bullets(x.memory))}${part("Routine changes:", bullets(x.routines))}${part("The owner about models:", x.routing)}${part("Leader changes:", bullets(x.leaders))}${part("Other Gods changes:", bullets(x.gods))}${x.noSave ? `\n${x.noSave}\n` : ""}${part("Open notes (handle every one):", x.notes.join("\n"))}${part("Files sent with the notes:", x.files)}`

export const godRead = (
  contents: string,
  notes: string[],
  last = false,
  noSave?: string,
  opts?: { done?: string; refused?: { path: string; error: string }[] },
) => {
  const refBlock = opts?.refused?.length
    ? `\nNot saved:\n${opts.refused.map(r => `- ${r.path || "(missing path)"}: ${r.error}`).join("\n")}\n`
    : ""
  return `Requested files from the folder.${last ? " This is your last read for these notes; now answer and close every open note." : " Handle the open notes now, or request one more read if needed."} Same \`\`\`json block as before.
${part("Already done (do not repeat these):", opts?.done)}${refBlock}${part("Folder contents:", contents)}${noSave ? `\n${noSave}\n` : ""}${part("Open notes (handle every one):", notes.join("\n"))}`
}

export const godReadRefused = (
  why: string,
  notes: string[],
  noSave?: string,
  opts?: { done?: string; refused?: { path: string; error: string }[]; usedUp?: boolean },
) => {
  const head = opts?.usedUp
    ? `No more folder reads are left for these notes (${why}). Answer from what you already have and close every open note. Same \`\`\`json block as before.`
    : `You cannot read the folder in this turn (${why}). Answer from what you already have and close every open note. Same \`\`\`json block as before.`
  const refBlock = opts?.refused?.length
    ? `\nNot saved:\n${opts.refused.map(r => `- ${r.path || "(missing path)"}: ${r.error}`).join("\n")}\n`
    : ""
  return `${head}
${part("Already done (do not repeat these):", opts?.done)}${refBlock}${noSave ? `\n${noSave}\n` : ""}${part("Open notes (handle every one):", notes.join("\n"))}`
}

export const godSaveRefused = (
  refusals: { path: string; error: string }[],
  notes: string[],
  folder?: string,
  opts?: { forbidden?: boolean; secret?: boolean; fixable?: boolean; canRemember?: boolean; done?: string },
) => {
  if (opts?.forbidden) {
    const why = refusals.map(r => r.error).filter(Boolean).join("; ")
    return `Your save was refused (${why}).
${part("Already done (do not repeat these):", opts.done)}Do not include "save". Give your honest answer without claiming anything was saved and without posting a quest to save a file or skill${opts.canRemember ? '; plain lasting facts still go into "remember"' : ""}, and close every open note. Same \`\`\`json block as before.
${part("Open notes (handle every one):", notes.join("\n"))}`
  }
  const pathsLine = opts?.fixable === false
    ? ""
    : `Valid paths: "skills/<k>/SKILL.md" (YAML front matter --- name: <k> and description ---), "god/INSTRUCTIONS.md", "god/${folder || "<ws>"}/INSTRUCTIONS.md". If you move a refused path to a valid one, add "replaces":"<old path>" in that save entry. `
  const guide = opts?.secret
    ? `${pathsLine}Never save secrets or keys. Answer any other part of the note honestly without claiming the refused item was saved and without repeating any key, and close every open note. Same \`\`\`json block as before.`
    : `${pathsLine}Never save secrets. Fix only what was not saved or reply without claiming it was saved, and close every open note. Same \`\`\`json block as before.`
  return `Your save was refused:
${refusals.map(r => `- ${r.path || "(missing path)"}: ${r.error}`).join("\n")}
${part("Already done (do not repeat these):", opts?.done)}${guide}
${part("Open notes (handle every one):", notes.join("\n"))}`
}

export const godAnswerOnly = (
  refusals: { path: string; error: string }[],
  notes: string[],
  opts?: { done?: string },
) => `No more folder saves are allowed for these notes. These saves were refused:
${refusals.map(r => r.path ? `- ${r.path}: ${r.error}` : `- ${r.error}`).join("\n")}
${part("Already done (do not repeat these):", opts?.done)}Do not include "save". Give only your honest answer to any remaining question or part of the note without claiming the refused items were saved, and close every open note. Same \`\`\`json block as before.
${part("Open notes (handle every one):", notes.join("\n"))}`

const modelGuide = (p: Project) => {
  const partyModels = allowedFor(p, "party"), judgeModels = allowedFor(p, "judge")
  return p.routing?.trim() || partyModels.length > 1 || judgeModels.length > 1
    ? `Party (scout, builder, tester): ${partyModels.join(", ") || "none"}\nJudge: ${judgeModels.join(", ") || "none"}\nThe owner's text about models decides which to name. Leave "model" or "judge" empty to use the usual model of that tier.`
    : undefined
}

const PLAN_JSON = `{"summary":"the plan in one or two sentences","field":"","hard":1,"tasks":[{"n":1,"title":"short","plain":"what it is for, one plain sentence","brief":"complete","role":"builder","model":"","done_means":"","files":[],"after":[]}],"tests":["how it is tested"],"judge":"","risks":[],"assumed":[],"ask":false,"tavern":[],"helped":[]}`

export const leader = (p: Project, q: Quest, x: { brief: string; tavern: string; files: string; remembered?: string }) =>
  `You are the Leader of quest ${q.n} of the project "${p.name}" (main branch ${p.branch}). Plan it, do not build it. Read the repository first. You yourself change and push nothing; your builders commit and push.

${x.brief}

Quest: ${q.title}
${q.goal}
${part("The person's own words:", bullets(q.words))}${part("What the God remembers (check before you rely on it; the request of today counts more):", x.remembered)}${part("New in the tavern, where the Leaders talk:", x.tavern)}${part("The owner about which model does what:", p.routing)}${part("Allowed models:", modelGuide(p))}${part("Files sent with it:", x.files)}
Cut the quest into as few tasks as make sense, and let them run side by side where they touch different files. A small quest is one task. Each task goes to one agent on some server, in a fresh checkout: its brief must say everything it needs.
Ichor runs tasks with a shared file one after the other, so name every file a task changes; small tasks on the same file are better as one task.
"role": "scout" looks and reports and changes nothing, "builder" changes code, "tester" tests what others built. You need no judge: an independent one checks the whole at the end.
"plain": what the task is for, one sentence for somebody who knows no code, in the language of the person's words.
"done_means": how a check shows that the task is done, from the repository and commands alone — never from a picture, a server or the long trial. "after": the numbers of the tasks whose result it needs. "files": what it will change. "hard": 1 (trivial) to 5.
"ask": true only when a person should see the plan first: it deletes data or a feature that was not named, costs a lot, or you had to guess something important.
"field": your lasting field of work in one or two words, such as Quest page or Notifications, not a word of this quest's title; keep the present one when it is still right.
"tavern": only what another Leader needs to know, usually nothing. "helped": the (tag) of each note or skill above that helped you.

${json(PLAN_JSON)}`

export const replan = (p: Project, q: Quest, x: {
  brief: string; tavern: string; files: string; remembered?: string; questBranch: string
  done: Task[]; failed: Task[]; left: Task[]; startAt: number
}) => {
  const doneText = x.done.map(t => `${t.n}. ${t.title}${t.summary ? `: ${t.summary}` : ""}`).join("\n")
  const failedText = x.failed.map(t => {
    const reasons = t.tried?.length ? t.tried : t.why ? [t.why] : ["failed"]
    const branch = t.run?.branch ? ` (branch origin/${t.run.branch})` : ""
    const brief = t.brief ? `: ${t.brief}` : ""
    const doneMeans = t.done_means ? ` (Done means: ${t.done_means})` : ""
    return `${t.n}. ${t.title}${branch}${brief}${doneMeans}\n${reasons.map((r, i) => `   - try ${i + 1}: ${r}`).join("\n")}`
  }).join("\n") || q.replanned
  const leftText = x.left.map(t => `${t.n}. ${t.title}: ${t.brief}${t.done_means ? ` (Done means: ${t.done_means})` : ""}`).join("\n")
  return `You are the Leader of quest ${q.n} of the project "${p.name}" (main branch ${p.branch}). An earlier plan ran into trouble; make a new plan for only what is left, by another way. You are on the quest branch origin/${x.questBranch}, which already holds the finished work. Read the repository first. You yourself change and push nothing; your builders commit and push.

${x.brief}

Quest: ${q.title}
${q.goal}
${part("The person's own words:", bullets(q.words))}${part("What the God remembers (check before you rely on it; the request of today counts more):", x.remembered)}${part("Finished tasks (already on the quest branch; keep their work and numbers):", doneText)}${part("What failed and why:", failedText)}${part("What was still left unfinished:", leftText)}${part("New in the tavern, where the Leaders talk:", x.tavern)}${part("The owner about which model does what:", p.routing)}${part("Allowed models:", modelGuide(p))}${part("Files sent with it:", x.files)}
Plan ONLY what is left, by another way that avoids what failed above. Do not redo finished tasks.
Ichor runs tasks with a shared file one after the other, so name every file a task changes; small tasks on the same file are better as one task.
Finished tasks stay with their numbers (${x.done.map(t => t.n).join(", ") || "none"}); you may name them in "after". Number the new tasks starting from ${x.startAt}.
"role": "scout" looks and reports and changes nothing, "builder" changes code, "tester" tests what others built. You need no judge: an independent one checks the whole at the end.
"plain": what the task is for, one sentence for somebody who knows no code, in the language of the person's words.
"done_means": how a check shows that the task is done, from the repository and commands alone — never from a picture, a server or the long trial. "after": the numbers of the tasks whose result it needs. "files": what it will change. "hard": 1 (trivial) to 5.
"ask": true only when a person should see the plan first: it deletes data or a feature that was not named, costs a lot, or you had to guess something important.
"field": your lasting field of work in one or two words, such as Quest page or Notifications, not a word of this quest's title; keep the present one when it is still right.
"tavern": only what another Leader needs to know, usually nothing. "helped": the (tag) of each note or skill above that helped you.

${json(PLAN_JSON)}`
}

export const party = (p: Project, q: Quest, t: Task, x: { base: string; branch: string; questBranch?: string; parked?: boolean; conflict?: string; afterQuests?: number[]; before: string[]; files: string; known?: string }) => {
  const questBranch = x.questBranch ?? x.base.replace(/^origin\//, "")
  const parked = x.parked
    ? `Unfinished work of an earlier try is already on this branch (${x.base}). Look at what is there, bring in origin/${questBranch} if it moved on, and go on from there.${x.conflict ? ` (Commits on origin/${x.conflict} conflicted with the parked work and were left out; inspect them if needed.)` : ""}`
    : undefined
  const changed = x.afterQuests?.length
    ? `${x.afterQuests.length === 1 ? `Quest ${x.afterQuests[0]}` : `Quests ${x.afterQuests.slice(0, -1).join(", ")} and ${x.afterQuests.at(-1)}`} changed the same files since this plan was made. Look at the code as it is now before changing it.`
    : undefined
  const shots = t.role === "scout" ? ""
    : `\nIf you changed something visible, you may save up to 3 pictures under $HOME/ichor/shots/ (never commit them) and name them in "shots" as {"file":"/absolute/path.png","what":"what it shows"}. Leave "shots" empty when nothing visible changed.`
  const shape = t.role === "scout"
    ? `{"done":true,"result":"one plain sentence of what is there now, at most 160 characters","summary":"what you did, or what stops you when done is false","checks":[{"what":"the command you ran or what you looked at","passed":true,"saw":"what came out"}]}`
    : `{"done":true,"result":"one plain sentence of what is there now, at most 160 characters","summary":"what you did, or what stops you when done is false","checks":[{"what":"the command you ran or what you looked at","passed":true,"saw":"what came out"}],"shots":[]}`
  return `Do task ${t.n} of quest ${q.n} in the project "${p.name}" as its ${t.role ?? "builder"}. You are on the branch ${x.branch}, made from ${x.base}.

Quest: ${q.title}
${q.goal}
${part("The person's own words, also what was added later:", bullets(q.words))}
Your task: ${t.title}
${t.brief}
Done means: ${t.done_means}
${part("Since this plan was made:", changed)}${part("What the tasks before found:", x.before.join("\n"))}${part("Known from earlier (check before you rely on it; the request of today counts more):", x.known)}${part("Files sent with the quest:", x.files)}${part("Unfinished work from an earlier try:", parked)}${part("The try before did not work:", t.why)}
${t.role === "scout" ? "Change nothing and push nothing: your summary is your result, so put everything others need into it."
    : `Do only this task, completely. Run the checks of the repository and look at the result as a user would. Then commit and run: git push -u origin HEAD:${x.branch}
Never push to another branch.`}${shots}

${json(shape)}`
}

export const repair = (p: Project, q: Quest, t: Task, x: {
  base: string; branch: string; questBranch: string
  parked?: boolean; conflict?: string
  added?: string[]; mediaFiles?: string
  merge?: { other?: string; ours: string }
}) => {
  const parked = x.parked
    ? `Unfinished work of an earlier try is already on this branch (${x.base}). Look at what is there, bring in origin/${x.questBranch} if it moved on, and go on from there.${x.conflict ? ` (Commits on origin/${x.conflict} conflicted with the parked work and were left out; inspect them if needed.)` : ""}`
    : undefined
  const wanted = x.merge
    ? `${x.merge.other ? `- The other change: ${x.merge.other}\n` : ""}- This quest: ${x.merge.ours}`
    : undefined
  const files = t.files?.slice(0, 40)
  const shape = `{"done":true,"result":"one plain sentence of what is there now, at most 160 characters","summary":"what you did, or what stops you when done is false","checks":[{"what":"the command you ran or what you looked at","passed":true,"saw":"what came out"}],"shots":[]}`
  return `Do repair task ${t.n} of quest ${q.n} (${q.title}) in the project "${p.name}". You are on the branch ${x.branch}, made from ${x.base} (quest branch origin/${x.questBranch}).

Task: ${t.title}
${t.brief}
Done means: ${t.done_means}
${part("Files:", bullets(files))}${part("What each side wanted:", wanted)}${part("Added by the person since this task was made:", bullets(x.added))}${part("Files sent with it:", x.mediaFiles)}${part("Unfinished work from an earlier try:", parked)}${part("The try before did not work:", t.why)}
Fix only what is listed above. Run the checks of the repository and look at the result as a user would. Then commit and run: git push -u origin HEAD:${x.branch}
Never push to another branch.
If you changed something visible, you may save up to 3 pictures under $HOME/ichor/shots/ (never commit them) and name them in "shots" as {"file":"/absolute/path.png","what":"what it shows"}. Leave "shots" empty when nothing visible changed.

${json(shape)}`
}

export const check = (p: Project, q: Quest, t: Task, x: { questBranch: string; checks: { what: string; saw: string }[] }) => `You check task ${t.n} of quest ${q.n} in the project "${p.name}". You wrote nothing of this. Change no code, commit nothing and push nothing.

Task ${t.n}: ${t.title}
${t.brief}
Done means: ${t.done_means}
${t.role === "repair" ? part("Files:", bullets(t.files?.slice(0, 40))) : ""}${part("Checks the builder named:", x.checks.map(c => `- ${c.what} -> ${c.saw}`).join("\n"))}
Judge only this task by its brief and "Done means". What belongs to another task is no fault.
Run the short checks of the repository and the task's own tests, and again those of the builder's checks that are short. Compare \`git diff origin/${x.questBranch}...HEAD\` with "Done means".
The long trial and measurements with real models are the Judge's: do not run them, and do not fail the task because of them.
Pictures are on the builder's server: never fail because one is missing on this machine.
Fail the task only for what you can show: a command with its output, or a line of the diff. Taste is no reason.

${json(`{"passed":true,"checks":[{"what":"the command you ran or what you looked at","passed":true,"saw":"what came out"}],"problems":["what failed, with the command output or diff line"]}`)}`

export const shortCheck = (p: Project, q: Quest, x: { commit: string; files: { shared: string[]; quest: string[]; main: string[] } }) => `You do a short check of quest ${q.n} (${q.title}) in the project "${p.name}" after a clean merge with origin/${p.branch} at commit ${x.commit}. The Judge already passed the quest before this merge. Change no code, commit nothing and push nothing.
${part("Files changed on both sides (read these first):", bullets(x.files.shared.slice(0, 40)))}${part("Files changed by this quest:", bullets(x.files.quest.slice(0, 40)))}${part(`Files changed on ${p.branch}:`, bullets(x.files.main.slice(0, 40)))}
Run the checks of the repository and read the files above (shared files first) to make sure both sides work together.
Fail only for what you can show: a command with its output, or a real break where the two sides meet.

${json(`{"passed":true,"checks":[{"what":"the command you ran or what you looked at","passed":true,"saw":"what came out"}],"problems":["what failed, with the command output or diff line"]}`)}`

export const redo = (why: string, branch: string, added?: string[], files = "") => `Another agent checked your work and found this:

${why}
${part("The person also added this meanwhile:", bullets(added))}${part("Files sent with it:", files)}
Fix it, run the checks again, commit and run: git push -u origin HEAD:${branch}
Never push to another branch. Then end with the same JSON block as asked before, covering your whole work.`

export const redoMerge = (questBranch: string, files: string[], branch: string, added?: string[], mediaFiles = "") => `Your branch does not merge cleanly with origin/${questBranch}, which moved on meanwhile.

Merge origin/${questBranch} into your branch, solve the conflicts in these files, and keep both sides:
${files.length ? bullets(files.slice(0, 40)) : "- the conflicting files"}
${part("The person also added this meanwhile:", bullets(added))}${part("Files sent with it:", mediaFiles)}
Run the checks again, commit and run: git push -u origin HEAD:${branch}
Never push to another branch. Then end with the same JSON block as asked before, covering your whole work.`

/** Numbered wishes of a quest: 1 is the goal, 2 and up are the person's words in order. */
export function wishesOf(q: Pick<Quest, "goal" | "words">): { n: number; text: string }[] {
  const out: { n: number; text: string }[] = []
  const goal = q.goal.trim()
  if (goal) out.push({ n: 1, text: goal })
  for (const w of q.words ?? []) {
    const s = w.trim()
    if (s) out.push({ n: out.length + 1, text: s })
  }
  return out
}

export const judge = (p: Project, q: Quest, x: { tasks: Task[]; files: string; known?: string; knows?: string }) => {
  const wishes = wishesOf(q).map(w => `${w.n}. ${w.text}`).join("\n")
  const earlier = q.findings?.length
    ? q.findings.map(f => `#${f.n} [${f.weight}, ${f.open ? "open" : "repaired"}]: ${f.text}`).join("\n")
    : undefined
  return `You are the judge of quest ${q.n} in the project "${p.name}". Others built it on the branch you are on (compare with origin/${p.branch}). Believe nothing they say: try it yourself. Change no code, commit nothing and push nothing.

Quest: ${q.title}
${part("What was asked for (numbered; each counts):", wishes)}${part("Earlier findings:", earlier)}${part("The plan wanted these tests:", bullets(q.plan?.tests))}${part("The tasks, and what each had to show:", x.tasks.map(t => `${t.n}. ${t.title}: ${t.done_means ?? ""}`).join("\n"))}${part("Known from earlier (check before you rely on it; the request of today counts more; a hint of what to look at, never proof):", x.known)}${part("The Leader knows this already, do not say it again:", x.knows ? `Never take this as proof.\n${x.knows}` : undefined)}${part("Files sent with the quest:", x.files)}
It passes when there is no "must" finding, everything asked for is really there, the checks of the repository pass, nothing else broke, and you would put it live now.
"asked": every numbered wish above needs at least one entry; a wish that later words replaced is "there": true with that reason in "saw". When "there": false, set "was" as in "findings" (0 when new, else the earlier finding number).
"findings": for each finding, "stops" is "must" (something asked for is missing, wrong, unsafe or broken) or "later" (small and nothing breaks). Whatever is unsafe, untrue or loses data is ALWAYS "must", however small. When unsure, use "must". "was" is 0 when new, else the number of the earlier finding that is still there or came back; what remains of a repaired finding but is a different problem is new (0).
"gone": numbers of earlier "later" findings that are no longer there.
"built": when it passes, what is there now that was not there before, for the person who asked, in one plain sentence of at most 160 characters and in the language of the person's words, from what you saw yourself.
"look": where the person sees the result, as a page, a command or an address, in one short line, empty when there is no useful place.
Where something is visible, look at it and save pictures under $HOME/ichor/shots/ (never commit them), named in "shots" as [{"file":"/absolute/path.png","what":"what it shows"}]. Leave "shots" empty when nothing visible changed.
"learned": only what will help on a later quest here, mostly nothing. "memory": short facts about this repository or the owner. "skills": a way of working that proved itself.

${json(`{"passed":true,"built":"what is there now, in one plain sentence of at most 160 characters","look":"where to see it, or empty","evidence":["what you ran or looked at, and what came out"],"asked":[{"of":1,"what":"one thing that was asked for","there":true,"saw":"what you ran or saw","was":0}],"findings":[{"text":"what must change, exact enough to repair it","stops":"must|later","was":0}],"gone":[],"shots":[],"learned":{"memory":[],"skills":[{"name":"","text":""}]}}`)}`
}

export const steer = (text: string, files = "") => `The person added this to the quest while you work:

${text}
${part("Files sent with it:", files)}
Take it into account where it concerns your work. Then end with the same JSON block as asked before, covering your whole work.`
