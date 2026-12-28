/**
 * Standalone agent page and quest agent list:
 * - AgentView: pure presentational view (props for all data so SSR and tests render every state directly)
 * - AgentPage: loads /agents/quest/<questId>/<thread> or /agents/god/<projectId>/<started>,
 *   polls every 3s with mark while visible and live, loads older messages and long message parts,
 *   and sends owner messages via socket order `agent.say` while preserving drafts on failure.
 * - AgentList: ordered list of every agent of a quest with earlier tries nested under their task.
 *
 * The agent and quest pages each load agent.css for their own route.
 */
import { fetchQuestSummary, getLatestQuestSummary } from "./changes/cache-store.ts"
import { Button } from "./game/kit.tsx"
import { MissionControl } from "./game/mission-control.tsx"
import { FullThread } from "./game/full-thread.tsx"
import agentCss from "./agent.css" with { type: "text" }
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
  type RefObject,
} from "react"
import { snippet } from "../reply.ts"
import { hide } from "../secret.ts"
import type { AgentRole, AgentRun, AgentState, GodTurn, Leader, Project, Role, Task } from "../types.ts"
import {
  citeAttr,
  CiteGoneBanner,
  findPassageRanges,
  highlightPassageInElement,
  passageStillInText,
  registerCiteHandler,
  type CiteOpenRequest,
  type CiteSource,
  type CiteTarget,
} from "./cite.tsx"
import { order, useLiveStore } from "./live.ts"
import { Markdown } from "./markdown.tsx"
import { HIDDEN_NOTICE, makeId } from "./outbox.ts"
import {
  agentHref,
  chatHref,
  hasLocalFileRef,
  makePlacer,
  questHref,
  type PlaceFn,
  type PlaceScope,
} from "./places.ts"
import type { IconName } from "./icons.tsx"
import { Face, Icon, Sigil, size, span, StateIcon, useNow, WorkspaceLogo, workspaceSigil } from "./ui.tsx"
import { formatModel, RoleIcon, roleNames } from "./way.tsx"

// --- Data types matching GET /agents/* from src/agents.ts ---

export type AgentRecord = AgentRun | (GodTurn & { role: "god" })

export type AgentPageMessage = {
  i: number
  turn: number
  who: "told" | "owner" | "agent"
  text: string
  cut?: boolean
  parts?: number
  result?: Record<string, unknown>
}

export type AgentQuestionChoice =
  | string
  | { label: string; value?: string; note?: string }

export type AgentQuestionData = {
  text: string
  count: number
  title?: string
  choices?: readonly AgentQuestionChoice[]
}

export type AgentTranscriptPage = {
  agent: AgentRecord
  messages: AgentPageMessage[]
  first: number
  total: number
  live: boolean
  gone?: string
  cut?: boolean
  omitted?: number
  cutWhy?: string
  question?: AgentQuestionData
  mark: string
}

export type AgentMessagePart = {
  i: number
  part: number
  parts: number
  text: string
  more: boolean
  cut?: boolean
  mark: string
}

export type AgentSayResult =
  | boolean
  | { ok: boolean; wrong?: string }

export type AgentLoader = {
  page: (
    url: string,
    opts?: { have?: string; before?: number; signal?: AbortSignal },
  ) => Promise<AgentTranscriptPage | { same: true }>
  part: (
    url: string,
    message: number,
    part: number,
    signal?: AbortSignal,
  ) => Promise<AgentMessagePart>
  list?: (questId: string, signal?: AbortSignal) => Promise<AgentRun[]>
}

// --- Pure presentation helpers ---

export type DisplayState = AgentState | "waiting"

export type StateInfo = {
  key: DisplayState
  word: string
  icon: IconName
}

const STATE_ICONS: Record<DisplayState, IconName> = {
  running: "now",
  waiting: "you",
  done: "check",
  failed: "alert",
  lost: "offline",
  stopped: "stop",
}

const STATE_WORDS: Record<DisplayState, string> = {
  running: "Works",
  waiting: "Waits for an answer",
  done: "Finished",
  failed: "Failed",
  lost: "Lost",
  stopped: "Stopped",
}

export function agentStateInfo(state: AgentState, waiting?: boolean): StateInfo {
  const key: DisplayState = state === "running" && waiting ? "waiting" : state
  return { key, word: STATE_WORDS[key], icon: STATE_ICONS[key] }
}

export function agentTitle(
  agent: Pick<AgentRecord, "role"> & { n?: number; round?: number },
  opts: { hero?: Pick<Leader, "name">; projectName?: string } = {},
): string {
  switch (agent.role) {
    case "leader":
      return opts.hero?.name ? `Leader ${opts.hero.name}` : "Leader"
    case "builder":
    case "scout":
    case "tester":
    case "repair":
      return agent.n !== undefined ? `${roleNames[agent.role]} of task ${agent.n}` : roleNames[agent.role]
    case "check":
      return agent.n !== undefined ? `Check of task ${agent.n}` : "Check"
    case "judge":
      return agent.round ? `Angel in round ${agent.round}` : "Angel"
    case "short":
      return agent.round ? `Short check in round ${agent.round}` : "Short check"
    case "god":
      return opts.projectName ? `God of ${opts.projectName}` : "God of a workspace"
  }
}

function AgentEmblem({
  role,
  hero,
  projectId,
  projectLogoId,
  compact,
}: {
  role: AgentRole | "god"
  hero?: Leader
  projectId?: string
  projectLogoId?: string
  compact?: boolean
}) {
  const px = compact ? 30 : 40
  if (role === "leader") {
    return <span className="ag-face"><Face leader={hero} size={px} /></span>
  }
  if (role === "god") {
    if (projectId) {
      return <WorkspaceLogo projectId={projectId} logoId={projectLogoId} size={px} surface="plate" />
    }
    return <Sigil kind="workspace" src={workspaceSigil("god")} size={px} />
  }
  if (role === "judge") {
    return <span className="ag-emblem" data-role="judge" data-compact={compact || undefined}><StateIcon state="judging" size={compact ? 15 : 18} /></span>
  }
  const iconRole: Role = role === "check" || role === "short" ? "tester" : role
  return <span className="ag-emblem" data-role={role} data-compact={compact || undefined}><RoleIcon role={iconRole} size={compact ? 14 : 17} /></span>
}

function AgentStateBadge({ state, waiting }: { state: AgentState; waiting?: boolean }) {
  const info = agentStateInfo(state, waiting)
  return (
    <span className="ag-state" data-state={info.key} data-live={info.key === "running" || undefined}>
      <Icon name={info.icon} size={14} className="ag-state-icon" />
      <span>{info.word}</span>
    </span>
  )
}

function Duration({ started, ended, now }: { started: number; ended?: number; now?: number }) {
  if (ended !== undefined) return <>{span(Math.max(0, ended - started))}</>
  if (now !== undefined) return <>{span(Math.max(0, now - started))}</>
  return <LiveDuration started={started} />
}

function LiveDuration({ started }: { started: number }) {
  const now = useNow()
  return <>{span(Math.max(0, now - started))}</>
}

function formatLength(text: string): string {
  const bytes = text.length
  if (bytes < 1000) return `${bytes} chars`
  return size(bytes)
}

function firstPreviewLine(text: string, max = 110): string {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^#+\s+/, "").replace(/\s+/g, " ").trim()
    if (!line) continue
    return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`
  }
  return "Prompt"
}

// --- Safe defensive helpers for readable Result rendering ---

const asStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined

const asNum = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined

const asBool = (v: unknown): boolean | undefined =>
  typeof v === "boolean" ? v : undefined

const asObj = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined

const asArr = (v: unknown): unknown[] =>
  Array.isArray(v) ? v : []

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? String(value)
  } catch {
    return String(value)
  }
}

function renderValue(v: unknown, depth = 0): ReactNode {
  if (v === null) return <span className="dim">none</span>
  if (v === undefined) return <span className="dim">—</span>
  if (typeof v === "boolean") return <span>{v ? "Yes" : "No"}</span>
  if (typeof v === "number") return <span>{String(v)}</span>
  if (typeof v === "string") return <span className="ag-kv-text">{v}</span>
  if (depth >= 4) return <code>{safeJson(v)}</code>
  if (Array.isArray(v)) {
    if (!v.length) return <span className="dim">none</span>
    return (
      <ul className="ag-kv-list">
        {v.slice(0, 80).map((item, idx) => (
          <li key={idx}>{renderValue(item, depth + 1)}</li>
        ))}
        {v.length > 80 && <li className="dim">… and {v.length - 80} more</li>}
      </ul>
    )
  }
  const obj = asObj(v)
  if (obj) {
    const entries = Object.entries(obj)
    if (!entries.length) return <span className="dim">empty</span>
    return (
      <dl className="ag-kv ag-kv-nested">
        {entries.slice(0, 60).map(([k, val]) => (
          <div key={k} className="ag-kv-row">
            <dt>{k}</dt>
            <dd>{renderValue(val, depth + 1)}</dd>
          </div>
        ))}
      </dl>
    )
  }
  return <span>{String(v)}</span>
}

function StringList({
  title,
  items,
  place,
}: {
  title: string
  items: unknown[]
  place?: PlaceFn
}) {
  const clean = items
    .map(item => {
      if (typeof item === "string") return item.trim()
      if (item === null || item === undefined) return ""
      return safeJson(item)
    })
    .filter(Boolean)
  if (!clean.length) return null
  return (
    <div className="ag-res-block">
      <h4>{title}</h4>
      <ul className="ag-res-bullets">
        {clean.map((line, i) => (
          <li key={i}><Markdown text={line} place={place} /></li>
        ))}
      </ul>
    </div>
  )
}

function ChecksList({ checks, place }: { checks: unknown[]; place?: PlaceFn }) {
  if (!checks.length) return null
  return (
    <div className="ag-res-block">
      <h4>Checks</h4>
      <ul className="ag-checks">
        {checks.map((raw, i) => {
          const c = asObj(raw)
          if (!c) {
            return (
              <li key={i} className="ag-check">
                <span className="ag-check-what">{String(raw)}</span>
              </li>
            )
          }
          const passed = asBool(c.passed)
          const what = asStr(c.what) ?? asStr(c.command) ?? asStr(c.name) ?? "Check"
          const saw = asStr(c.saw) ?? asStr(c.output)
          return (
            <li key={i} className="ag-check" data-pass={passed === true ? "yes" : passed === false ? "no" : undefined}>
              <div className="ag-check-head">
                <span className="ag-check-mark" aria-label={passed === true ? "Passed" : passed === false ? "Failed" : "Check"}>
                  {passed === true ? "Passed" : passed === false ? "Failed" : "Checked"}
                </span>
                <span className="ag-check-what"><Markdown text={what} place={place} /></span>
              </div>
              {saw && <div className="ag-check-saw"><Markdown text={saw} place={place} /></div>}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function PlanResult({ data, place }: { data: Record<string, unknown>; place?: PlaceFn }) {
  const summary = asStr(data.summary)
  const tasks = asArr(data.tasks)
  const tests = asArr(data.tests)
  const risks = asArr(data.risks)
  const assumed = asArr(data.assumed)
  const field = asStr(data.field)
  const hard = asNum(data.hard)
  const ask = asBool(data.ask)
  const judgeModel = asStr(data.judge)
  const tavern = asArr(data.tavern)

  return (
    <div className="ag-res-body">
      <div className="ag-res-head">
        <span className="ag-verdict" data-tone="plan">Plan</span>
        {field && <span className="ag-chip">{field}</span>}
        {hard !== undefined && <span className="ag-chip">Hardness {Math.min(5, Math.max(1, Math.round(hard)))}/5</span>}
        {ask && <span className="ag-chip" data-tone="ask">Asks for your Go</span>}
        {judgeModel && <code className="ag-chip" title={judgeModel}>Angel: {formatModel(judgeModel)}</code>}
      </div>

      {summary && <div className="ag-res-lead"><Markdown text={summary} place={place} /></div>}

      {tasks.length > 0 && (
        <div className="ag-res-block">
          <h4>Tasks ({tasks.length})</h4>
          <ol className="ag-plan-tasks">
            {tasks.map((raw, idx) => {
              const t = asObj(raw)
              if (!t) return <li key={idx} className="ag-plan-task">{String(raw)}</li>
              const n = asNum(t.n) ?? idx + 1
              const title = asStr(t.title) ?? `Task ${n}`
              const role = asStr(t.role)
              const model = asStr(t.model)
              const plain = asStr(t.plain)
              const doneMeans = asStr(t.done_means)
              const after = asArr(t.after).filter(x => typeof x === "number" || typeof x === "string")
              const files = asArr(t.files).filter((x): x is string => typeof x === "string" && !!x.trim())
              return (
                <li key={idx} className="ag-plan-task">
                  <div className="ag-plan-task-head">
                    <span className="ag-plan-num">#{n}</span>
                    <b>{title}</b>
                    {role && <span className="ag-chip">{role}</span>}
                    {model && <code className="ag-chip" title={model}>{formatModel(model)}</code>}
                    {after.length > 0 && <small className="dim">after {after.map(a => `#${a}`).join(", ")}</small>}
                  </div>
                  {plain && <p className="ag-plan-plain">{plain}</p>}
                  {doneMeans && <p className="ag-plan-done"><b>Done means:</b> {doneMeans}</p>}
                  {files.length > 0 && (
                    <p className="ag-plan-files">
                      {files.slice(0, 12).map((f, fi) => <code key={fi}>{f}</code>)}
                      {files.length > 12 && <small className="dim">+{files.length - 12} more</small>}
                    </p>
                  )}
                </li>
              )
            })}
          </ol>
        </div>
      )}

      <StringList title="Tests" items={tests} place={place} />
      <StringList title="Risks" items={risks} place={place} />
      <StringList title="Taken for granted" items={assumed} place={place} />
      <StringList title="Notes for other Leaders" items={tavern} place={place} />
    </div>
  )
}

function BuilderResult({ data, place }: { data: Record<string, unknown>; place?: PlaceFn }) {
  const done = asBool(data.done)
  const result = asStr(data.result)
  const summary = asStr(data.summary)
  const checks = asArr(data.checks)
  const shots = asArr(data.shots)

  return (
    <div className="ag-res-body">
      <div className="ag-res-head">
        <span className="ag-verdict" data-tone={done === true ? "pass" : done === false ? "fail" : "plan"}>
          {done === true ? "Done" : done === false ? "Not done" : "Result"}
        </span>
      </div>
      {result && <p className="ag-res-headline">{result}</p>}
      {summary && <div className="ag-res-lead"><Markdown text={summary} place={place} /></div>}
      <ChecksList checks={checks} place={place} />
      {shots.length > 0 && (
        <div className="ag-res-block">
          <h4>Pictures ({shots.length})</h4>
          <ul className="ag-res-bullets">
            {shots.map((raw, i) => {
              const s = asObj(raw)
              const label = s ? (asStr(s.what) ?? asStr(s.file) ?? "Picture") : String(raw)
              return <li key={i}>{label}</li>
            })}
          </ul>
        </div>
      )}
    </div>
  )
}

function VerdictResult({ data, role, place }: { data: Record<string, unknown>; role: AgentRole | "god"; place?: PlaceFn }) {
  const passed = asBool(data.passed)
  const built = asStr(data.built)
  const look = asStr(data.look)
  const checks = asArr(data.checks)
  const evidence = asArr(data.evidence)
  const problems = asArr(data.problems)
  const findings = asArr(data.findings)
  const asked = asArr(data.asked)
  const learned = asObj(data.learned)
  const learnedMemory = learned ? asArr(learned.memory) : []
  const learnedSkills = learned ? asArr(learned.skills) : []

  const verdictLabel = passed === true
    ? "Passed"
    : passed === false
      ? (role === "judge" ? "Sent back" : "Failed")
      : "Verdict"

  return (
    <div className="ag-res-body">
      <div className="ag-res-head">
        <span className="ag-verdict" data-tone={passed === true ? "pass" : passed === false ? "fail" : "plan"}>
          {verdictLabel}
        </span>
      </div>

      {built && <p className="ag-res-headline">{built}</p>}
      {look && <p className="ag-res-look"><b>Where to see it:</b> <Markdown text={look} place={place} /></p>}

      <ChecksList checks={checks} place={place} />
      <StringList title="Evidence" items={evidence} place={place} />

      {findings.length > 0 && (
        <div className="ag-res-block">
          <h4>Problems found ({findings.length})</h4>
          <ul className="ag-findings">
            {findings.map((raw, i) => {
              const f = asObj(raw)
              if (!f) return <li key={i} className="ag-finding"><Markdown text={String(raw)} place={place} /></li>
              const text = asStr(f.text) ?? safeJson(f)
              const stops = asStr(f.stops) ?? asStr(f.weight)
              return (
                <li key={i} className="ag-finding" data-weight={stops}>
                  {stops && <span className="ag-chip" data-tone={stops === "must" ? "fail" : "ask"}>{stops}</span>}
                  <div className="ag-finding-text"><Markdown text={text} place={place} /></div>
                </li>
              )
            })}
          </ul>
        </div>
      )}

      <StringList title="Problems" items={problems} place={place} />

      {asked.length > 0 && (
        <div className="ag-res-block">
          <h4>Wishes checked</h4>
          <ul className="ag-checks">
            {asked.map((raw, i) => {
              const a = asObj(raw)
              if (!a) return <li key={i} className="ag-check">{String(raw)}</li>
              const there = asBool(a.there)
              const what = asStr(a.what) ?? (asNum(a.of) !== undefined ? `Wish #${a.of}` : "Wish")
              const saw = asStr(a.saw)
              return (
                <li key={i} className="ag-check" data-pass={there === true ? "yes" : there === false ? "no" : undefined}>
                  <div className="ag-check-head">
                    <span className="ag-check-mark">{there === true ? "Met" : there === false ? "Missing" : "Checked"}</span>
                    <span className="ag-check-what"><Markdown text={what} place={place} /></span>
                  </div>
                  {saw && <div className="ag-check-saw"><Markdown text={saw} place={place} /></div>}
                </li>
              )
            })}
          </ul>
        </div>
      )}

      {(learnedMemory.length > 0 || learnedSkills.length > 0) && (
        <div className="ag-res-block">
          <h4>Learned</h4>
          <ul className="ag-res-bullets">
            {learnedMemory.map((m, i) => <li key={`m-${i}`}>{typeof m === "string" ? m : safeJson(m)}</li>)}
            {learnedSkills.map((sk, i) => {
              const o = asObj(sk)
              if (!o) return <li key={`s-${i}`}>{String(sk)}</li>
              return <li key={`s-${i}`}><b>{asStr(o.name) ?? "Skill"}:</b> {asStr(o.text) ?? ""}</li>
            })}
          </ul>
        </div>
      )}
    </div>
  )
}

function GodResult({ data, place }: { data: Record<string, unknown>; place?: PlaceFn }) {
  const reply = asStr(data.reply)
  const asks = asBool(data.asks)
  const quests = asArr(data.quests)
  const steer = asArr(data.steer)
  const notes = asArr(data.notes)
  const remember = asArr(data.remember)
  const tell = asArr(data.tell)
  const routines = asArr(data.routines)

  const actions: ReactNode[] = []
  for (const raw of quests) {
    const q = asObj(raw)
    if (q) {
      const title = asStr(q.title) ?? "New quest"
      const goal = asStr(q.goal)
      actions.push(<><b>Started quest:</b> {title}{goal ? ` — ${goal}` : ""}</>)
    } else if (raw !== null && raw !== undefined) {
      actions.push(<><b>Started quest:</b> {String(raw)}</>)
    }
  }
  for (const raw of steer) {
    const s = asObj(raw)
    if (s) {
      const qn = asNum(s.quest)
      const act = asStr(s.do) ?? "steer"
      const txt = asStr(s.text)
      actions.push(<><b>{qn !== undefined ? `Quest #${qn}` : "Quest"} ({act}):</b> {txt ?? ""}</>)
    }
  }
  for (const raw of notes) {
    const n = asObj(raw)
    if (n) {
      const became = asStr(n.became)
      const why = asStr(n.why)
      const qn = asNum(n.quest)
      if (became) {
        actions.push(<><b>Note → {became}</b>{qn ? ` (#${qn})` : ""}{why ? `: ${why}` : ""}</>)
      }
    }
  }
  for (const raw of remember) {
    const txt = asStr(raw)
    if (txt) actions.push(<><b>Remembered:</b> {txt}</>)
  }
  for (const raw of tell) {
    const t = asObj(raw)
    if (t) {
      const target = asStr(t.god) ?? "another God"
      const txt = asStr(t.text) ?? ""
      actions.push(<><b>Told {target}:</b> {txt}</>)
    }
  }
  for (const raw of routines) {
    const r = asObj(raw)
    if (r) {
      const when = asStr(r.when) ?? "scheduled"
      const txt = asStr(r.text) ?? ""
      actions.push(<><b>Routine ({when}):</b> {txt}</>)
    }
  }

  return (
    <div className="ag-res-body">
      <div className="ag-res-head">
        <span className="ag-verdict" data-tone={asks ? "ask" : "plan"}>
          {asks ? "Asked a question" : "God's reply"}
        </span>
      </div>
      {reply && <div className="ag-res-lead"><Markdown text={reply} place={place} /></div>}
      {actions.length > 0 && (
        <div className="ag-res-block">
          <h4>What it did</h4>
          <ul className="ag-res-bullets">
            {actions.map((node, i) => <li key={i}>{node}</li>)}
          </ul>
        </div>
      )}
    </div>
  )
}

function GenericResult({ data }: { data: Record<string, unknown> }) {
  const entries = Object.entries(data)
  if (!entries.length) {
    return <p className="dim">Empty result.</p>
  }
  return (
    <div className="ag-res-body">
      <div className="ag-res-head">
        <span className="ag-verdict" data-tone="plan">Result</span>
      </div>
      <dl className="ag-kv">
        {entries.slice(0, 80).map(([k, v]) => (
          <div key={k} className="ag-kv-row">
            <dt>{k}</dt>
            <dd>{renderValue(v, 0)}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

function pickResultKind(
  role: AgentRole | "god",
  data: Record<string, unknown>,
): "plan" | "builder" | "verdict" | "god" | "generic" {
  const hasTasks = Array.isArray(data.tasks) && ("summary" in data || "tests" in data || "risks" in data || "assumed" in data)
  const hasPassed = typeof data.passed === "boolean"
  const hasDone = typeof data.done === "boolean"
  const hasGod = typeof data.reply === "string" && ("notes" in data || "quests" in data || "steer" in data || "asks" in data || role === "god")

  if (role === "leader" && (hasTasks || typeof data.summary === "string")) return "plan"
  if ((role === "check" || role === "short" || role === "judge") && (hasPassed || Array.isArray(data.evidence) || Array.isArray(data.findings) || Array.isArray(data.problems))) return "verdict"
  if ((role === "builder" || role === "scout" || role === "tester" || role === "repair") && (hasDone || typeof data.summary === "string" || Array.isArray(data.checks))) return "builder"
  if (role === "god" && hasGod) return "god"

  // Shape-based fallback when role does not match or unknown role produces a known shape
  if (hasTasks) return "plan"
  if (hasPassed) return "verdict"
  if (hasDone) return "builder"
  if (hasGod) return "god"
  return "generic"
}

export const AgentResult = memo(function AgentResult({
  result,
  role,
  place,
  citeSource,
}: {
  result: Record<string, unknown>
  role: AgentRole | "god"
  place?: PlaceFn
  citeSource?: CiteSource
}) {
  const safeData = asObj(result)
  const kind = safeData ? pickResultKind(role, safeData) : "generic"
  const tone =
    kind === "verdict"
      ? (asBool(safeData?.passed) === true ? "pass" : asBool(safeData?.passed) === false ? "fail" : "plan")
      : kind === "builder"
        ? (asBool(safeData?.done) === true ? "pass" : asBool(safeData?.done) === false ? "fail" : "plan")
        : kind === "god" && asBool(safeData?.asks)
          ? "ask"
          : "plan"

  return (
    <section className="ag-result" data-tone={tone} aria-label="Agent result" {...citeAttr(citeSource)}>
      {!safeData ? (
        <p className="ag-kv-text">{safeJson(result)}</p>
      ) : kind === "plan" ? (
        <PlanResult data={safeData} place={place} />
      ) : kind === "builder" ? (
        <BuilderResult data={safeData} place={place} />
      ) : kind === "verdict" ? (
        <VerdictResult data={safeData} role={role} place={place} />
      ) : kind === "god" ? (
        <GodResult data={safeData} place={place} />
      ) : (
        <GenericResult data={safeData} />
      )}
      <details className="ag-raw">
        <summary className="fold-sum"><Icon name="down" size={14} />Show the raw data</summary>
        <pre tabIndex={0}><code>{safeJson(result)}</code></pre>
      </details>
    </section>
  )
})

// --- Grouping turns and messages ---

type TurnGroup = {
  turn: number
  messages: AgentPageMessage[]
}

function groupByTurn(messages: readonly AgentPageMessage[]): TurnGroup[] {
  const groups: TurnGroup[] = []
  for (const m of messages) {
    const last = groups[groups.length - 1]
    if (last && last.turn === m.turn) {
      last.messages.push(m)
    } else {
      groups.push({ turn: m.turn, messages: [m] })
    }
  }
  return groups
}

// --- Message Item ---

function MessageItem({
  msg,
  role,
  extraText,
  loadedParts,
  loadingPart,
  partError,
  onLoadPart,
  place,
  citeSource,
}: {
  msg: AgentPageMessage
  role: AgentRole | "god"
  extraText?: string
  loadedParts: number
  loadingPart?: boolean
  partError?: string
  onLoadPart?: (messageIndex: number, nextPart: number) => void
  place?: PlaceFn
  citeSource?: CiteSource
}) {
  const fullText = extraText ? `${msg.text}${extraText}` : msg.text
  const totalParts = msg.parts ?? 1
  const hasMoreParts = totalParts > 1 && loadedParts < totalParts
  const shortenedAtCap = Boolean(msg.cut && !hasMoreParts)

  const partControl = (hasMoreParts || shortenedAtCap || partError) ? (
    <div className="ag-part-foot">
      {partError && <span className="ag-part-err" role="alert">{partError}</span>}
      {hasMoreParts && onLoadPart && (
        <Button feelKind={false}
          type="button"
          className="quiet ag-more-part"
          disabled={loadingPart}
          onClick={() => onLoadPart(msg.i, loadedParts)}
        >
          {loadingPart
            ? "Loading more…"
            : `Load more of this message (${loadedParts} of ${totalParts})`}
        </Button>
      )}
      {shortenedAtCap && (
        <small className="ag-cut-note">This message was shortened at the size limit.</small>
      )}
    </div>
  ) : null

  if (msg.who === "told") {
    const preview = firstPreviewLine(fullText)
    return (
      <details className="ag-told" data-msg={msg.i}>
        <summary>
          <Icon name="down" size={14} className="ag-told-chev" />
          <span className="ag-told-tag">What it was told</span>
          <span className="ag-told-preview">{preview}</span>
          <span className="ag-told-len">{formatLength(fullText)}</span>
        </summary>
        <div className="ag-told-body" {...citeAttr(citeSource)}>
          <Markdown text={fullText} place={place} />
          {partControl}
        </div>
      </details>
    )
  }

  if (msg.who === "owner") {
    return (
      <article className="ag-msg ag-owner" data-msg={msg.i} aria-label="You wrote">
        <header className="ag-msg-who">You</header>
        <div className="ag-owner-bubble" {...citeAttr(citeSource)}>
          <Markdown text={fullText} place={place} />
          {partControl}
        </div>
      </article>
    )
  }

  return (
    <article className="ag-msg ag-agent" data-msg={msg.i}>
      {fullText.trim().length > 0 && (
        <div className="ag-said" {...citeAttr(citeSource)}>
          <Markdown text={fullText} place={place} />
          {partControl}
        </div>
      )}
      {!fullText.trim() && partControl}
      {msg.result && <AgentResult result={msg.result} role={role} place={place} citeSource={citeSource} />}
    </article>
  )
}

// --- Question box above the composer (Quest 14 compatible) ---

function QuestionPanel({
  question,
  place,
  disabled,
  onChoose,
}: {
  question: AgentQuestionData
  place?: PlaceFn
  disabled?: boolean
  onChoose: (text: string) => void
}) {
  const choices = question.choices ?? []
  return (
    <section className="ag-question" role="region" aria-label="Question from this agent">
      <header className="ag-question-head">
        <span className="ag-question-kicker">
          {question.title || "Waiting for your answer"}
        </span>
        {question.count > 1 && <small>{question.count} waiting</small>}
      </header>
      <div className="ag-question-text">
        <Markdown text={question.text} place={place} />
      </div>
      {choices.length > 0 && (
        <div className="ag-choices">
          {choices.map((c, idx) => {
            const label = typeof c === "string" ? c : c.label
            const value = typeof c === "string" ? c : (c.value ?? c.label)
            const note = typeof c === "string" ? undefined : c.note
            return (
              <button
                key={idx}
                type="button"
                className="ag-choice"
                disabled={disabled}
                onClick={() => onChoose(value)}
              >
                <span>{label}</span>
                {note && <small>{note}</small>}
              </button>
            )
          })}
        </div>
      )}
    </section>
  )
}

// --- AgentView: pure presentational component ---

export type AgentViewProps = {
  /** Transcript page data; omit while initially loading. */
  data?: AgentTranscriptPage
  threadUrl?: string
  onReadThread?: () => void
  loading?: boolean
  error?: string
  onRetry?: () => void
  /** Context metadata for the header and links. */
  hero?: Leader
  task?: Pick<Task, "n" | "title">
  questId?: string
  questN?: number
  questTitle?: string
  project?: Pick<Project, "id" | "name" | "logo">
  /** Cite metadata & disabled flag (archived workspaces cannot cite). */
  citeSource?: CiteSource
  citeDisabled?: boolean
  /** Kept citation shown when a jump-back finds the agent, turn, or passage gone or changed. */
  goneCite?: CiteTarget
  onDismissGoneCite?: () => void
  /** Ref attached to `.ag-stream` so `AgentPage` can locate and light up cited messages. */
  streamRef?: RefObject<HTMLDivElement | null>
  /** In-Ichor links for back/footer navigation. */
  questUrl?: string
  chatUrl?: string
  onBack?: () => void
  backLabel?: string
  /** Optional address resolver for file paths and quest agent threads inside Markdown. */
  place?: PlaceFn
  /** Extra loaded text parts keyed by message index `i`. */
  extraParts?: Record<number, { text: string; loaded: number }>
  loadingParts?: Record<number, boolean>
  partErrors?: Record<number, string>
  onLoadPart?: (messageIndex: number, nextPart: number) => void
  loadingOlder?: boolean
  onLoadOlder?: () => void
  /** Called when the owner writes to a running quest agent. Return false or { ok: false, wrong } to keep the draft. */
  onSay?: (text: string) => AgentSayResult | Promise<AgentSayResult>
  /** Optional external send error (e.g. async socket refusal). */
  sayError?: string
  /** Optional Quest 14 custom question renderer placed above the write box. */
  renderQuestion?: (question: AgentQuestionData, choose: (answer: string) => void) => ReactNode
  /** Optional fixed clock for deterministic SSR/tests. */
  now?: number
  className?: string
}

export function AgentView({
  data,
  threadUrl,
  onReadThread,
  loading,
  error,
  onRetry,
  hero,
  task,
  questId,
  questN,
  questTitle,
  project,
  citeSource: providedCiteSource,
  citeDisabled,
  goneCite,
  onDismissGoneCite,
  streamRef,
  questUrl,
  chatUrl,
  onBack,
  backLabel = "Back",
  place,
  extraParts = {},
  loadingParts = {},
  partErrors = {},
  onLoadPart,
  loadingOlder,
  onLoadOlder,
  onSay,
  sayError,
  renderQuestion,
  now,
  className,
}: AgentViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const atBottomRef = useRef(true)
  const prevHeightRef = useRef(0)
  const prevTopRef = useRef(0)
  const prependingRef = useRef(false)
  const prevSigRef = useRef("")

  const [hasNew, setHasNew] = useState(false)
  const [draft, setDraft] = useState("")
  const [sending, setSending] = useState(false)
  const [localError, setLocalError] = useState("")
  const [hiddenNotice, setHiddenNotice] = useState("")
  const lastDraftRef = useRef("")

  const messages = data?.messages ?? []
  const agent = data?.agent
  const isGod = agent?.role === "god"
  const isRunning = agent?.state === "running"
  const question = isRunning ? data?.question : undefined

  // Restore draft if an async external refusal arrives right after we sent.
  useEffect(() => {
    if (sayError && !draft && lastDraftRef.current) {
      setDraft(lastDraftRef.current)
      lastDraftRef.current = ""
    }
  }, [sayError, draft])

  // Track whether the reader is near the bottom of the scroll region.
  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    const near = dist <= 72
    atBottomRef.current = near
    if (near) setHasNew(false)
  }, [])

  // Preserve reading place when older messages prepend or new live messages append.
  const tailSig = messages.length
    ? `${messages[0]!.i}:${messages[messages.length - 1]!.i}:${messages[messages.length - 1]!.text.length}:${messages.length}`
    : "0"

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const prevSig = prevSigRef.current
    prevSigRef.current = tailSig

    if (prependingRef.current) {
      prependingRef.current = false
      const delta = el.scrollHeight - prevHeightRef.current
      el.scrollTop = prevTopRef.current + Math.max(0, delta)
      return
    }

    if (!prevSig || prevSig === "0") {
      // First load: start at the top unless already scrolled; mark atBottom based on content height.
      atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 72
      return
    }

    if (prevSig !== tailSig) {
      if (atBottomRef.current) {
        el.scrollTop = el.scrollHeight
        setHasNew(false)
      } else {
        setHasNew(true)
      }
    }
  }, [tailSig])

  const triggerLoadOlder = useCallback(() => {
    const el = scrollRef.current
    if (el) {
      prevHeightRef.current = el.scrollHeight
      prevTopRef.current = el.scrollTop
      prependingRef.current = true
    }
    onLoadOlder?.()
  }, [onLoadOlder])

  const jumpToNewest = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
    atBottomRef.current = true
    setHasNew(false)
  }, [])

  const submitText = useCallback(async (raw: string) => {
    if (!onSay || sending) return
    const trimmed = raw.trim()
    if (!trimmed) return
    const clean = hide(trimmed)
    setHiddenNotice(clean !== trimmed ? HIDDEN_NOTICE : "")
    setLocalError("")
    setSending(true)
    try {
      const res = await onSay(clean)
      const ok = typeof res === "boolean" ? res : res.ok
      if (ok) {
        lastDraftRef.current = raw
        setDraft("")
        setLocalError("")
      } else {
        const msg = typeof res === "object" && res.wrong ? res.wrong : "Could not send your message. Your text stayed here."
        setLocalError(msg)
      }
    } catch (e) {
      setLocalError(e instanceof Error && e.message ? e.message : "Could not send your message. Your text stayed here.")
    } finally {
      setSending(false)
    }
  }, [onSay, sending])

  const onFormSubmit = (e: FormEvent) => {
    e.preventDefault()
    void submitText(draft)
  }

  const turns = useMemo(() => groupByTurn(messages), [messages])
  const showError = localError || sayError || ""

  const rootCls = className ? `ag ${className}` : "ag"

  if (loading && !data) {
    return (
      <div className={rootCls} data-agent-view="">
        {onBack && (
          <header className="ag-head">
            <div className="ag-head-inner">
              <div className="ag-head-top">
                <button type="button" className="icon-button ag-back" aria-label={backLabel} onClick={onBack}>
                  <Icon name="back" size={18} />
                </button>
                <div className="ag-head-id"><div className="ag-head-row"><h2>Loading agent</h2></div></div>
              </div>
            </div>
          </header>
        )}
        <div className="ag-empty boxed" role="status">
          <div className="thinking" aria-hidden="true"><i /><i /><i /></div>
          <p>Loading agent messages…</p>
        </div>
      </div>
    )
  }

  if (error && !data) {
    return (
      <div className={rootCls} data-agent-view="">
        {onBack && (
          <header className="ag-head">
            <div className="ag-head-inner">
              <div className="ag-head-top">
                <button type="button" className="icon-button ag-back" aria-label={backLabel} onClick={onBack}>
                  <Icon name="back" size={18} />
                </button>
                <div className="ag-head-id"><div className="ag-head-row"><h2>{backLabel}</h2></div></div>
              </div>
            </div>
          </header>
        )}
        <div className="ag-empty boxed stack" role="alert">
          {goneCite && onDismissGoneCite && <CiteGoneBanner cite={goneCite} onClose={onDismissGoneCite} />}
          <p>{error}</p>
          <div className="orders">
            {onBack && <Button kind="main" type="button" className="go" onClick={onBack}>{backLabel}</Button>}
            {onRetry && <Button feelKind={false} type="button" onClick={onRetry}>Try again</Button>}
            {questUrl && <a className="button quiet" href={questUrl}>Open the quest</a>}
            {!questUrl && chatUrl && <a className="button quiet" href={chatUrl}>Open the conversation</a>}
          </div>
        </div>
      </div>
    )
  }

  if (!data || !agent) {
    return (
      <div className={rootCls} data-agent-view="">
        <div className="ag-empty boxed" role="status">
          <p>No agent selected.</p>
        </div>
      </div>
    )
  }

  const title = agentTitle(agent, { hero, projectName: project?.name })
  const effectiveCiteSource: CiteSource | undefined = citeDisabled
    ? undefined
    : providedCiteSource ?? (
      project?.id
        ? isGod
          ? { project: project.id, turn: agent.started, from: "god", where: "God's turn" }
          : questId
            ? {
                quest: questId,
                project: project.id,
                agent: agent.thread,
                from: "quest",
                where: questN !== undefined ? `Quest ${questN}: ${snippet(questTitle ?? "", 60)}, ${title}` : title,
              }
            : undefined
        : undefined
    )
  const subtitle = isGod
    ? (agent.room ? "With a member's words" : "With the owner's words")
    : task?.title ?? questTitle
  const modelLabel = formatModel(agent.model)
  const endedWord = agent.state === "done"
    ? "This agent has finished."
    : agent.state === "failed"
      ? "This agent failed."
      : agent.state === "lost"
        ? "This agent was lost."
        : "This agent was stopped."

  return (
    <div className={rootCls} data-agent-view="" data-role={agent.role} data-state={agentStateInfo(agent.state, Boolean(question)).key}>
      <header className="ag-head">
        <div className="ag-head-inner">
          <div className="ag-head-top">
            {onBack && (
              <button type="button" className="icon-button ag-back" aria-label={backLabel} onClick={onBack}>
                <Icon name="back" size={18} />
              </button>
            )}
            <AgentEmblem
              role={agent.role}
              hero={hero}
              projectId={project?.id}
              projectLogoId={project?.logo?.show?.id}
            />
            <div className="ag-head-id">
              <div className="ag-head-row">
                <h2>{title}</h2>
                <AgentStateBadge state={agent.state} waiting={Boolean(question)} />
              </div>
              {subtitle && <p className="ag-subtitle">{subtitle}</p>}
            </div>
            {threadUrl && <MissionControl key={threadUrl} compact place={place} onOpen={onReadThread} roots={[{
              url: threadUrl, title, started: agent.started, status: agentStateInfo(agent.state).word,
              running: agent.state === "running",
            }]} />}
          </div>

          <div className="ag-context">
            <dl className="ag-meta">
              {modelLabel && (
                <div>
                  <dt>Model</dt>
                  <dd><code title={agent.model}>{modelLabel}</code></dd>
                </div>
              )}
              <div>
                <dt>Server</dt>
                <dd>{agent.server}</dd>
              </div>
              <div>
                <dt>Time</dt>
                <dd><Duration started={agent.started} ended={agent.ended} now={now} /></dd>
              </div>
            </dl>
            {threadUrl && <FullThread key={threadUrl} url={threadUrl} title={title} place={place} onOpen={onReadThread} />}
          </div>

          {agent.why && (
            <p className="ag-why" role="status">{agent.why}</p>
          )}
        </div>
      </header>

      <div className="ag-body-wrap">
        <div
          ref={scrollRef}
          className="ag-scroll"
          onScroll={handleScroll}
          tabIndex={0}
          aria-label="Agent transcript"
        >
          <div ref={streamRef} className="ag-stream">
            {goneCite && onDismissGoneCite && <CiteGoneBanner cite={goneCite} onClose={onDismissGoneCite} />}
            {!threadUrl && <p className="ag-quiet">Single commands and edits are not shown here.</p>}

            {data.gone && (
              <div className="ag-banner" data-kind="kept" role="status">
                {data.gone}
              </div>
            )}

            {(data.cut || (data.omitted ?? 0) > 0 || data.cutWhy) && (
              <div className="ag-banner" data-kind="cut" role="status">
                {data.cutWhy || (data.omitted
                  ? `${data.omitted} older message${data.omitted === 1 ? "" : "s"} left out to stay within size limits.`
                  : "This transcript was shortened to stay within size limits.")}
              </div>
            )}

            {error && (
              <div className="ag-banner" data-kind="warn" role="alert">
                <span>{error}</span>
                {onRetry && <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={onRetry}>Try again</Button>}
              </div>
            )}

            {data.first > 0 && onLoadOlder && (
              <div className="ag-older-bar">
                <Button feelKind={false}
                  type="button"
                  className="quiet ag-older-btn"
                  disabled={loadingOlder}
                  onClick={triggerLoadOlder}
                >
                  {loadingOlder ? "Loading older messages…" : `Load older messages (${data.first} earlier)`}
                </Button>
              </div>
            )}

            <div
              className="ag-turns"
              role="log"
              aria-live="polite"
              aria-relevant="additions"
              aria-label="Agent messages"
            >
              {turns.length === 0 ? (
                <div className="ag-none">
                  {isRunning ? (
                    <div className="thinking" role="status">
                      <i /><i /><i />
                      <span>Waiting for the first message…</span>
                    </div>
                  ) : (
                    <p className="dim">{data.gone ? "No saved messages for this agent." : "No messages were kept for this agent."}</p>
                  )}
                </div>
              ) : (
                turns.map((group, gIdx) => (
                  <section key={`${group.turn}-${group.messages[0]!.i}`} className="ag-turn" data-turn={group.turn}>
                    {(turns.length > 1 || group.turn > 1) && gIdx > 0 && (
                      <div className="ag-turn-sep" aria-hidden="true"><span>Turn {group.turn}</span></div>
                    )}
                    {group.messages.map(msg => {
                      const extra = extraParts[msg.i]
                      return (
                        <MessageItem
                          key={msg.i}
                          msg={msg}
                          role={agent.role}
                          extraText={extra?.text}
                          loadedParts={extra?.loaded ?? 1}
                          loadingPart={loadingParts[msg.i]}
                          partError={partErrors[msg.i]}
                          onLoadPart={onLoadPart}
                          place={place}
                          citeSource={effectiveCiteSource}
                        />
                      )
                    })}
                  </section>
                ))
              )}

              {isRunning && turns.length > 0 && !question && (
                <div className="ag-working" role="status">
                  <div className="thinking" aria-hidden="true"><i /><i /><i /></div>
                  <span>Working…</span>
                </div>
              )}
            </div>
          </div>
        </div>

        {hasNew && (
          <Button kind="main" feelKind={false} type="button" className="ag-fresh" onClick={jumpToNewest}>
            New messages
          </Button>
        )}
      </div>

      <footer className="ag-foot">
        {isGod ? (
          <div className="ag-foot-note">
            <span>Talk to this God in its conversation.</span>
            {chatUrl && (
              <a className="button quiet" href={chatUrl}>
                Open the conversation
              </a>
            )}
          </div>
        ) : isRunning ? (
          <div className="ag-compose-stack">
            {question && (
              renderQuestion
                ? renderQuestion(question, ans => { void submitText(ans) })
                : <QuestionPanel question={question} place={place} disabled={sending} onChoose={ans => { void submitText(ans) }} />
            )}

            {showError && <p className="ag-say-err" role="alert">{showError}</p>}
            {hiddenNotice && <p className="ag-say-note" role="status">{hiddenNotice}</p>}

            <form className="ag-say" onSubmit={onFormSubmit}>
              <textarea
                name="text"
                rows={2}
                maxLength={20_000}
                value={draft}
                disabled={sending}
                aria-label="Write to this agent"
                placeholder={question ? "Answer or write to this agent" : "Write to this agent"}
                onChange={e => { setDraft(e.target.value); if (localError) setLocalError("") }}
                onKeyDown={e => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    e.currentTarget.form?.requestSubmit()
                  }
                }}
              />
              <button
                type="submit"
                className="send ag-send"
                disabled={sending || !draft.trim()}
                aria-label="Send message to this agent"
              >
                <Icon name="send" size={18} />
              </button>
            </form>
          </div>
        ) : (
          <div className="ag-foot-note">
            <span>{endedWord} To add something, open the quest.</span>
            {questUrl && <a className="button quiet" href={questUrl}>Open the quest</a>}
          </div>
        )}
      </footer>
    </div>
  )
}

// --- Default HTTP loader for /agents/* ---

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, { signal, credentials: "same-origin", cache: "no-store" })
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err
    throw new Error("No connection. Check your connection and try again.")
  }
  if (!res.ok) {
    let msg = ""
    try {
      const body = await res.json() as { wrong?: unknown }
      if (typeof body?.wrong === "string") msg = body.wrong.trim()
    } catch {}
    if (!msg) {
      if (res.status === 401) msg = "Sign in to view this agent."
      else if (res.status === 404) msg = "This agent could not be found."
      else msg = "Could not load this agent."
    }
    throw new Error(msg)
  }
  return await res.json() as T
}

const defaultLoader: AgentLoader = {
  page(url, opts) {
    const q = new URLSearchParams()
    if (opts?.have) q.set("have", opts.have)
    if (opts?.before !== undefined) q.set("before", String(opts.before))
    const full = q.size ? `${url}?${q.toString()}` : url
    return fetchJson<AgentTranscriptPage | { same: true }>(full, opts?.signal)
  },
  part(url, message, part, signal) {
    return fetchJson<AgentMessagePart>(`${url}?message=${message}&part=${part}`, signal)
  },
  async list(questId, signal) {
    const res = await fetchJson<{ agents: AgentRun[] }>(`/agents/quest/${encodeURIComponent(questId)}`, signal)
    return Array.isArray(res.agents) ? res.agents : []
  },
}

// --- AgentPage: stateful loader, 3s visibility-aware poller, part & older-message loader, socket say ---

export type AgentPageTarget =
  | { kind: "quest"; questId: string; thread: string }
  | { kind: "god"; projectId: string; started: number }

export type AgentPageProps = {
  target: AgentPageTarget
  scope?: PlaceScope
  hero?: Leader
  tasks?: readonly Task[]
  questN?: number
  questTitle?: string
  project?: Pick<Project, "id" | "name" | "logo">
  citeDisabled?: boolean
  /** Known changed files for turning worktree/file paths in Markdown into Changes links. */
  changedFiles?: readonly string[]
  /** Known threads of this quest for turning T3 thread links in Markdown into Agent links. */
  questThreads?: readonly string[] | ReadonlyMap<string, string>
  onBack?: () => void
  backLabel?: string
  /** Polling interval in ms while live and visible (default 3000). */
  pollMs?: number
  /** Custom loader for tests. */
  load?: Partial<AgentLoader>
  /** Custom say handler for tests; defaults to socket order `agent.say`. */
  onSay?: (text: string, id: string) => AgentSayResult | Promise<AgentSayResult>
  renderQuestion?: AgentViewProps["renderQuestion"]
  now?: number
  className?: string
}

function targetUrl(target: AgentPageTarget): string {
  return target.kind === "quest"
    ? `/agents/quest/${encodeURIComponent(target.questId)}/${encodeURIComponent(target.thread)}`
    : `/agents/god/${encodeURIComponent(target.projectId)}/${encodeURIComponent(String(target.started))}`
}

function mergePageMessages(
  existing: readonly AgentPageMessage[],
  incoming: readonly AgentPageMessage[],
): AgentPageMessage[] {
  const byIdx = new Map<number, AgentPageMessage>()
  for (const m of existing) byIdx.set(m.i, m)
  for (const m of incoming) byIdx.set(m.i, m)
  return [...byIdx.values()].sort((a, b) => a.i - b.i)
}

export function AgentPage({
  target,
  scope,
  hero,
  tasks,
  questN,
  questTitle,
  project,
  citeDisabled,
  changedFiles,
  questThreads,
  onBack,
  backLabel,
  pollMs = 3_000,
  load,
  onSay,
  renderQuestion,
  now,
  className,
}: AgentPageProps) {
  const wrong = useLiveStore(s => s.wrong)
  const url = targetUrl(target)
  const loader = useMemo<AgentLoader>(() => ({
    page: load?.page ?? defaultLoader.page,
    part: load?.part ?? defaultLoader.part,
    list: load?.list ?? defaultLoader.list,
  }), [load?.page, load?.part, load?.list])

  const [data, setData] = useState<AgentTranscriptPage | undefined>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [extraParts, setExtraParts] = useState<Record<number, { text: string; loaded: number }>>({})
  const [loadingParts, setLoadingParts] = useState<Record<number, boolean>>({})
  const [partErrors, setPartErrors] = useState<Record<number, string>>({})
  const [sayError, setSayError] = useState("")
  const [reloadTick, setReloadTick] = useState(0)
  const [readQuest, setReadQuest] = useState<string>()
  const [loadedFiles, setLoadedFiles] = useState<string[] | undefined>(undefined)
  const [goneCite, setGoneCite] = useState<CiteTarget | undefined>()
  const [activeCiteJump, setActiveCiteJump] = useState<{ seq: number; req: CiteOpenRequest } | undefined>()

  const streamRef = useRef<HTMLDivElement | null>(null)
  const dataRef = useRef(data)
  dataRef.current = data
  const extraPartsRef = useRef(extraParts)
  extraPartsRef.current = extraParts
  const markRef = useRef("")
  const sentAtRef = useRef(0)
  const abortRef = useRef<AbortController | undefined>(undefined)

  // Register `openCite` jump-back handler for this agent page or God's turn.
  useEffect(() => {
    return registerCiteHandler(req => {
      const c = req.cite
      const matches = target.kind === "quest"
        ? c.quest === target.questId && c.agent === target.thread
        : c.turn === target.started && (!c.project || c.project === target.projectId)
      if (!matches) return false
      setGoneCite(undefined)
      setActiveCiteJump({ seq: req.seq, req })
      return true
    })
  }, [target.kind, target.kind === "quest" ? target.questId : target.projectId, target.kind === "quest" ? target.thread : target.started])

  // Fulfill an active cite jump once initial loading settles (auto-loading long message parts and older pages).
  useEffect(() => {
    if (!activeCiteJump || loading) return
    let cancelled = false
    const { req } = activeCiteJump
    const passage = req.cite.text
    const waitFrames = () => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))

    const highlight = (el: HTMLElement) => highlightPassageInElement(el, passage, () => {
      el.dataset.flash = "true"
      setTimeout(() => { delete el.dataset.flash }, 2600)
    })

    const highlightMessage = async (msgIndex: number, openTold: boolean): Promise<boolean> => {
      await waitFrames()
      if (cancelled) return false
      const msgEl = streamRef.current?.querySelector<HTMLElement>(`[data-msg="${msgIndex}"]`)
      if (!msgEl) return false
      if (openTold && msgEl.tagName === "DETAILS") {
        ;(msgEl as HTMLDetailsElement).open = true
        await waitFrames()
        if (cancelled) return false
      }
      if (findPassageRanges(msgEl, passage).length === 0) {
        const rawDetails = msgEl.querySelector<HTMLDetailsElement>("details.ag-raw")
        if (rawDetails && !rawDetails.open) {
          rawDetails.open = true
          await waitFrames()
          if (cancelled) return false
        }
      }
      if (findPassageRanges(msgEl, passage).length > 0) {
        highlight(msgEl)
        return true
      }
      return false
    }

    const messageHasText = (m: AgentPageMessage, fullText: string): boolean => {
      if (passageStillInText(passage, fullText)) return true
      if (m.result && passageStillInText(passage, JSON.stringify(m.result))) return true
      return false
    }

    const checkMessages = async (list: readonly AgentPageMessage[], partsMap: Record<number, { text: string; loaded: number }>): Promise<boolean> => {
      // 1. Check already-loaded text and DOM.
      for (const m of list) {
        if (cancelled) return false
        const extra = partsMap[m.i]?.text ?? ""
        const fullText = extra ? `${m.text}${extra}` : m.text
        if (messageHasText(m, fullText)) {
          if (await highlightMessage(m.i, m.who === "told")) return true
          const el = streamRef.current?.querySelector<HTMLElement>(`[data-msg="${m.i}"]`)
          if (el && highlight(el)) {
            return true
          }
        }
      }
      // 2. Check rendered DOM directly (handles rendered result labels / Markdown text).
      for (const m of list) {
        if (cancelled) return false
        const msgEl = streamRef.current?.querySelector<HTMLElement>(`[data-msg="${m.i}"]`)
        if (msgEl && findPassageRanges(msgEl, passage).length > 0) {
          highlight(msgEl)
          return true
        }
      }
      // 3. Auto-load additional parts of long agent messages until the passage is found.
      for (const m of list) {
        if (cancelled) return false
        const totalParts = m.parts ?? 1
        let loaded = partsMap[m.i]?.loaded ?? 1
        if (totalParts <= 1 || loaded >= totalParts) continue
        let combinedExtra = partsMap[m.i]?.text ?? ""
        while (loaded < totalParts && !cancelled) {
          try {
            const res = await loader.part(url, m.i, loaded)
            if (cancelled) return false
            combinedExtra = `${combinedExtra}${res.text}`
            loaded = res.part + 1
            partsMap[m.i] = { text: combinedExtra, loaded }
            const snapText = combinedExtra
            const snapLoaded = loaded
            setExtraParts(prev => ({ ...prev, [m.i]: { text: snapText, loaded: snapLoaded } }))
            if (passageStillInText(passage, `${m.text}${snapText}`)) {
              if (await highlightMessage(m.i, m.who === "told")) return true
              const el = streamRef.current?.querySelector<HTMLElement>(`[data-msg="${m.i}"]`)
              if (el && highlight(el)) {
                return true
              }
            }
          } catch {
            break
          }
        }
      }
      return false
    }

    ;(async () => {
      const cur = dataRef.current
      if (error || !cur || cur.messages.length === 0) {
        if (!cancelled) {
          setGoneCite(req.cite)
          req.resolve("reached")
          setActiveCiteJump(undefined)
        }
        return
      }

      const localParts: Record<number, { text: string; loaded: number }> = { ...extraPartsRef.current }
      if (await checkMessages(cur.messages, localParts)) {
        if (!cancelled) {
          req.resolve("reached")
          setActiveCiteJump(undefined)
        }
        return
      }

      // 4. Load older pages if available (bounded to 5 pages).
      let curFirst = cur.first
      let pages = 0
      while (curFirst > 0 && pages < 5 && !cancelled) {
        pages++
        try {
          const olderRes = await loader.page(url, { before: curFirst })
          if (cancelled || "same" in olderRes || !olderRes.messages.length) break
          curFirst = olderRes.first
          setData(prev => {
            if (!prev) return olderRes
            const merged = mergePageMessages(olderRes.messages, prev.messages)
            return { ...prev, messages: merged, first: Math.min(prev.first, olderRes.first) }
          })
          await waitFrames()
          if (await checkMessages(olderRes.messages, localParts)) {
            if (!cancelled) {
              req.resolve("reached")
              setActiveCiteJump(undefined)
            }
            return
          }
        } catch {
          break
        }
      }

      if (!cancelled) {
        setGoneCite(req.cite)
        req.resolve("reached")
        setActiveCiteJump(undefined)
      }
    })()

    return () => { cancelled = true }
  }, [activeCiteJump, loading, error, loader, url])

  // Lazily load changed file paths for a quest agent only if a message actually mentions a local path.
  const needsChangedFiles = useMemo(() => {
    if (target.kind !== "quest" || changedFiles !== undefined || !data?.messages.length) return false
    for (const m of data.messages) {
      if (hasLocalFileRef(m.text)) return true
      if (m.result && hasLocalFileRef(JSON.stringify(m.result))) return true
    }
    return false
  }, [target.kind, changedFiles, data?.messages])

  useEffect(() => {
    setLoadedFiles(undefined)
  }, [target.kind === "quest" ? target.questId : ""])

  useEffect(() => {
    if (target.kind !== "quest" || (!needsChangedFiles && readQuest !== target.questId) || changedFiles !== undefined || loadedFiles !== undefined) return
    const cached = getLatestQuestSummary(target.questId)
    if (cached) {
      setLoadedFiles(cached.files)
      return
    }
    const ac = new AbortController()
    void fetchQuestSummary(target.questId, undefined, ac.signal).then(info => {
      if (!ac.signal.aborted) setLoadedFiles(info?.files ?? [])
    })
    return () => ac.abort()
  }, [target.kind, target.kind === "quest" ? target.questId : "", needsChangedFiles, loadedFiles, readQuest, changedFiles])

  // Track socket refusal (`live.wrong`) shortly after sending via default `agent.say`.
  useEffect(() => {
    if (!wrong) return
    if (Date.now() - sentAtRef.current < 10_000) {
      setSayError(wrong)
    }
  }, [wrong])

  // Reset state when switching to a different agent target.
  useEffect(() => {
    markRef.current = ""
    setData(undefined)
    setLoading(true)
    setError("")
    setExtraParts({})
    setLoadingParts({})
    setPartErrors({})
    setSayError("")
    setGoneCite(undefined)
  }, [url])

  // Initial load and manual retry.
  useEffect(() => {
    const ac = new AbortController()
    abortRef.current?.abort()
    abortRef.current = ac
    setLoading(true)
    setError("")

    loader.page(url, { signal: ac.signal }).then(
      res => {
        if (ac.signal.aborted || "same" in res) return
        markRef.current = res.mark
        setData(res)
        setLoading(false)
      },
      err => {
        if (ac.signal.aborted) return
        setError(err instanceof Error ? err.message : "Could not load this agent.")
        setLoading(false)
      },
    )
    return () => ac.abort()
  }, [url, loader, reloadTick])

  const pollOnce = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await loader.page(url, { have: markRef.current || undefined, signal })
      if (signal?.aborted || "same" in res) return
      markRef.current = res.mark
      setError("")
      setData(prev => {
        if (!prev) return res
        const merged = mergePageMessages(prev.messages, res.messages)
        const first = merged.length ? Math.min(prev.first, res.first, merged[0]!.i) : res.first
        return { ...res, messages: merged, first }
      })
    } catch (err) {
      if (signal?.aborted) return
      // Keep existing messages visible on transient poll errors.
      setError(err instanceof Error ? err.message : "Could not refresh this agent.")
    }
  }, [loader, url])

  // Poll every 3 seconds with mark while live AND page is visible; stop once ended.
  const isLive = Boolean(data?.live && data?.agent.state === "running")
  useEffect(() => {
    if (!isLive) return
    let active = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let inflight: AbortController | undefined

    const isVisible = () => typeof document === "undefined" || document.visibilityState === "visible"

    const schedule = () => {
      clearTimeout(timer)
      if (!active || !isVisible()) return
      timer = setTimeout(() => {
        void run()
      }, pollMs)
    }

    const run = async () => {
      if (!active || !isVisible()) return
      inflight?.abort()
      const ac = new AbortController()
      inflight = ac
      await pollOnce(ac.signal)
      if (active) schedule()
    }

    const onVisibility = () => {
      if (!active) return
      if (isVisible()) {
        clearTimeout(timer)
        void run()
      } else {
        clearTimeout(timer)
        inflight?.abort()
      }
    }

    schedule()
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility)
    }

    return () => {
      active = false
      clearTimeout(timer)
      inflight?.abort()
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility)
      }
    }
  }, [isLive, pollMs, pollOnce])

  const handleLoadOlder = useCallback(async () => {
    if (!data || data.first <= 0 || loadingOlder) return
    setLoadingOlder(true)
    try {
      const res = await loader.page(url, { before: data.first })
      if ("same" in res) return
      setData(prev => {
        if (!prev) return res
        const merged = mergePageMessages(res.messages, prev.messages)
        const first = Math.min(prev.first, res.first)
        return { ...prev, messages: merged, first }
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load older messages.")
    } finally {
      setLoadingOlder(false)
    }
  }, [data, loadingOlder, loader, url])

  const handleLoadPart = useCallback(async (messageIndex: number, nextPart: number) => {
    if (loadingParts[messageIndex]) return
    setLoadingParts(p => ({ ...p, [messageIndex]: true }))
    setPartErrors(p => {
      if (!p[messageIndex]) return p
      const next = { ...p }
      delete next[messageIndex]
      return next
    })
    try {
      const res = await loader.part(url, messageIndex, nextPart)
      setExtraParts(prev => {
        const cur = prev[messageIndex]
        return {
          ...prev,
          [messageIndex]: {
            text: `${cur?.text ?? ""}${res.text}`,
            loaded: res.part + 1,
          },
        }
      })
    } catch (err) {
      setPartErrors(p => ({
        ...p,
        [messageIndex]: err instanceof Error ? err.message : "Could not load more of this message.",
      }))
    } finally {
      setLoadingParts(p => ({ ...p, [messageIndex]: false }))
    }
  }, [loadingParts, loader, url])

  const handleSay = useCallback(async (text: string): Promise<AgentSayResult> => {
    if (target.kind !== "quest") return { ok: false, wrong: "Write to the God in its conversation." }
    setSayError("")
    const id = makeId()
    if (onSay) {
      const res = await onSay(text, id)
      const ok = typeof res === "boolean" ? res : res.ok
      if (ok) void pollOnce()
      return res
    }
    sentAtRef.current = Date.now()
    const ok = order("agent.say", { quest: target.questId, thread: target.thread, text, id })
    if (!ok) {
      return { ok: false, wrong: "Ichor is not connected right now. Your text stayed here." }
    }
    setTimeout(() => { void pollOnce() }, 500)
    return { ok: true }
  }, [target, onSay, pollOnce])

  const task = useMemo(() => {
    if (!data || data.agent.role === "god" || data.agent.n === undefined || !tasks?.length) return undefined
    return tasks.find(t => t.n === (data.agent as AgentRun).n)
  }, [data, tasks])

  const effectiveFiles = changedFiles ?? loadedFiles

  const place = useMemo(() => {
    if (target.kind !== "quest") {
      return makePlacer({ files: effectiveFiles })
    }
    const effectiveScope: PlaceScope | undefined = scope ?? (project ? { at: "w", id: project.id } : undefined)
    return makePlacer({
      scope: effectiveScope,
      questId: target.questId,
      view: task ? `task-${task.n}` : "quest",
      files: effectiveFiles,
      threads: questThreads,
    })
  }, [target, scope, project, task, effectiveFiles, questThreads])

  const effectiveScope: PlaceScope | undefined = scope ?? (project ? { at: "w", id: project.id } : undefined)
  const questUrl = target.kind === "quest" && effectiveScope
    ? questHref(effectiveScope, target.questId)
    : undefined
  const chatUrl = target.kind === "god"
    ? chatHref(target.projectId)
    : undefined

  return <>
    <style>{agentCss}</style>
    <AgentView
      threadUrl={url}
      onReadThread={target.kind === "quest" ? () => setReadQuest(target.questId) : undefined}
      data={data}
      loading={loading}
      error={error}
      onRetry={() => setReloadTick(n => n + 1)}
      hero={hero}
      task={task}
      questId={target.kind === "quest" ? target.questId : undefined}
      questN={questN}
      questTitle={questTitle}
      project={project}
      citeDisabled={citeDisabled}
      goneCite={goneCite}
      onDismissGoneCite={() => setGoneCite(undefined)}
      streamRef={streamRef}
      questUrl={questUrl}
      chatUrl={chatUrl}
      onBack={onBack}
      backLabel={backLabel}
      place={place}
      extraParts={extraParts}
      loadingParts={loadingParts}
      partErrors={partErrors}
      onLoadPart={handleLoadPart}
      loadingOlder={loadingOlder}
      onLoadOlder={handleLoadOlder}
      onSay={target.kind === "quest" ? handleSay : undefined}
      sayError={sayError}
      renderQuestion={renderQuestion}
      now={now}
      className={className}
    />
  </>
}

// --- AgentList: all agents of a quest in order, with earlier tries of a task nested under it ---

export type GroupedAgent = {
  /** Primary (latest) run for this slot. */
  latest: AgentRun
  /** Earlier tries of the same task/check slot, oldest first. */
  earlier: AgentRun[]
  /** Earliest start timestamp in the group for chronological ordering. */
  firstStarted: number
}

const PARTY_ROLES = new Set<AgentRole>(["builder", "scout", "tester", "repair"])

function slotKey(a: AgentRun): string | undefined {
  if (a.n !== undefined && PARTY_ROLES.has(a.role)) return `task:${a.n}`
  if (a.n !== undefined && a.role === "check") return `check:${a.n}`
  return undefined
}

/**
 * Groups earlier retries of a task (or a task's helper check) under its latest run,
 * ordered chronologically by when that work first started.
 */
export function groupQuestAgents(agents: readonly AgentRun[]): GroupedAgent[] {
  const sorted = [...agents].sort((a, b) => a.started - b.started || a.thread.localeCompare(b.thread))
  const bySlot = new Map<string, AgentRun[]>()
  const result: GroupedAgent[] = []
  const placed = new Set<string>()

  for (const a of sorted) {
    const key = slotKey(a)
    if (key) {
      let arr = bySlot.get(key)
      if (!arr) bySlot.set(key, arr = [])
      arr.push(a)
    }
  }

  for (const a of sorted) {
    const key = slotKey(a)
    if (!key) {
      result.push({ latest: a, earlier: [], firstStarted: a.started })
      continue
    }
    if (placed.has(key)) continue
    placed.add(key)
    const runs = bySlot.get(key)!
    const latest = runs[runs.length - 1]!
    const earlier = runs.slice(0, -1)
    result.push({ latest, earlier, firstStarted: runs[0]!.started })
  }

  return result
}

export type AgentListProps = {
  questId: string
  /** Preloaded list of agents (if omitted, loads from /agents/quest/<questId>). */
  agents?: readonly AgentRun[]
  tasks?: readonly Task[]
  hero?: Leader
  scope?: PlaceScope
  hrefOf?: (agent: AgentRun) => string
  onOpen?: (agent: AgentRun) => void
  activeThread?: string
  now?: number
  loadAgents?: (questId: string, signal?: AbortSignal) => Promise<AgentRun[]>
  className?: string
}

export function AgentList({
  questId,
  agents: agentsProp,
  tasks,
  hero,
  scope,
  hrefOf,
  onOpen,
  activeThread,
  now,
  loadAgents,
  className,
}: AgentListProps) {
  const [loaded, setLoaded] = useState<AgentRun[] | undefined>(undefined)
  const [loading, setLoading] = useState(agentsProp === undefined)
  const [error, setError] = useState("")
  const [retryTick, setRetryTick] = useState(0)

  useEffect(() => {
    if (agentsProp !== undefined) {
      setLoading(false)
      setError("")
      return
    }
    const ac = new AbortController()
    const fn = loadAgents ?? defaultLoader.list!
    setLoading(true)
    setError("")
    fn(questId, ac.signal).then(
      list => {
        if (ac.signal.aborted) return
        setLoaded(list)
        setLoading(false)
      },
      err => {
        if (ac.signal.aborted) return
        setError(err instanceof Error ? err.message : "Could not load the agents of this quest.")
        setLoading(false)
      },
    )
    return () => ac.abort()
  }, [questId, agentsProp, loadAgents, retryTick])

  const agents = agentsProp ?? loaded ?? []
  const groups = useMemo(() => groupQuestAgents(agents), [agents])
  const taskByN = useMemo(() => new Map((tasks ?? []).map(t => [t.n, t])), [tasks])

  const linkFor = (a: AgentRun) => {
    if (hrefOf) return hrefOf(a)
    if (scope) return agentHref(scope, questId, a.thread)
    return `#agent/${encodeURIComponent(a.thread)}`
  }

  const missionRoot = (run: AgentRun) => ({
    url: `/agents/quest/${encodeURIComponent(questId)}/${encodeURIComponent(run.thread)}`,
    href: linkFor(run),
    title: agentTitle(run, { hero }),
    detail: [run.n && taskByN.get(run.n)?.title, run.server].filter(Boolean).join(" · "),
    status: agentStateInfo(run.state).word,
    running: run.state === "running",
    started: run.started,
  })

  const rootCls = className ? `ag-list-wrap ${className}` : "ag-list-wrap"

  if (loading && !agents.length) {
    return (
      <div className={rootCls} role="status">
        <p className="dim">Loading agents…</p>
      </div>
    )
  }

  if (error && !agents.length) {
    return (
      <div className={`${rootCls} boxed stack`} role="alert">
        <p>{error}</p>
        <div className="orders">
          <Button feelKind={false} type="button" onClick={() => setRetryTick(n => n + 1)}>Try again</Button>
        </div>
      </div>
    )
  }

  if (!groups.length) {
    return (
      <div className={rootCls}>
        <p className="dim">No agents have worked on this quest yet.</p>
      </div>
    )
  }

  return (
    <div className={rootCls} data-agent-list="">
      <MissionControl key={questId} roots={agents.map(missionRoot)}
        quest={scope && { scope, id: questId }}
        reload={async signal => (await (loadAgents ?? defaultLoader.list!)(questId, signal)).map(missionRoot)} />
      <ol className="ag-list">
        {groups.map(({ latest, earlier }) => {
          const task = latest.n !== undefined ? taskByN.get(latest.n) : undefined
          const href = linkFor(latest)
          const active = activeThread === latest.thread
          const label = agentTitle(latest, { hero })
          const modelText = formatModel(latest.model)
          return (
            <li key={latest.thread} className="ag-list-item" data-state={latest.state}>
              <a
                className="ag-row"
                href={href}
                aria-current={active ? "page" : undefined}
                onClick={e => {
                  if (onOpen) {
                    e.preventDefault()
                    onOpen(latest)
                  }
                }}
              >
                <AgentEmblem role={latest.role} hero={hero} compact />
                <div className="ag-row-main">
                  <div className="ag-row-top">
                    <b className="ag-row-who">{label}</b>
                    <AgentStateBadge state={latest.state} />
                  </div>
                  {task && <p className="ag-row-task">{task.title}</p>}
                  {latest.why && <p className="ag-row-why">{latest.why}</p>}
                  <div className="ag-row-meta">
                    <span>on {latest.server}</span>
                    <span><Duration started={latest.started} ended={latest.ended} now={now} /></span>
                    {modelText && <code title={latest.model}>{modelText}</code>}
                  </div>
                </div>
              </a>

              {earlier.length > 0 && (
                <ul className="ag-tries" aria-label={`Earlier tries for ${label}`}>
                  {earlier.map((prev, idx) => {
                    const prevHref = linkFor(prev)
                    const prevActive = activeThread === prev.thread
                    return (
                      <li key={prev.thread} className="ag-try" data-state={prev.state}>
                        <a
                          className="ag-try-link"
                          href={prevHref}
                          aria-current={prevActive ? "page" : undefined}
                          onClick={e => {
                            if (onOpen) {
                              e.preventDefault()
                              onOpen(prev)
                            }
                          }}
                        >
                          <span className="ag-try-num">Try {idx + 1}</span>
                          <AgentStateBadge state={prev.state} />
                          <span className="ag-try-meta">
                            <span><Duration started={prev.started} ended={prev.ended} now={now} /></span>
                            <span>on {prev.server}</span>
                          </span>
                          {prev.why && <span className="ag-try-why">{prev.why}</span>}
                        </a>
                      </li>
                    )
                  })}
                </ul>
              )}
            </li>
          )
        })}
      </ol>
    </div>
  )
}
