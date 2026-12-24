/** Everything that is stored. The page gets the same documents, so there is one model for both. */

/** A machine with T3 Code. No project has a server: work goes where there is room. */
export type Server = { id: string; ssh: string | null; on: boolean; load?: Load }
export type Load = { at: number; online: boolean; cores: number; load1: number; freeGb: number; totalGb: number; error?: string }

export type Tier = "god" | "leader" | "party" | "judge"
export type Project = {
  id: string
  name: string
  url: string
  branch: string
  /** "any" server, "only" those in the list, or any "but" those. */
  rule: "any" | "only" | "but"
  servers: string[]
  /** Whether a judged quest goes to the main branch by itself. */
  push: "alone" | "ask"
  /** provider/model:effort for each tier. */
  models: Record<Tier, string>
  god?: Run
}

/** Work of one agent: a thread of T3 Code on one server. */
export type Run = { server: string; thread: string; link: string; model: string; branch?: string; started: number; ended?: number }

export type Message = { id: string; project: string; from: "you" | "god"; text: string; at: number; state?: "waiting" | "failed"; quest?: string }

export type QuestState = "planning" | "asking" | "working" | "judging" | "pushing" | "push?" | "delivered" | "stopped" | "stuck"
export type Quest = {
  id: string
  n: number
  project: string
  title: string
  goal: string
  state: QuestState
  /** What it waits for, or why it is stuck. */
  why?: string
  plan?: { summary: string; tests: string[]; risks: string[]; assumed: string[] }
  leader?: Run
  judge?: Run
  round: number
  evidence?: string[]
  commit?: string
  at: number
  ended?: number
}

export type Task = {
  id: string
  quest: string
  n: number
  title: string
  brief: string
  after: number[]
  state: "waiting" | "running" | "done" | "stuck"
  run?: Run
  tries: number
  summary?: string
  why?: string
}

export type Docs = { server: Server; project: Project; message: Message; quest: Quest; task: Task }
export type Kind = keyof Docs
export type Change = { [K in Kind]: { kind: K; doc: Docs[K] } }[Kind] | { kind: Kind; gone: string }
