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

export type Server = {
  id: string
  ssh: string | null
  on: boolean
  only?: "gods"
  proxied?: true
  load?: Load
  quiet?: string
  ill?: Record<string, import("./ill.ts").Ill>
  other?: number
  rentalRecovery?: { mode: "backup" | "parked"; revision: string }
  rented?: { instance: string;  retire?: true; sleepCycle?: string; sleepProof?: string[]; state: "making" | "awake" | "asleep" | "leaving"; made: number; idle_since?: number;  recovered?: boolean;  recoveryUntil?: number; pinged?: number; why?: string;  project?: string;  size?: Size;  from?: string;  answers?: Record<string, number>;  modelRetryAt?: Record<string, number>;  key?: string;  shop?: boolean;  job?: string;  more?: boolean;  drain?: boolean;  used?: { today: number; now?: number; tests: number; usd: number };  net?: { ip?: string; why?: string; at: number } }
  quietThreads?: { on: boolean; days: number }
  agent?: { metrics?: import("./agents/machine-metrics.ts").MachineMetrics; joined: number; connected?: boolean; seen?: number; version?: string; only?: boolean; revoked?: true; why?: string }
}
export type Load = { at: number; online: boolean; cores: number;  load1: number; freeGb: number; totalGb: number; diskGb?: number; turns?: number; error?: string; proofHoldUntil?: number }

export type Tier = "god" | "leader" | "party" | "judge" | "helper"
export type TeachRule = { id: string; model?: string; families?: Family[]; name: string; for: string; examples: string[] }
export type RuleMark = { id: string; name: string; for: string }
export type Stands = { for: string; why: "limit" | "allow" | "server" }
export type TeachPart = { what: string; model: string; rule?: RuleMark; stands?: Stands }
export type TeachTry = { id: string; project: string; wish: string; at: number; state: "asking" | "done" | "failed"; parts?: TeachPart[]; by?: string; why?: string }
export type LogoFile = { id: string; type: string; size: number; w?: number; h?: number;  path?: string }
export type Logo = {
  pick: "auto" | "file" | "own" | "none"
  show?: LogoFile
  icon?: LogoFile
  found?: LogoFile
  list?: LogoFile[]
  own?: LogoFile
  mark?: string
  commit?: string
  repos?: Record<string, QuestRepoState>
  at?: number
}

export type Fresh = { id: string; at: number; kept?: number; routine?: string }

export type ProjectRepo = {
  id: string
  name: string
  url: string
  branch: string
  live?: string
}

export type Project = {
  id: string
  name: string
  url: string
  branch: string
  repos?: ProjectRepo[]
  rule: "any" | "only" | "but"
  servers: string[]
  push: "alone" | "ask"
  live?: string
  models: Record<Tier, string>
  voiceDelivery?: Record<string, "transcript" | "audio">
  partyOrder?: "auto" | "configured"
  allowed?: Partial<Record<Tier, string[]>>
  routing?: string
  teach?: TeachRule[]
  care?: boolean
  fallback?: "auto" | "ask"
  memory?: Memory[]
  god?: Run
  tried?: Tried & { commit: string }
  backs?: number[]
  backCheck?: { commit: string; quests: number[]; saw: string[]; at: number; asked?: true }
  godTurns?: GodTurn[]
  memberGod?: Run
  reading?: string[]
  turns?: Record<string, RunTurn>
  godWait?: { key: string; since: number; seq: number; owner: boolean; notes: string[]; notice?: string }
  godWaitSeq?: number
  logo?: Logo
  after?: import("./after.ts").After
  archived?: number
  folder?: string
  fresh?: Fresh[]
  leaving?: Run[]
  members?: string[]
  owners?: string[]
  projectOwner?: boolean
  peopleRev?: number
  expected?: string[]
  expectedOwners?: string[]
  was?: string[]
  names?: string[]
  named?: number
  todoMissed?: string[]
}

export type AbilityKey = "steer" | "leader" | "small" | "tell" | "routines" | "remember" | "folder" | "cut" | "shared" | "todo"

export type RunTold = {
  questChat?: string
  recoveryOnly?: true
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
  teach?: string
  repos?: string
  folder: string
  chat?: number
}

export type RefusedSave = {
  path: string
  error: string
  secret?: boolean
  forbidden?: boolean
  badPath?: boolean
  malformed?: boolean
  textHash?: string
  lineHashes?: string[]
}

export type FollowUp =
  | { kind: "read"; targets: string[]; last: boolean }
  | { kind: "read-refused"; why: string; usedUp: boolean }
  | { kind: "save-refused"; forbidden: boolean; secret: boolean; fixable: boolean }
  | { kind: "answer-only" }
  | { kind: "near"; what: string[] }

export type Held = Pick<Quest, "priority" | "priorityReason" | "sourceItems"> & { title: string; goal: string; words: string[]; media?: string[]; by?: string; hero?: string; notes: string[]; small?: boolean; wished?: number; near: number; nearId?: string;  chain?: string }

export type PendingFollow = {
  follow: FollowUp
  notes: string[]
  seen?: string
  runCount?: number
  tries?: number
  retryAt?: number
  at?: number
}

export type TurnDone = {
  quests?: { n: number; questId?: string; title: string; notes: string[] }[]
  steers?: { quest: number; questId?: string; resultId?: string; do: string; text?: string; notes: string[] }[]
  answers?: { quest: number; question: string; note: string }[]
  saved?: SavedFile[]
  saveKeys?: string[]
  remember?: string[]
  routines?: string[]
  schedules?: string[]
  tell?: { god: string; text: string }[]
  todos?: { id: string; what: "added" | "changed" | "done" | "dropped"; text: string }[]
}

export type RunTurn = {
  notes: string[]
  started: number
  reads: number
  readStopped?: string
  saveRetries: number
  saveStopped?: boolean
  done: TurnDone
  refused: RefusedSave[]
  pending?: PendingFollow
  follow?: FollowUp
  held?: Held[]
  asked?: boolean
  talked?: boolean
  missed?: number
  toolAsks?: number
}

export type LiveLook = { path?: string; words?: string }
export type TryCheck = { what: "page" | "signin" | "chat" | "board" | "look"; ok: boolean; saw: string }
export type Tried = { at: number; how: "browser" | "plain"; checks: TryCheck[] }

export type Went = { media: string; way: "sound" | "words" | "none"; model: string; why?: string }

export type Run = { server: string;  here?: string; from?: string; thread: string; link: string; model: string;  picked?: string;  repo?: string; branch?: string; started: number; ended?: number;  seen?: string;  seenCount?: number;  toolAsked?: string[];  toolAsking?: boolean;  heard?: number;  asked?: { state: "sending" | "sent"; count?: number; since?: number };  told?: RunTold;  turn?: RunTurn;  heardNews?: Record<string, string>;  heardMissed?: string[]; went?: Went[] }

export type AgentRole = "leader" | "builder" | "scout" | "tester" | "repair" | "check" | "judge" | "short"
export type AgentState = "running" | "done" | "failed" | "lost" | "stopped"

export type AgentRun = {
  thread: string
  role: AgentRole
  n?: number
  round?: number
  server: string
  model: string
  repo?: string
  branch?: string
  started: number
  ended?: number
  state: AgentState
  why?: string
  transcript?: string
  size?: number
  cut?: boolean
}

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

export type ReplyRef = {
  message?: string
  quest?: string
  project?: string
  from: "you" | "god" | "quest"
  by?: string
  text: string
  files?: number
}

export type CiteChange = {
  view: string
  path: string
  line: number
  to?: number
  side: "new" | "old"
  commit?: string
  repos?: Record<string, QuestRepoState>
}

export type Cite = {
  message?: string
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

export type BecameKind = "quest" | "steer" | "same" | "answer" | "dropped"

export type Message = {
  awaitingLink?: true
  coverage?: {
    items: Array<{ key: string; quote: string; state: "created" | "reused" | "pending" | "refused"; questId?: string; reason?: string }>
    remaining: string[]
    unlisted?: string[]
    started: number
  }
  routineModel?: string
  routineRequestedModel?: string
  routineUsedModel?: string
  routineLaunch?: { server: string; branch: string; title: string; model: string; submitted?: boolean; started?: number }
  id: string
  project: string
  from: "you" | "god"
  by?: string
  text: string
  media?: string[]
  projectAnswerTo?: string
  conversationAnswer?: { name: string; role: "global-owner" | "project-owner" | "member" }
  re?: ReplyRef
  cites?: Cite[]
  at: number
  note?: "open" | "done"
  became?: { kind: BecameKind; replyId?: string; quest?: string; why?: string;  also?: { kind: BecameKind; quest: string }[] }
  missed?: number
  state?: "failed"
  quest?: string
  notice?: { kind: "message" | "progress" | "warning" | "request"; quest?: string }
  question?: string
  hops?: number
  back?: boolean
  asks?: boolean
  turn?: number
  to?: string
  other?: string
  wishes?: string[]
  answers?: string[]
  options?: QuestionOption[]
  multi?: boolean
  suggestion?: AnswerSuggestion
  about?: string
  questChat?: string
  habit?: string
  tidyOnly?: true
  manualHabit?: true
  suggest?: Suggest
  saved?: SavedFile[]
  done?: TurnDone
  went?: Went[]
  wake?: { quest: string; n: number }
  todo?: { id: string; why: TodoDueWhy }
  todos?: TodoLine[]
  todoOnly?: boolean
  ownerOnly?: boolean
  ownerAction?: string
  retrySeq?: number
}

export type QuestState = "posted" | "planning" | "asking" | "working" | "judging" | "pushing" | "push?" | "going" | "delivered" | "stopped" | "stuck" | "paused"
export type Finding = {
  n: number
  failedCheck?: string
  text: string
  plain?: string
  weight: "must" | "later"
  rounds: number[]
  open: boolean
  quest?: number
  wishes?: number[]
}
export type Shot = { id: string; what: string; by: "judge" | "builder"; n?: number; pair?: "before" | "after" }
export type TouchArea = "payments" | "taxes" | "signin" | "data"
export type TouchAnswer = "yes" | "unsure" | "no"
export type TouchCheck = {
  state: TouchAnswer
  reason: string
  files?: string[]
}
export type TakeBackAnswer = "yes" | "partly" | "no" | "unsure"
export type QuestNotice = {
  commit: string
  at: number
  areas: Record<TouchArea, TouchCheck>
  takeBack: { state: TakeBackAnswer; reason: string }
  incomplete?: string
}
export type Prove = {
  run?: string
  exit?: number
  minutes?: number
  before?: boolean
  files?: string[]
  picture?: string
  page?: string
  why?: string
  repo?: string
}
export type ProofFile = {
  path: string
  blob?: string
}
export type ProofCache = "fresh" | "store" | "inflight" | "server"
export type ProofRun = {
  key: string
  comparisonMain?: string
  commit: string
  requested?: string
  tree: string
  code: number | null
  late?: boolean
  error?: string
  files?: ProofFile[]
  from?: string
  reused?: boolean
  cache?: ProofCache
  cacheFrom?: string
  ms: number
  at: number
  server: string
  last: string
  out?: string
}
export type Proof = {
  id: string
  n?: number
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
  n: number
  key: string
  cause?: WaitCause
  owner?: boolean
  group?: string
  rentWhy?: string
  at: number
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
  answerActions?: string[]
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
  key?: string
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
  line: string
  fromHistory?: boolean
  reasons?: [string, string]
  causes?: ["answer" | "server", "answer" | "server"]
  run?: Run
}

export type QuestHelpPending = {
  n: number
  do: "repair" | "model" | "owner" | "smaller"
  text: string
  tier?: Tier
  model?: string
  reply?: string
  unread?: number
  nextAt?: number
}

export type QuestHelp = {
  state: "looking" | "waiting" | "asked"
  n: number
  reasons: { key: string; tries: number }[]
  total: number
  mustAsk?: boolean
  blocked?: { n: number; since: number; ticks: number; why: string }
  after?: number
  afterId?: string
  repairKey?: string
  forIchor?: boolean
  until?: number
  then?: QuestHelpThen
  question?: string
  tried?: QuestHelpTried[]
  case?: QuestHelpCase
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
  main: string
  can: "yes" | "clash" | "unknown"
  newer: { n?: number; title: string }[]
  more?: number
  data: "yes" | "unsure" | "no"
  payments: "yes" | "unsure" | "no"
  with?: { n: number; title: string }[]
}
export type Undo = {
  state: "looking" | "asks" | "taking" | "taken" | "bringing"
  at: number
  found?: UndoFound
  back?: string
  made?: number
  seen?: boolean
  bad?: boolean
  why?: string
  words?: string
}

export type QuestPriority = "critical" | "high" | "normal" | "low"

export type QuestAttribution = { role: "requester" | "creator" | "contributor"; by: string; at: number }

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
  attribution?: QuestAttribution[]
  id: string
  n: number
  project: string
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
  clock?: import("./clock.ts").Clock
  rest?: { quest?: number; what: string[] }
  campaign?: { id: string; name: string; order: number }
  title: string
  goal: string
  wish?: string
  better?: { at: number; text: string; words: string; by?: string; from?: string; notes?: string[] }[]
  also?: string[]
  joined?: number
  joinedFrom?: string[]
  words?: string[]
  wordsCut?: number
  whole?: number
  small?: boolean
  wished?: number
  large?: { why: string; branch?: string; at: number }
  onto?: string
  media?: string[]
  by?: string
  state: QuestState
  before?: QuestState
  why?: string
  wants?: { tier: Tier; model: string; models: { model: string; until?: number }[] }
  instead?: Partial<Record<Tier, string>>
  own?: Partial<Record<Tier, string>>
  ready?: number
  behind?: number[]
  behindStuck?: number[]
  behindOwner?: number[]
  waitSeq?: number
  wait?: QuestWait
  outcomeId?: string
  noticeSeq?: number
  stepFails?: StepFails
  finishFails?: StepFails
  behindStopped?: number[]
  after?: number[]
  part?: { from: string; goal: string; words: number }
  cutAsked?: boolean
  anyway?: boolean
  priority?: QuestPriority
  priorityReason?: string
  projectFirst?: boolean
  first?: { at: number; with: number[] }
  firstFor?: number
  pushed?: number
  liveProof?: { commit: string; at: number; target: number }
  replanned?: string
  lostTasks?: LostTask[]
  help?: QuestHelp
  looked?: string[]
  goOn?: string[]
  relook?: Record<string, { at: number; n: number }>
  stopping?: Run[]
  twiceReset?: Record<string, number>
  godNote?: QuestGodNote
  advice?: string
  fault?: string
  repairFor?: { key: string; sources: string[] }
  shots?: Shot[]
  hero?: string
  reviewOnly?: boolean
  plan?: { summary: string; gets?: string; sigil?: { subject: SubjectId; act: ActId; ground: GroundId }; tests: string[]; risks: string[]; assumed: string[]; hard?: number; judge?: string }
  built?: string
  customers?: string
  notice?: QuestNotice
  look?: string
  leader?: Run
  judge?: Run
  short?: { judged: string; by?: Run; tries?: number; checks?: number; commit?: string; files?: { shared: string[]; quest: string[]; main: string[] } }
  round: number
  merges?: number
  evidence?: string[]
  base?: string
  proofs?: Proof[]
  asked?: {
    of: number; what: string; there: boolean; saw: string; proofs?: string[]
    promises?: { start: number; end: number; proofs: string[] }[]
  }[]
  commit?: string
  repos?: Record<string, QuestRepoState>
  broke?: { saw: string[]; at: number }
  backWanted?: boolean
  undo?: Undo
  tip?: string
  agents?: AgentRun[]
  files?: string[]
  sourceItems?: Array<{ note: string; key: string }>
  notes?: string[]
  learned?: { memory: string[]; skills: { name: string; text: string }[] }
  helped?: string[]
  found?: string[]
  findings?: Finding[]
  left?: { findings: number[]; files?: string[]; tested?: boolean }
  laterQuest?: number
  report?: Report
  tries?: number
  starts?: number
  closed?: boolean
  cleaned?: boolean
  cleanup?: Cleanup
  at: number
  ended?: number
  events?: Happened[]
  may?: ActionWhat[]
  planFile?: string
  questions?: Question[]
}

export type Suggestion = { title: string; goal: string; quest?: number }
export type Report = { short: string; text: string; ref?: string; suggests: Suggestion[]; parts?: { title: string; model?: string; text: string; ref?: string }[] }

export type Role = "scout" | "builder" | "tester" | "repair"
export type Task = {
  id: string
  quest: string
  n: number
  repo?: string
  title: string
  plain?: string
  brief: string
  role?: Role
  model?: string
  modelSource?: "owner" | "rule" | "automatic"
  modelWhy?: string
  rule?: RuleMark
  stands?: Stands
  done_means?: string
  prove?: Prove[]
  proofs?: Proof[]
  base?: string
  files?: string[]
  after: number[]
  held?: { n: number; file: string }[]
  state: "waiting" | "running" | "done" | "stuck"
  run?: Run
  check?: Run
  checked?: string
  notes?: string[]
  tries: number
  tried?: string[]
  commit?: string
  repos?: Record<string, QuestRepoState>
  result?: string
  summary?: string
  summaryRef?: string
  suggests?: Suggestion[]
  why?: string
  stepFails?: StepFails
  recoveryHold?: TaskRecoveryHold
}

export type Memory = { id: string; text: string; from?: string; at: number; used?: number; said?: boolean }
export type Skill = { id: string; name: string; text: string; tried: number; at: number; from?: string }
export type Leader = { id: string; project: string; name: string; field: string; named?: "leader" | "owner"; avatar: number; xp: number; level: number; delivered: number; memory: Memory[]; skills: Skill[]; at: number; quest?: string; rested?: number;  done?: string[]; archived?: number }

export type Tavern = { id: string; project: string; quest?: string; from: string; kind: "leader" | "ichor" | "you" | "god"; text: string; at: number }

export type User = { id: string; name: string; email: string; role: "owner" | "guest" |  "member"; at: number; seen?: number; feast?: number; looked?: Record<string, number>; inboxPriority?: Record<string, 1 | 2>; inboxSnoozes?: InboxSnooze[]; godCaptionStyle?: "fold" | "flag" }
export type Room = { id: string; name: string; members: string[]; gods: string[]; archived?: number; expected?: string[]; moved?: number }
export type Film = { stills: { id: string; at: number }[]; words?: string; missing?: string[]; length?: number }
export type LateVoice = {
  by: string
  owner?: boolean
  project?: string
  since: number
  text?: string
}
export type Media = { id: string; name: string; type: string; size: number; by: string; at: number; project?: string; kind?: FileKind; odd?: string; macros?: boolean; film?: Film; of?: string; voice?: boolean | LateVoice; words?: string; hearing?: number; hearingParts?: { of: number; parts: Record<number, { text: string; overlapped: boolean }> }; seconds?: number; peaks?: number[]; ownerOnly?: boolean }

export type Routine = {
  routineModel?: string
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
export type Habit = { tidyOnly?: true; model?: string; id: string; project: string; text: string; by: string; on: boolean; tz: string; when: When; at: number; last?: number; next?: number; skipped?: string }

export type TodoWhen = { now: true } | { at: number } | { after: string } | { with: string }
export type TodoDueWhy = "now" | "time" | "live" | "stopped" | "old"
export type TodoDue = { at: number; why: TodoDueWhy; quest?: string; note?: string }
export type TodoLine = { what: "added" | "changed" | "done" | "dropped" | "due"; text: string }
export type Todo = {
  id: string
  project: string
  text: string
  by: "god" | "you"
  from?: string
  pendingWish?: true
  sourceText?: string
  state: "open" | "done" | "dropped"
  when?: TodoWhen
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

export type WorkspaceRent = {
  own?: Partial<Settings["rent"]>
  key?: { own: boolean; old?: number; why?: string }
  state?: { at: number; day_usd: number; month_usd: number; balance_usd?: number; why?: string; owner?: boolean; since?: number; limit?: RentLimit }
}

export type Tool = { name: string; version?: string; why?: string }
export type RentImage = {
  use?: string; mark?: string; at?: number; tested?: number; tools?: Tool[]; tried?: number
  trialAfter?: number
  recipe?: string
  building?: { id: string; mark: string; at: number }
  bad?: { at: number; mark: string; why: string;  retry?: { use: string; after: number } }
}

export type Settings = {
  id: "main"
  rent: { on: boolean;  most?: number; day_usd: number; month_usd: number;  type?: RentType; cpu: number; memory_gb: number; disk_gb: number; idle_min: number; delete_days: number;  use?: "both" | "tests" | "write";  always?: boolean; adaptive?: boolean;  wait_s?: number;  all_day_usd?: number; all_month_usd?: number }
  rents?: Record<string, WorkspaceRent>
  rent_images?: Record<string, RentImage>
  rent_state?: { at: number; balance_usd?: number; day_usd: number; month_usd: number; why?: string; halted?: boolean; owner?: boolean; since?: number;  memory_gb?: number;  before?: { day_usd: number; month_usd: number } }
  teach?: TeachRule[]
  teachTry?: TeachTry
  limits?: { model: string; until: number }[]
  stars?: string[]
  words?: Word[]
  home?: string
  versions?: { version: string; at: number; news?: string[] }[]
}

export type Docs = { server: Server; project: Project; message: Message; quest: Quest; task: Task; leader: Leader; tavern: Tavern; user: User; room: Room; media: Media; routine: Routine; habit: Habit; schedule: Schedule; todo: Todo; settings: Settings }
export type Kind = keyof Docs
export type Change = { [K in Kind]: { kind: K; doc: Docs[K]; created?: K extends "quest" ? true : never } }[Kind] | { kind: Kind; gone: string }
