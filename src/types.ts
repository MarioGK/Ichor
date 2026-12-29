/** Everything that is stored. The page gets the same documents, so there is one model for both. */
import type { Kind as FileKind } from "./kinds.ts"
import type { InboxSnooze } from "./inbox-snooze.ts"
import type { Family } from "./model-words.ts"
import type { RentType, Size } from "./rent-sizes.ts"
import type { QuestionOption } from "./question-options.ts"
import type { RentLimit } from "./rent-words.ts"
import type { QuestDecision } from "./quest-decision.ts"
import type { ActionWhat } from "./status.ts"
import type { TaskRecoveryHold } from "./recovery-hold.ts"
import type { Word } from "./words.ts"
import type { ActId, GroundId, SubjectId } from "./web/game/sigil/quest.ts"

/** A machine with T3 Code. No project has a server: work goes where there is room. */
export type Server = {
  id: string
  ssh: string | null
  on: boolean
  /** What alone may run there. "gods": God and Angel threads only. Without it, all work. */
  only?: "gods"
  /** No login lies there: every model comes through the model proxy, under the names of a rented machine (rent-models.ts). The server says so itself. */
  proxied?: true
  load?: Load
  /** Why Ichor does not hear this server by itself, and looks every few seconds instead. */
  quiet?: string
  /** Workspaces that it cannot start work for now, see ill.ts. */
  ill?: Record<string, import("./ill.ts").Ill>
  /** Only in what a member is sent: how many agents of Gods that are not theirs work there. Never stored. */
  other?: number
  /** Only in the operator's live view. Rechecked before and after billing, never stored. */
  rentalRecovery?: { mode: "backup" | "parked"; revision: string }
  /** A machine that Ichor rents by itself. Without it the server is an own one. */
  rented?: { instance: string; /** The operator asked to end exactly this machine. Only the same order goes on with it. */ retire?: true; sleepCycle?: string; sleepProof?: string[]; state: "making" | "awake" | "asleep" | "leaving"; made: number; idle_since?: number; /** Retain an older disk after an owner-requested backup until normal expiry. */ recovered?: boolean; /** Owner wake for parked work only. */ recoveryUntil?: number; pinged?: number; why?: string; /** The workspace it was made for. It never works for another one. */ project?: string; /** What it really has, for its price. */ size?: Size; /** The image it was made from. */ from?: string; /** When each model answered there, by its name without the level; 0 when it did not. */ answers?: Record<string, number>; /** Earliest automatic retry for models that did not answer. */ modelRetryAt?: Record<string, number>; /** Which key of Agent 37 it was made with, by an id that says nothing. Missing means the shared one. */ key?: string; /** It may compile and test too. */ shop?: boolean; /** The tests that run there now. */ job?: string; /** One beside another: smaller, because that does more work for the money. */ more?: boolean; /** Hardly used, so it takes nothing new and sleeps when it is done. */ drain?: boolean; /** How full its cores were while it was awake, from 0 to 1, today and in the last minutes, the tests it ran today and what it cost today. */ used?: { today: number; now?: number; tests: number; usd: number }; /** Whether it is in the owner's own network since its last start: its address there, or why not. */ net?: { ip?: string; why?: string; at: number } }
  /** Owner's own quiet threads on this server: off when missing. */
  quietThreads?: { on: boolean; days: number }
  /** The small Ichor agent running on this machine. */
  agent?: { metrics?: import("./agents/machine-metrics.ts").MachineMetrics; joined: number; connected?: boolean; seen?: number; version?: string; only?: boolean; revoked?: true; why?: string }
}
export type Load = { at: number; online: boolean; cores: number; /** Cores that really work now. */ load1: number; freeGb: number; totalGb: number; diskGb?: number; turns?: number; error?: string; proofHoldUntil?: number }

export type Tier = "god" | "leader" | "party" | "judge" | "helper"
/** One card of "Teach": a model, or the families to take the best of, what it is for in the owner's words, and examples. */
export type TeachRule = { id: string; model?: string; families?: Family[]; name: string; for: string; examples: string[] }
/** The rule by which a model was chosen, as it was then. */
export type RuleMark = { id: string; name: string; for: string }
/** Another model does the work: `for` is the name of the one that should have, and why it does not. */
export type Stands = { for: string; why: "limit" | "allow" | "server" }
export type TeachPart = { what: string; model: string; rule?: RuleMark; stands?: Stands }
/** A made-up wish tried on the rules: which model would do which part. */
export type TeachTry = { id: string; project: string; wish: string; at: number; state: "asking" | "done" | "failed"; parts?: TeachPart[]; by?: string; why?: string }
/** A picture of a workspace. `id` is the sha256 of its bytes in hex. */
export type LogoFile = { id: string; type: string; size: number; w?: number; h?: number; /** Where it is in the repository. An own picture has none. */ path?: string }
export type Logo = {
  /** Who decides: the search, a file the owner chose, the owner's own picture, or no picture. */
  pick: "auto" | "file" | "own" | "none"
  /** What is shown now. Without it the sigil. */
  show?: LogoFile
  /** A PNG, JPEG or WebP for notifications, when `show` is an SVG or ICO. */
  icon?: LogoFile
  /** What the search is sure of. */
  found?: LogoFile
  /** Everything to choose from, best first, at most 12. */
  list?: LogoFile[]
  own?: LogoFile
  /** Fingerprint of the candidate files, and the commit that was looked at. */
  mark?: string
  commit?: string
  /** Per-repository commits, bases, and release states for multi-repo quests. */
  repos?: Record<string, QuestRepoState>
  at?: number
}

/** A fresh start line in the chat of a workspace. Messages with `at >= line.at` are after it. */
export type Fresh = { id: string; at: number; kept?: number; routine?: string }

/** An additional repository belonging to a workspace (primary stays in Project.url / Project.branch). */
export type ProjectRepo = {
  /** Stable slug unique within the workspace (e.g. "ts-orchestrator"). */
  id: string
  /** Display name (e.g. "ts-orchestrator"). */
  name: string
  /** Git remote address. */
  url: string
  /** Main branch name (e.g. "main"). */
  branch: string
  /** Optional live version address for this repository. */
  live?: string
}

/** A workspace: one or more repositories and exactly one God. */
export type Project = {
  id: string
  name: string
  url: string
  branch: string
  /** Additional repositories in this workspace, alongside the primary url/branch. Owner-only. */
  repos?: ProjectRepo[]
  /** "any" server, "only" those in the list, or any "but" those. */
  rule: "any" | "only" | "but"
  servers: string[]
  /** Whether a judged quest goes to the main branch by itself. */
  push: "alone" | "ask"
  /** An address that answers with the running commit; without it, delivered means pushed. */
  live?: string
  /** provider/model:effort for each tier. */
  models: Record<Tier, string>
  /** Full provider route without thinking level. Missing means Automatic. */
  voiceDelivery?: Record<string, "transcript" | "audio">
  /** Missing means automatic Party selection. */
  partyOrder?: "auto" | "configured"
  /** Which other models a tier may use, in order. */
  allowed?: Partial<Record<Tier, string[]>>
  /** The owner's own words about which model does what. */
  routing?: string
  /** This God's own rules about models. Missing means those of all Gods. */
  teach?: TeachRule[]
  /** False: no care at night, only when the owner asks for it. */
  care?: boolean
  /** What happens when a model has reached its limit: go on with the next allowed one, or wait for the owner. */
  fallback?: "auto" | "ask"
  /** What the God has to remember about the owner and the project. */
  memory?: Memory[]
  god?: Run
  /** How the live page looked when it was tried last. The next version is compared with it. */
  tried?: Tried & { commit: string }
  /** Quests that broke the live page and were taken back, one after the other. */
  backs?: number[]
  /** The version that takes something back: once it runs, the page is looked at again. */
  backCheck?: { commit: string; quests: number[]; saw: string[]; at: number; asked?: true }
  /** The last 40 turns of the God. Stripped from browser sockets. */
  godTurns?: GodTurn[]
  /** The God's second thread, for every turn with a member's words. Nothing from the folder or from other Gods was ever in it. */
  memberGod?: Run
  /** The notes that the God's present turn has in front of it. */
  reading?: string[]
  /** Carried multi-step God turns keyed by lane, kept across thread/model/server failures until finished or given up. */
  turns?: Record<string, RunTurn>
  /** Durable uninterrupted God wait episode, covering all affected open notes. */
  godWait?: { key: string; since: number; seq: number; owner: boolean; notes: string[]; notice?: string }
  /** Monotonic sequence for God wait notice IDs, preserved across recovery. */
  godWaitSeq?: number
  /** The repository's logo, found by itself or chosen by the owner. */
  logo?: Logo
  /** The whole check of the newest version on the main branch, which runs after it is live. */
  after?: import("./after.ts").After
  /** When the workspace was archived. Nothing runs while this is set. */
  archived?: number
  /** Stable folder slug for this workspace in the God's own folder. */
  folder?: string
  /** Fresh start lines for this workspace's chat. The last entry is the current line. */
  fresh?: Fresh[]
  /** Old God threads still being stopped and settled after a fresh start. */
  leaving?: Run[]
  /** Who may use this God besides the owner: ids of users. Only `access.ts` reads and changes it. */
  members?: string[]
  /** Unique member ids granted ownership here. The global owner is implicit. */
  owners?: string[]
  /** Member feed only. The viewer currently owns this workspace. */
  projectOwner?: boolean
  /** Revision of members, owners and invitations together. Absent means zero. */
  peopleRev?: number
  /** Addresses that the owner let in and that have not signed in yet. Only the owner sees them. */
  expected?: string[]
  /** Global-owner-only subset of pending addresses to promote on verified sign-in. */
  expectedOwners?: string[]
  /** Ids of the rooms that became this chat, so that old links still lead here. */
  was?: string[]
  /** What it was called in addresses before, and since when it has its present name. `address.ts` alone reads and makes them. */
  names?: string[]
  named?: number
  /** Private notices of unsaved to-dos until the God hears them. */
  todoMissed?: string[]
}

export type AbilityKey = "steer" | "leader" | "small" | "tell" | "routines" | "remember" | "folder" | "cut" | "shared" | "todo"

/** Short marks of what a God thread has already been told, so later turns send only what changed. */
export type RunTold = {
  /** Internal quest ID for a private Chat with the God. */
  questChat?: string
  /** A thread that started with a diagnostic has not received the ordinary workspace context yet. */
  recoveryOnly?: true
  /** Marks of the fixed prompt and of the ability lines that stand in this thread. When they change, the new ones are sent once. */
  rules?: string
  priorityRule?: string
  lines?: string
  abilities: AbilityKey[]
  quests: Record<string, string>
  memory: Record<string, string>
  routines: Record<string, string>
  leaders: Record<string, string>
  gods: Record<string, string>
  todos?: Record<string, string>
  routing: string
  /** The mark of the rules about models that stand in this thread. */
  teach?: string
  /** Hash of the workspace repository list told to this God thread. */
  repos?: string
  folder: string
  /** The newest message of the chat that this thread was told. What others wrote after it comes with the next turn. */
  chat?: number
}

export type RefusedSave = {
  path: string
  error: string
  secret?: boolean
  forbidden?: boolean
  badPath?: boolean
  malformed?: boolean
  /** Hash of the refused body text (never set for secrets) to match a corrected badPath save to its own refusal. */
  textHash?: string
  /** Hashes of normalized non-empty body lines (never set for secrets) to match slightly edited badPath retries. */
  lineHashes?: string[]
}

export type FollowUp =
  | { kind: "read"; targets: string[]; last: boolean }
  | { kind: "read-refused"; why: string; usedUp: boolean }
  | { kind: "save-refused"; forbidden: boolean; secret: boolean; fixable: boolean }
  | { kind: "answer-only" }
  | { kind: "near"; what: string[] }

/** A quest that Ichor held back once, because it looks like one that is open. */
export type Held = Pick<Quest, "priority" | "priorityReason" | "sourceItems"> & { title: string; goal: string; words: string[]; media?: string[]; by?: string; hero?: string; notes: string[]; small?: boolean; wished?: number; near: number; nearId?: string; /** Quest id whose campaign this new quest should join when posted. */ chain?: string }

export type PendingFollow = {
  follow: FollowUp
  notes: string[]
  /** Hash of the already-applied answer text so a restart can tell whether the follow-up already ran. */
  seen?: string
  /** T3 thread runCount when the already-applied turn finished. */
  runCount?: number
  /** How many times sending this pending follow-up failed. */
  tries?: number
  /** Earliest timestamp to retry sending after a failed send. */
  retryAt?: number
  /** When this pending follow-up was queued, for timeout checks independent of turn.started. */
  at?: number
}

export type TurnDone = {
  quests?: { n: number; questId?: string; title: string; notes: string[] }[]
  steers?: { quest: number; questId?: string; resultId?: string; do: string; text?: string; notes: string[] }[]
  answers?: { quest: number; question: string; note: string }[]
  saved?: SavedFile[]
  /** Keys of saves already queued in this turn so repeated saves are not queued twice. */
  saveKeys?: string[]
  remember?: string[]
  routines?: string[]
  schedules?: string[]
  tell?: { god: string; text: string }[]
  todos?: { id: string; what: "added" | "changed" | "done" | "dropped"; text: string }[]
}

export type RunTurn = {
  /** All note IDs that entered this multi-step turn (preserved even when some close as quests). */
  notes: string[]
  /** Stable started timestamp of the first step of this turn (deterministic chat IDs across restarts). */
  started: number
  /** Folder read turns already granted for this turn (at most 2). */
  reads: number
  /** Set to the reason once a read was refused or reads were used up and the God was told to answer from what it has. */
  readStopped?: string
  /** Save-refusal follow-up turns already taken for this turn (at most 1). */
  saveRetries: number
  /** Set once saves are stopped for this turn and the God was given an answer-only follow-up. */
  saveStopped?: boolean
  /** Side effects already applied in earlier steps of this turn (survives restart). */
  done: TurnDone
  /** Still-unresolved refused saves from earlier steps of this turn. */
  refused: RefusedSave[]
  /** Follow-up persisted together with applied actions before anything is awaited, cleared once sent. */
  pending?: PendingFollow
  /** Active follow-up being answered (or to resume after a failed turn), so retries keep read targets and mode. */
  follow?: FollowUp
  /** Quests held back until the God said what is different. They are posted when it never does. */
  held?: Held[]
  /** The God was asked once about near quests. After that its word counts. */
  asked?: boolean
  /** The God was told once to talk before it makes quests of these notes. */
  talked?: boolean
  /** Consecutive failed tries of this multi-step turn (counts toward MISSES even when all notes already closed as quest/steer). */
  missed?: number
  /** Times the God tried to use a question tool in this turn (capped so it cannot loop forever). */
  toolAsks?: number
}

export type LiveLook = { path?: string; words?: string }
export type TryCheck = { what: "page" | "signin" | "chat" | "board" | "look"; ok: boolean; saw: string }
/** The live page, opened and looked at. */
export type Tried = { at: number; how: "browser" | "plain"; checks: TryCheck[] }

/** How a sound file reached an agent: directly as audio, as transcribed words, or neither. */
export type Went = { media: string; way: "sound" | "words" | "none"; model: string; why?: string }

/** Work of one agent: a thread of T3 Code on one server. */
export type Run = { server: string; /** Why it works there, and the server that its work came from. */ here?: string; from?: string; thread: string; link: string; model: string; /** Allowed model before the effort override. */ picked?: string; /** Repository id when running on an additional workspace repository. */ repo?: string; branch?: string; started: number; ended?: number; /** The answer that was there before the thread was written to. */ seen?: string; /** T3 thread runCount before the last message was sent. */ seenCount?: number; /** Pending question request ids stored before sending ASK_TOOL to this thread. */ toolAsked?: string[]; /** True while waiting for the agent's reply after sending ASK_TOOL. */ toolAsking?: boolean; /** How many words of the quest this agent was told, counted over the whole life of the quest. */ heard?: number; /** Asked once after a turn ended without the asked answer: "sending" before tellRun, "sent" afterwards; `since` keeps the original `started` for the run's time limit. */ asked?: { state: "sending" | "sent"; count?: number; since?: number }; /** Short marks of what this God thread was told. */ told?: RunTold; /** Multi-step progress of the open turn (reads, save retries, applied actions, refusals). */ turn?: RunTurn; /** Owner to-do news snapshots sent in this turn, cleared once it gives a usable answer. */ heardNews?: Record<string, string>; /** Full-list missed to-do texts sent in this turn, cleared once it gives a usable answer. */ heardMissed?: string[]; went?: Went[] }

export type AgentRole = "leader" | "builder" | "scout" | "tester" | "repair" | "check" | "judge" | "short"
export type AgentState = "running" | "done" | "failed" | "lost" | "stopped"

/** One agent that worked on a quest (one thread). Kept on Quest.agents, stripped from browser sockets. */
export type AgentRun = {
  thread: string
  role: AgentRole
  /** Task number, for party tasks and task checks. */
  n?: number
  /** Judge round, for Judge and short check runs. */
  round?: number
  server: string
  model: string
  /** Repository id when running on an additional workspace repository. */
  repo?: string
  branch?: string
  started: number
  ended?: number
  state: AgentState
  /** Short plain reason when failed, lost or stopped. */
  why?: string
  /** Kept gzipped transcript id and uncompressed text size. */
  transcript?: string
  size?: number
  cut?: boolean
}

/** One turn of a workspace's God (owner chat or a room). Kept on Project.godTurns, stripped from browser sockets. */
export type GodTurn = {
  started: number
  ended?: number
  thread: string
  server: string
  model: string
  room?: string
  state: AgentState
  why?: string
  transcript?: string
  size?: number
  cut?: boolean
}

/** A setting change or Ichor wish proposed by nightly care, waiting for the owner to approve or decline. */
export type Suggest = {
  key: string
  why: string
  state: "open" | "done" | "no"
  at?: number
  result?: string
} & (
  | { kind: "model"; tier: Tier; model: string; was?: string }
  | { kind: "servers"; rule: Project["rule"]; servers: string[]; wasRule?: Project["rule"]; wasServers?: string[] }
  | { kind: "wish"; text: string; target?: string }
  | { kind: "rule"; place: string; old: string; text?: string; note?: string }
  | { kind: "skill"; name: string; description: string; text: string; from: string[] }
)

/** What a message answers to: a small snapshot built by the server so the page can show it without loading the original. */
export type ReplyRef = {
  message?: string
  quest?: string
  project?: string
  from: "you" | "god" | "quest"
  by?: string
  text: string
  files?: number
}

/** A cited range of changed lines (Quest 15). */
export type CiteChange = {
  view: string
  path: string
  line: number
  to?: number
  side: "new" | "old"
  commit?: string
  /** Per-repository commits, bases, and release states for multi-repo quests. */
  repos?: Record<string, QuestRepoState>
}

/** One cited passage attached to a message: pointer, server-built place snapshot, passage and optional comment. */
export type Cite = {
  message?: string
  /** Source message time in epoch milliseconds, when saved by the server. */
  sourceAt?: number
  quest?: string
  project?: string
  from: "you" | "god" | "quest"
  by?: string
  part?: string
  task?: string
  agent?: string
  turn?: number
  change?: CiteChange
  where: string
  text: string
  of?: number
  note?: string
}

export type SavedFile = {
  path: string
  id: string
  pushed?: boolean
  error?: string
}

/** same: a quest does or did this already. */
export type BecameKind = "quest" | "steer" | "same" | "answer" | "dropped"

export type Message = {
  /** Member view only. A complete request is waiting for its technical link. */
  awaitingLink?: true
  /** Source-local checkpoint. Never projected to members or used as authority. */
  coverage?: {
    items: Array<{ key: string; quote: string; state: "created" | "reused" | "pending" | "refused"; questId?: string; reason?: string }>
    remaining: string[]
    unlisted?: string[]
    started: number
  }
  routineModel?: string
  /** Actual request for this attempt, independent of a saved choice or confirmation. */
  routineRequestedModel?: string
  /** Exact provider route and effort of the accepted recurring wish turn. */
  routineUsedModel?: string
  /** `started` is kept when the God goes on with other work before this answer is there. */
  routineLaunch?: { server: string; branch: string; title: string; model: string; submitted?: boolean; started?: number }
  id: string
  /** The workspace whose God is meant. */
  project: string
  from: "you" | "god"
  /** The user who wrote it, or the workspace of another God that did. */
  by?: string
  text: string
  media?: string[]
  /** Server-accepted targeted answer to a shared God question, independent of later role changes. */
  projectAnswerTo?: string
  /** Server-validated identity when a human reply resolved a God question.
   * The reply itself holds the author, time and target. */
  conversationAnswer?: { name: string; role: "global-owner" | "project-owner" | "member" }
  /** What this message answers to. */
  re?: ReplyRef
  /** Cited passages attached to this message. */
  cites?: Cite[]
  at: number
  /** A person's message is an open note on the God's board until it says what became of it. */
  note?: "open" | "done"
  /** What became of the note. */
  became?: { kind: BecameKind; replyId?: string; quest?: string; why?: string; /** One message can hold several wishes, and each went its own way. */ also?: { kind: BecameKind; quest: string }[] }
  /** How often the God left it unhandled. */
  missed?: number
  state?: "failed"
  quest?: string
  /** Private automatic update. Its link is not a quest acknowledgement. */
  notice?: { kind: "message" | "progress" | "warning" | "request"; quest?: string }
  /** The open or answered agent question this message presents. */
  question?: string
  /** How many Gods passed it on, so that they never talk in circles. */
  hops?: number
  /** The answer of another God, which is not answered to it again. */
  back?: boolean
  /** True when the God's reply asks the person something. */
  asks?: boolean
  /** Proactive God notice metadata. Always rendered as an expanded God text row. */
  /** The `started` timestamp of the God turn that produced this reply. */
  turn?: number
  /** Whom it asks, when that is a member. Without it a question is for the owner. */
  to?: string
  /** Another God that this was written to or answers. Only who belongs to that one too may read it. */
  other?: string
  /** First wishes to tap in a new workspace. */
  wishes?: string[]
  /** Short suggested answers for a God question (asks === true). */
  answers?: string[]
  options?: QuestionOption[]
  multi?: boolean
  suggestion?: AnswerSuggestion
  /** On a God wait message: open note id it waits on. On a person's note: quest id this addition is about. */
  about?: string
  /** Quest id when this message belongs to that quest's God chat. */
  questChat?: string
  /** The habit that sent this message, when it came from an owner routine. */
  habit?: string
  /** Snapshot of the cleanup restriction when this occurrence was queued. */
  tidyOnly?: true
  /** The owner explicitly started this routine with Run now. */
  manualHabit?: true
  /** A suggestion from nightly care. Only for the owner. */
  suggest?: Suggest
  /** Files saved to the God's folder in this reply. Only for the owner. */
  saved?: SavedFile[]
  /** Dedup guard of actions already applied for this open note, kept so later retries never repeat them. */
  done?: TurnDone
  /** How each sound file on this message reached the model. */
  went?: Went[]
  /** Internal wake note sent by Ichor to the God when a quest gets stuck. Never leaves the server. */
  wake?: { quest: string; n: number }
  /** Wake note sent by Ichor to the God when a to-do is due. Never sent to members. */
  todo?: { id: string; why: TodoDueWhy }
  /** Small chat line summarizing changes to the God's to-do list. Never sent to members. */
  todos?: TodoLine[]
  /** Private to-do updates. Never shared or sent as push previews. */
  todoOnly?: boolean
  /** True for private owner-only notes, migrated archived-room notes, and their derived replies/notices. Never exposed to members. */
  ownerOnly?: boolean
  /** Private receipt, never projected to browsers or other members. */
  ownerAction?: string
  /** Explicit owner retry generation for a failed open note (undefined/0 for the first try). */
  retrySeq?: number
}

export type QuestState = "posted" | "planning" | "asking" | "working" | "judging" | "pushing" | "push?" | "going" | "delivered" | "stopped" | "stuck" | "paused"
export type Finding = {
  /** Lasting number within the quest. */
  n: number
  /** Fingerprint of an engine-observed command failure. Never accepted from an agent. */
  failedCheck?: string
  /** Full text of the finding. */
  text: string
  /** What is wrong for the owner, in one plain sentence. */
  plain?: string
  weight: "must" | "later"
  rounds: number[]
  open: boolean
  /** It was made into this quest. */
  quest?: number
  /** Wish numbers from `asked` that were missing with this finding. */
  wishes?: number[]
}
export type Shot = { id: string; what: string; by: "judge" | "builder"; n?: number; pair?: "before" | "after" }
export type TouchArea = "payments" | "taxes" | "signin" | "data"
export type TouchAnswer = "yes" | "unsure" | "no"
export type TouchCheck = {
  state: TouchAnswer
  reason: string
  /** Up to 5 changed paths that triggered this answer. */
  files?: string[]
}
export type TakeBackAnswer = "yes" | "partly" | "no" | "unsure"
export type QuestNotice = {
  /** Quest commit this notice was read at. */
  commit: string
  at: number
  areas: Record<TouchArea, TouchCheck>
  takeBack: { state: TakeBackAnswer; reason: string }
  /** Why the reading is not complete, if so. */
  incomplete?: string
}
/** How a task is proven, named before the work begins. Exactly one of run, picture, page is set. */
export type Prove = {
  run?: string
  exit?: number
  minutes?: number
  before?: boolean
  files?: string[]
  picture?: string
  page?: string
  why?: string
  /** Repository id when this proof runs in a specific workspace repository. */
  repo?: string
}
/** Copied file path and git blob ID from the candidate commit for a `before` proof run. */
export type ProofFile = {
  path: string
  blob?: string
}
/** Where a `ProofRun` came from. */
export type ProofCache = "fresh" | "store" | "inflight" | "server"
/** One command run made by Ichor itself at a commit. */
export type ProofRun = {
  key: string
  /** Exact main revision exposed as origin/<branch> in this checkout. */
  comparisonMain?: string
  /** Actual checked-out commit SHA (or ref if unresolved). */
  commit: string
  /** Requested checkout ref or commit before git resolution. */
  requested?: string
  tree: string
  code: number | null
  late?: boolean
  /** Checkout, missing-file, or infrastructure error preventing a valid run. */
  error?: string
  /** Exact copied file paths and blob IDs for a `before` run (empty array when none copied). */
  files?: ProofFile[]
  /** Candidate commit SHA that `files` were copied from. */
  from?: string
  /** True when this run was reused from cache or in-flight deduplication. */
  reused?: boolean
  /** Cache source for this run. */
  cache?: ProofCache
  /** Origin record when reused from the store (e.g. `quest:<id>:<proofId>` or `task:<id>:<proofId>`). */
  cacheFrom?: string
  ms: number
  at: number
  server: string
  last: string
  out?: string
}
/** One proof entry on a task or quest. `none` means Ichor could not see it. */
export type Proof = {
  id: string
  n?: number
  /** Repository id where this proof runs when on a multi-repo quest. */
  repo?: string
  what: Prove
  state: "waits" | "runs" | "ok" | "bad" | "none"
  now?: ProofRun
  before?: ProofRun
  shot?: string
  status?: number
  why?: string
}
export type FailCause = "fault" | "merge" | "limit" | "server" | "answer"
export type WaitCause = "room" | "quest" | "owner" | "limit" | "git"
export type StuckCause = "plans" | "rounds" | "merge" | "send" | "live" | "answer" | "error"
export type StepKind = "branch" | "start" | "join" | "test" | "send" | "cut"
export type MergeFrom = "task" | "quest" | "other" | "clean"
export type QuestWait = {
  /** Stored monotonic wait number on this quest, independent of event truncation. */
  n: number
  /** Stable reason key for this wait. */
  key: string
  cause?: WaitCause
  /** True when only the owner can end this wait. */
  owner?: boolean
  /** Shared outage/block group key for combining waits across quests of one workspace. */
  group?: string
  /** Underlying rent wait reason when blocked by rented-server rules or limits. */
  rentWhy?: string
  /** Timestamp when this unbroken wait began. */
  at: number
  /** Message id once the conversation was told about this wait. */
  told?: string
}
export type StepFails = { n: number; until: number }
export type QuestionAbout = "delete" | "money" | "keys" | "live" | "other" | "unknown"
export type QuestionWho = "leader" | "task" | "check" | "judge"
export type QuestionKind = "asked" | "unread" | "approval"
export type AnswerSuggestion = { text: string; why?: string }
export type QuestionPart = { text: string; choices: string[]; options?: QuestionOption[]; multi?: boolean; recommended?: string; suggestion?: AnswerSuggestion }
export type RepeatEvidence = {
  version: 1
  source: "quest" | "folder" | "memory"
  sourceId: string
  revision: string
  project: string
  quest: string
  scope: string
  decision: "report-layout-v1"
  parts: QuestionPart[]
  answer: string
  reason: string
}
export type QuestionCorrection = {
  note: string
  text: string
  revision: number
  sent?: boolean
  atRunCount?: number
}
export type AnswerAttribution = {
  name: string
  role: "global" | "project"
  action: "answered" | "corrected"
  at: number
}
export type Question = {
  id: string
  n: number
  who: QuestionWho
  task?: number
  thread: string
  server: string
  at: number
  parts: QuestionPart[]
  about: QuestionAbout
  kind: QuestionKind
  secret?: boolean
  state: "open" | "answered" | "closed"
  answer?: string
  by?: "owner" | "god"
  why?: string
  sent?: boolean
  ended?: number
  repeat?: RepeatEvidence
  ownerAction?: string
  /** Private receipt links in acceptance order. */
  answerActions?: string[]
  /** Browser projection only. */
  answerAttribution?: AnswerAttribution[]
  answerRevision?: number
  correction?: QuestionCorrection
  repeatEligible?: boolean
}

export type Happened = {
  at: number
  decision?: QuestDecision
  what: "posted" | "taken" | "planned" | "go" | "added" | "leader" | "begun" | "check" | "done" | "again" | "lost" | "judge" | "back" | "passed" | "pushing" | "delivered" | "stuck" | "paused" | "resumed" | "stopped" | "waits" | "on" | "step" | "asks" | "answered" | "large" | "decision"
  n?: number
  who?: string
  server?: string
  model?: string
  cause?: FailCause | WaitCause | StuckCause
  repairSource?: "judge" | "check" | "merge" | "live"
  step?: StepKind
  from?: MergeFrom
  why?: string
  /** True when a person added this directly through a quest action without a chat message. */
  direct?: boolean
}
export type LeftOver =
  | { kind: "thread"; server: string; thread: string; title?: string; link?: string; why: string; repairTries?: number; repairChecked?: boolean }
  | { kind: "worktree"; server: string; path: string; why: string; final?: boolean }
  | { kind: "server"; server: string; why: string }

export type Cleanup = {
  tries: number
  at: number
  next?: number
  left: LeftOver[]
  repairDue?: { at: number; threads: string[]; delays: number }
  checkRecheck?: {
    branch: string
    at: number
    results: { server: string; outcome: "removed" | "absent" | "retained"; why: string }[]
  }
}

export type QuestHelpThen = {
  text?: string
  model?: string
  tier?: "party" | "judge"
}

export type QuestHelpTried = {
  n: number
  do: string
  text?: string
  at: number
  /** Reason key counted for this try. */
  key?: string
  /** True when the hour ended the quest before an agent began, so this try does not count. */
  lost?: boolean
}

export type QuestHelpCaseStep = "plan" | "build" | "repair" | "check" | "judge" | "prepare" | "leader" | "task"

export type QuestHelpCase = {
  what: "slow" | "twice"
  key: string
  step: QuestHelpCaseStep
  n?: number
  thread?: string
  server?: string
  since: number
  /** limitWords() for a slow step, or summary line for ended-twice. */
  line: string
  fromHistory?: boolean
  /** Reasons of both ends for an ended-twice case. */
  reasons?: [string, string]
  /** Causes of both ends for an ended-twice case. */
  causes?: ["answer" | "server", "answer" | "server"]
  /** Last ended run for an ended-twice case, so said/ has its last words even after leader/judge is cleared. */
  run?: Run
}

export type QuestHelpPending = {
  n: number
  do: "repair" | "model" | "owner" | "smaller"
  text: string
  tier?: Tier
  model?: string
  reply?: string
  /** Looks at the worker that proved nothing, and when it is looked at again. The decision waits meanwhile. */
  unread?: number
  nextAt?: number
}

export type QuestHelp = {
  state: "looking" | "waiting" | "asked"
  /** Counts wakes for this quest, never reused. */
  n: number
  reasons: { key: string; tries: number }[]
  total: number
  mustAsk?: boolean
  /** Consecutive blocked starts of this wake, independent of unusable answers. */
  blocked?: { n: number; since: number; ticks: number; why: string }
  /** Quest number this stuck quest waits for. */
  after?: number
  /** Quest id matching `after`, when known. */
  afterId?: string
  /** Cause authenticated against the reverse link on a generated repair quest. */
  repairKey?: string
  /** True when waiting on an urgent Ichor fault quest. */
  forIchor?: boolean
  /** Timestamp until which this stuck quest waits. */
  until?: number
  /** Repair to perform after waiting completes. */
  then?: QuestHelpThen
  /** One-word-answerable question when `state` is `"asked"`. */
  question?: string
  /** Short log of what the God already tried for this quest. */
  tried?: QuestHelpTried[]
  /** Active non-stuck case (slow step or agent ended twice). On non-stuck quests ONLY `case` means help is active. */
  case?: QuestHelpCase
  /** Stored async decision for a case, carried out by the tick so a restart neither loses nor repeats it. */
  pending?: QuestHelpPending
}

export type QuestGodNote = {
  step: "plan" | "judge" | "check"
  n?: number
  text: string
}

export type LostTask = {
  n: number
  title: string
  brief: string
  done_means?: string
  files?: string[]
  model?: string
  reasons: string[]
  run?: Run
  check?: Run
}

export type UndoFound = {
  preview?: {
    removes: string[]
    stays: { n: number; title: string }[]
    risks: { n?: number; title: string; reason: "builds" | "overlap" | "outside" }[]
    incomplete: boolean
  }
  /** The main branch when it was read. */
  main: string
  /** clash: newer work changed the same places. unknown: nobody knows exactly what the quest changed. */
  can: "yes" | "clash" | "unknown"
  /** Newer work that is built on it, at most 5. Without n: a change made outside of a quest. */
  newer: { n?: number; title: string }[]
  more?: number
  data: "yes" | "unsure" | "no"
  payments: "yes" | "unsure" | "no"
  /** The quests that went live together with it and are still live as that version; set, also when empty, only for a quest of a train. */
  with?: { n: number; title: string }[]
}
/** A live quest that the owner takes back. */
export type Undo = {
  /** looking: Ichor reads what would happen. asks: the question waits for the owner. taking: it is being taken out. taken: it is out. bringing: its work comes back on its own branch for the repair. */
  state: "looking" | "asks" | "taking" | "taken" | "bringing"
  at: number
  found?: UndoFound
  /** The commit on the main branch that took it back. */
  back?: string
  /** The quest that was made to take this one out. */
  made?: number
  /** The live page was seen running without it. */
  seen?: boolean
  /** Seen, and it has a problem. Only together with seen. */
  bad?: boolean
  /** Why the last try did not work, in one plain sentence. */
  why?: string
  /** What the owner wants repaired. */
  words?: string
}

export type QuestPriority = "critical" | "high" | "normal" | "low"

export type QuestAttribution = { role: "requester" | "creator" | "contributor"; by: string; at: number }

/** Per-repository state for a multi-repo quest, keyed by WorkspaceRepo.id. */
export type QuestRepoState = {
  base?: string
  commit?: string
  tip?: string
  onto?: string
  passed?: string
  provedCommit?: string
  smallChecked?: string
  moved?: { at: number; by?: string }
  landing?: { tip: string; head: string; base: string; pushed?: boolean }
  tested?: { commit: string; base?: string; tree: string; ref?: string; with: number[] }
  unjoin?: string
  back?: string
}

export type Quest = {
  /** Outgoing views only, resolved against the reader's access. */
  attribution?: QuestAttribution[]
  id: string
  n: number
  project: string
  /** Owner's UTC instant in milliseconds and chosen IANA time zone. Null records a clear. */
  deadline?: { at: number; zone: string } | null
  deadlineRev?: number
  deadlineAlert?: {
    rev: number
    episode: number
    late: boolean
    forecastAt?: number
    dependencyN?: number
    warnedAt?: number
  }
  /** Its hour: at most 60 minutes from posting to live. */
  clock?: import("./clock.ts").Clock
  /** What did not fit into the hour, and the quest that does it next. */
  rest?: { quest?: number; what: string[] }
  /** Optional campaign grouping related quests. */
  campaign?: { id: string; name: string; order: number }
  title: string
  goal: string
  /** The goal as it was before it got better. Then `goal` says first what is different now. */
  wish?: string
  /** What was added to improve it: what is different, the exact words, and who said them. `from`: the quest that was joined into it. */
  better?: { at: number; text: string; words: string; by?: string; from?: string; notes?: string[] }[]
  /** Others who asked for the same. */
  also?: string[]
  /** Number of the quest that does this now. */
  joined?: number
  /** Quests that were joined into this one, kept even if their `better` entry rolls off or is separated. */
  joinedFrom?: string[]
  /** The exact words of the person, and what was added later. */
  words?: string[]
  /** How many old words were cut off at the front of words (which keeps only the last 30). */
  wordsCut?: number
  /** How many of the first `words` are the wish of the whole campaign and not of this quest alone. */
  whole?: number
  /** Fast lane for one clear riskless result in one area, with the test and guide it needs. */
  small?: boolean
  /** Timestamp of the first message this quest was made from. */
  wished?: number
  /** Recorded when a small quest leaves the fast lane for the normal way. */
  large?: { why: string; branch?: string; at: number }
  /** Main commit this quest was joined with. */
  onto?: string
  media?: string[]
  by?: string
  state: QuestState
  /** Where a paused quest goes on. */
  before?: QuestState
  /** What it waits for, or why it is stuck. */
  why?: string
  /** Waits for the owner to choose a model. */
  wants?: { tier: Tier; model: string; models: { model: string; until?: number }[] }
  /** What the owner chose for this quest. */
  instead?: Partial<Record<Tier, string>>
  /** Models chosen by the owner for this quest alone. */
  own?: Partial<Record<Tier, string>>
  /** When it first could begin to work. */
  ready?: number
  /** Numbers of the quests it waits for. */
  behind?: number[]
  /** Numbers in `behind` that are stuck. */
  behindStuck?: number[]
  /** Numbers in `behind` that currently wait for the owner (not stuck). */
  behindOwner?: number[]
  /** Monotonic wait counter on this quest. */
  waitSeq?: number
  /** Currently open wait, persisted so restarts neither lose nor repeat messages. */
  wait?: QuestWait
  /** Identity of the current stuck or stopped episode, saved with the state itself. */
  outcomeId?: string
  /** Monotonic notice counter for about() messages, independent of event truncation. */
  noticeSeq?: number
  /** Consecutive step errors persisted across restarts. */
  stepFails?: StepFails
  /** Consecutive cleanup errors persisted across restarts. */
  finishFails?: StepFails
  /** Numbers in `behind` that were stopped. */
  behindStopped?: number[]
  /** Numbers of quests that must be on main before this one is planned. */
  after?: number[]
  /** Set on every quest that came from a Leader's cut: id of the cut quest, the whole wish's goal before the cut, and how many leading `words` belong to the whole wish. */
  part?: { from: string; goal: string; words: number }
  /** True once the current Leader thread was already asked once to cut a big plan. */
  cutAsked?: boolean
  anyway?: boolean
  /** Missing on older quests means normal. */
  priority?: QuestPriority
  priorityReason?: string
  /** First among ordinary starts in this workspace only. */
  projectFirst?: boolean
  /** Marked "This one first": when it was marked, and numbers of unbegun quests that moved up with it. */
  first?: { at: number; with: number[] }
  /** Number of the marked quest that this quest moved up for. */
  firstFor?: number
  pushed?: number
  /** Written with the finish only after the release and live page were verified. */
  liveProof?: { commit: string; at: number; target: number }
  /** What was tried before the new plan. */
  replanned?: string
  /** Failed tasks of the first plan kept in full for the God if the second plan fails too. */
  lostTasks?: LostTask[]
  /** The God's automatic repair state while this quest is stuck (and counts kept across tries). */
  help?: QuestHelp
  /** Case keys already looked into by the God (newest 50), so restarts never wake twice for the same case. */
  looked?: string[]
  /** Keys of slow steps (`${kind}:${thread}`) that the God or the owner let go on, so the clock does not replace them (newest 50). */
  goOn?: string[]
  /** When a slow step that went on is looked at again, and how often it went on (newest 50). */
  relook?: Record<string, { at: number; n: number }>
  /** Replaced agents whose stop is not confirmed yet. */
  stopping?: Run[]
  /** Per-step timestamps where the God restarted a step (resets endedTwice for that step without a 'resumed' event). */
  twiceReset?: Record<string, number>
  /** Short optional guidance from the God for the next Leader, Angel or check start; cleared once that step has a result. */
  godNote?: QuestGodNote
  /** The God's words for the next Leader when replanning smaller. */
  advice?: string
  /** Id of the stuck quest that this urgent Ichor quest was made for. */
  fault?: string
  /** Set at posting time, before a Leader or another report can see the repair. */
  repairFor?: { key: string; sources: string[] }
  shots?: Shot[]
  /** The lasting Leader who took it, and whether the God gave it. */
  hero?: string
  /** Fixed by the first accepted plan, even if all its tasks are later replaced. */
  reviewOnly?: boolean
  plan?: { summary: string; gets?: string; sigil?: { subject: SubjectId; act: ActId; ground: GroundId }; tests: string[]; risks: string[]; assumed: string[]; hard?: number; judge?: string }
  /** What was built, from the judge or from the done tasks. */
  built?: string
  /** What customers will notice, in one plain sentence from the Angel. */
  customers?: string
  /** What the real changes touch, read from Git at `commit` before "Go live". */
  notice?: QuestNotice
  /** Where the person sees the result, from the judge. */
  look?: string
  leader?: Run
  judge?: Run
  /** Short helper check after a passed Judge and a clean merge with main. */
  short?: { judged: string; by?: Run; tries?: number; checks?: number; commit?: string; files?: { shared: string[]; quest: string[]; main: string[] } }
  round: number
  /** How often it was brought together with what others changed meanwhile. */
  merges?: number
  evidence?: string[]
  /** Base commit on main before the quest's changes, kept so diffs work after branches are deleted. */
  base?: string
  /** Proofs run at the quest's joined commit. */
  proofs?: Proof[]
  /** Judge's check of each numbered wish, and which proofs back it. */
  asked?: {
    of: number; what: string; there: boolean; saw: string; proofs?: string[]
    /** Half-open UTF-16 offsets in the trimmed numbered wish. */
    promises?: { start: number; end: number; proofs: string[] }[]
  }[]
  commit?: string
  /** Per-repository commits, bases, and release states for multi-repo quests. */
  repos?: Record<string, QuestRepoState>
  /** What broke on the live page since this is there. The owner decides whether it is taken back. */
  broke?: { saw: string[]; at: number }
  /** It is to be taken back from the main branch now. */
  backWanted?: boolean
  /** The owner takes it back, or has done so. */
  undo?: Undo
  /** The quest's own last commit, when `commit` is the one that it reached main with, together with others. */
  tip?: string
  /** Every agent that worked on this quest (at most 120). Stripped from browser sockets. */
  agents?: AgentRun[]
  /** Files that it changes, to notice when two quests touch the same. */
  files?: string[]
  /** Stable outcome identities within each originating note. */
  sourceItems?: Array<{ note: string; key: string }>
  /** The notes that it was made from. */
  notes?: string[]
  learned?: { memory: string[]; skills: { name: string; text: string }[] }
  helped?: string[]
  /** What the judge found, round by round. */
  found?: string[]
  /** Findings from the Judge and short check, kept in full with lasting numbers. */
  findings?: Finding[]
  /** Must findings that no repair task has got yet (kept when stuck on rounds). */
  left?: { findings: number[]; files?: string[]; tested?: boolean }
  /** Number of the quest made from open "later" findings. */
  laterQuest?: number
  /** What a quest that only looks found. `built` is `short`. */
  report?: Report
  /** Leaders or judges that gave nothing usable. */
  tries?: number
  /** How many Leaders and judges were started. It names their branches, so a start repeated after a crash finds the first one. */
  starts?: number
  /** The Leader has its points and is free; then the threads and branches are cleared away. */
  closed?: boolean
  cleaned?: boolean
  cleanup?: Cleanup
  at: number
  ended?: number
  events?: Happened[]
  /** Only in what a member is sent: what they may do with it. Never stored. Without it one may do all. */
  may?: ActionWhat[]
  /** Path of this quest's delivery plan record in the God's own folder. */
  planFile?: string
  /** Questions asked by agents of this quest, waiting for or answered by the owner or God. */
  questions?: Question[]
}

export type Suggestion = { title: string; goal: string; quest?: number }
export type Report = { short: string; text: string; ref?: string; suggests: Suggestion[]; parts?: { title: string; model?: string; text: string; ref?: string }[] }

export type Role = "scout" | "builder" | "tester" | "repair"
export type Task = {
  id: string
  quest: string
  n: number
  /** Repository id in the workspace that this task operates on (omitted = primary repository). */
  repo?: string
  title: string
  /** What this task is for, in one plain sentence. */
  plain?: string
  brief: string
  role?: Role
  model?: string
  /** How this task's model was decided: owner override, Teach rule, or automatic routing. */
  modelSource?: "owner" | "rule" | "automatic"
  /** Short plain reason why this model was chosen or why routing waited. */
  modelWhy?: string
  /** The owner's rule by which the model was chosen. */
  rule?: RuleMark
  /** Set when another model does it than the rule names. */
  stands?: Stands
  /** How the judge knows that it is done. */
  done_means?: string
  /** How this task is proven, named before the work begins. */
  prove?: Prove[]
  /** Proofs run by Ichor for this task. */
  proofs?: Proof[]
  /** Base commit on the quest branch before this task's changes, kept for proving and diffs after branches are deleted. */
  base?: string
  files?: string[]
  after: number[]
  /** Put behind task n by the engine because both change this file. */
  held?: { n: number; file: string }[]
  state: "waiting" | "running" | "done" | "stuck"
  run?: Run
  check?: Run
  checked?: string
  notes?: string[]
  tries: number
  tried?: string[]
  commit?: string
  /** Per-repository commits, bases, and release states for multi-repo quests. */
  repos?: Record<string, QuestRepoState>
  /** One plain sentence describing the result of this task. */
  result?: string
  summary?: string
  summaryRef?: string
  /** Things a scout found worth doing. */
  suggests?: Suggestion[]
  why?: string
  /** Consecutive step errors persisted across restarts. */
  stepFails?: StepFails
  /** Owner-only projection when this task is held for recovery review. Never stored or sent to members. */
  recoveryHold?: TaskRecoveryHold
}

/** Something learned. Only what a check can point at. */
export type Memory = { id: string; text: string; from?: string; at: number; used?: number; said?: boolean }
export type Skill = { id: string; name: string; text: string; tried: number; at: number; from?: string }
/** A lasting Leader. The level comes from delivered quests, tried skills and memory that helped. */
export type Leader = { id: string; project: string; name: string; field: string; named?: "leader" | "owner"; avatar: number; xp: number; level: number; delivered: number; memory: Memory[]; skills: Skill[]; at: number; quest?: string; rested?: number; /** Quests that already counted, so that none counts twice. */ done?: string[]; archived?: number }

/** The board where the Leaders of a workspace talk. */
export type Tavern = { id: string; project: string; quest?: string; from: string; kind: "leader" | "ichor" | "you" | "god"; text: string; at: number }

export type User = { id: string; name: string; email: string; role: "owner" | "guest" | /** Only in what the page is told of the one who looks: somebody who belongs to a God. Never stored. */ "member"; at: number; seen?: number; feast?: number; looked?: Record<string, number>; inboxPriority?: Record<string, 1 | 2>; inboxSnoozes?: InboxSnooze[]; godCaptionStyle?: "fold" | "flag" }
/** What is left of the rooms, until `move.ts` has made each a part of its God. */
export type Room = { id: string; name: string; members: string[]; gods: string[]; archived?: number; expected?: string[]; moved?: number }
export type Film = { stills: { id: string; at: number }[]; words?: string; missing?: string[]; length?: number }
/** A recording whose text comes later, because the speech service was away or used up. */
export type LateVoice = {
  /** Who sent it, and whether that was the owner: their words are known then. */
  by: string
  owner?: boolean
  project?: string
  /** The oldest comes first, and after seven days it is given up. */
  since: number
  /** The text, when it was there before the message. */
  text?: string
}
export type Media = { id: string; name: string; type: string; size: number; by: string; at: number; project?: string; kind?: FileKind; odd?: string; macros?: boolean; film?: Film; of?: string; voice?: boolean | LateVoice; words?: string; hearing?: number; hearingParts?: { of: number; parts: Record<number, { text: string; overlapped: boolean }> }; seconds?: number; peaks?: number[]; ownerOnly?: boolean }

/** One run of care, thread cleanup, or a fresh-start memory clear, and how to take it back. */
export type Routine = {
  routineModel?: string
  /** Actual request for this attempt, independent of a saved choice or confirmation. */
  routineRequestedModel?: string
  routineLaunch?: { server: string; branch: string; title: string; model: string; submitted?: boolean }
  id: string
  project: string
  kind: "tidy" | "improve" | "fresh" | "threads"
  state: "running" | "done" | "failed" | "undone" | "interrupted"
  slot?: number
  manual?: boolean
  restartAttempt?: number
  pausedForDeploy?: true
  retryAt?: number
  /** Present only on quest lifecycle history, never a scheduled slot. */
  lifecyclePending?: NonNullable<Routine["threads"]>
  resumes?: string
  threadProgress?: { root: string; completed: string[] }
  pendingThread?: { server: string; thread: string; title: string; own?: boolean }
  run?: Run
  at: number
  ended?: number
  undoneAt?: number
  changes?: string[]
  why?: string
  undo?: { kind: Kind; doc: unknown }[]
  threads?: { server: string; thread: string; title: string; own?: boolean }[]
  folder?: { save: string }
  seen?: string
}

export type When = { days: number[]; at: string } | { days: number[]; every: number; from?: string; to?: string }
/** One recurring wish of the owner, sent to the workspace's God on schedule. */
export type Habit = { tidyOnly?: true; model?: string; id: string; project: string; text: string; by: string; on: boolean; tz: string; when: When; at: number; last?: number; next?: number; skipped?: string }

export type TodoWhen = { now: true } | { at: number } | { after: string } | { with: string }
export type TodoDueWhy = "now" | "time" | "live" | "stopped" | "old"
export type TodoDue = { at: number; why: TodoDueWhy; quest?: string; note?: string }
export type TodoLine = { what: "added" | "changed" | "done" | "dropped" | "due"; text: string }
/** One item on a God's own to-do list. */
export type Todo = {
  id: string
  project: string
  text: string
  by: "god" | "you"
  from?: string
  /** Temporary entry while an incoming owner wish awaits classification or clarification. */
  pendingWish?: true
  /** Original wording for recognizing a replay from the same note after a rename. */
  sourceText?: string
  state: "open" | "done" | "dropped"
  when?: TodoWhen
  /** One pending attempt for a new undated owner request, including its open wake. */
  pickup?: true
  order: number
  at: number
  changed: number
  due?: TodoDue
  asked?: number
  touched?: number
  news?: string
  ended?: number
  closed?: string
}

export type ScheduleId = "memory" | "learn" | "threads"
export type SchedulePlace = { waits?: { since: number; why: string }; skipped?: { at: number; why: string } }
export type ScheduleOwn = { at: number; quiet: number; days: number; why?: string }
/** One built-in schedule owned by Ichor: memory tightening, learning, or clearing away threads. */
export type Schedule = {
  model?: string
  id: ScheduleId
  on: boolean
  tz: string
  when: When
  from: number
  slot?: number
  next?: number
  last?: number
  said?: string
  places?: Record<string, SchedulePlace>
  keep?: string[]
  own?: Record<string, ScheduleOwn>
}

/** What is special for one workspace about rented machines. What is missing is as for all. */
export type WorkspaceRent = {
  /** Its own rules. `on: false` means that it rents nothing. */
  own?: Partial<Settings["rent"]>
  /** Never the key itself: whether it has an own one, how many machines still run with an older one, and what is wrong with that. */
  key?: { own: boolean; old?: number; why?: string }
  /** What it has spent, and why it rents nothing more now. */
  state?: { at: number; day_usd: number; month_usd: number; balance_usd?: number; why?: string; owner?: boolean; since?: number; limit?: RentLimit }
}

/** One tool of a rented machine: its version, and why it does not work when it does not. */
export type Tool = { name: string; version?: string; why?: string }
/** The image that rented machines of one account start from. `use` is the last one that passed its test. */
export type RentImage = {
  use?: string; mark?: string; at?: number; tested?: number; tools?: Tool[]; tried?: number
  /** A required client reported a provider cooldown. This also delays the daily image trial. */
  trialAfter?: number
  /** Of the files in deploy/rent that it was last tried with. */
  recipe?: string
  building?: { id: string; mark: string; at: number }
  bad?: { at: number; mark: string; why: string; /** One further trial of this exact revision after a provider interruption. */ retry?: { use: string; after: number } }
}

export type Settings = {
  id: "main"
  /** Rented machines at Agent 37. */
  rent: { on: boolean; /** Until 25 December 2026 the most machines at once. Only money limits them now. */ most?: number; day_usd: number; month_usd: number; /** What Agent 37 calls the kind of machine. Missing means "default". */ type?: RentType; cpu: number; memory_gb: number; disk_gb: number; idle_min: number; delete_days: number; /** What they are used for. Missing means both. */ use?: "both" | "tests" | "write"; /** At once and beside the own servers, not only when those are busy. */ always?: boolean; adaptive?: boolean; /** So many seconds work waits for an own server first. */ wait_s?: number; /** The most that all workspaces together may spend. Missing means as much as one. */ all_day_usd?: number; all_month_usd?: number }
  /** By the id of the workspace. */
  rents?: Record<string, WorkspaceRent>
  /** By the id of the key of Agent 37, "shared" for the shared one. */
  rent_images?: Record<string, RentImage>
  /** What was spent, and what is left, as Agent 37 says it. */
  rent_state?: { at: number; balance_usd?: number; day_usd: number; month_usd: number; why?: string; halted?: boolean; owner?: boolean; since?: number; /** GB of memory that the account may have awake at once. */ memory_gb?: number; /** The part that belongs to no workspace: from before each had its own count. */ before?: { day_usd: number; month_usd: number } }
  /** The rules about models for all Gods. Missing means the first ones, `START` in teach.ts. */
  teach?: TeachRule[]
  /** The last try of a made-up wish. */
  teachTry?: TeachTry
  /** Models that have reached their limit. */
  limits?: { model: string; until: number }[]
  /** Models the owner starred as favourites. Until set, server favourites count. */
  stars?: string[]
  /** The owner's own speech word list (canonical spelling and "heard as" variants). Never sent to guests. */
  words?: Word[]
  /** Git address of the God's own folder. Empty or missing means off. */
  home?: string
  /** The last versions of Ichor that ran, the newest first, and what was new in each. */
  versions?: { version: string; at: number; news?: string[] }[]
}

export type Docs = { server: Server; project: Project; message: Message; quest: Quest; task: Task; leader: Leader; tavern: Tavern; user: User; room: Room; media: Media; routine: Routine; habit: Habit; schedule: Schedule; todo: Todo; settings: Settings }
export type Kind = keyof Docs
export type Change = { [K in Kind]: { kind: K; doc: Docs[K]; created?: K extends "quest" ? true : never } }[Kind] | { kind: Kind; gone: string }
