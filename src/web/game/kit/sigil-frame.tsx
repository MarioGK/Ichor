/**
 * Lightweight Glyph & SigilFrame renderer for the first-load entry chunk.
 * Heavy sigil packs (catalogue/quest/subjects, relics, world scenes/angels) are lazy-loaded
 * on first mount of a frame that actually needs them.
 */
import { useEffect, useMemo, useState } from "react"
import { svgUrl, useBeing, useSubject } from "../art.tsx"
import { frames, type FrameKind } from "../../frames.ts"
import { sigil as sigilByNumber, vacant as vacantSigil } from "../../sigils.ts"
import { beingSvg, resolveBeingId, type BeingState } from "../sigil/being.ts"
import {
  classCrest,
  questState,
  stepEmblem,
  uiIcon,
  UI_ICON_NAMES,
  type ClassCrestName,
  type JudgeState,
  type QuestStateName,
  type StepName,
  type UiIconName,
} from "../sigil/icons.ts"
import { extendedUiIcon } from "../sigil/icons-more.ts"
import type { ActId, GroundId, QuestState as SigilQuestState, SubjectId } from "../sigil/quest.ts"
import type { RelicSpec } from "../sigil/relics.ts"
import type { EmptySceneName } from "../sigil/world.ts"
import type { Doing, QuestGlance, Tone } from "../types.ts"

export const svgToDataUrl = svgUrl

// Filtering a board unmounts whole rows. Reuse their finished drawings on remount.
const drawings = new Map<string, string>()
function drawn(inputs: readonly unknown[], render: () => string) {
  const key = JSON.stringify(inputs)
  const hit = drawings.get(key)
  if (hit) return hit
  const url = svgToDataUrl(render())
  if (drawings.size >= 128) drawings.delete(drawings.keys().next().value!)
  drawings.set(key, url)
  return url
}

/** Ichor is always dark. */
export const useThemeMode = (): "dark" | "light" => "dark"

export type QuestSigilSpec = {
  subject: SubjectId
  act: ActId
  ground: GroundId
  state: SigilQuestState
}

export function toneToSigilState(tone?: Tone, stateText?: string): SigilQuestState {
  const low = (stateText ?? "").toLowerCase()
  if (tone === "done" || low === "live" || low.includes("delivered")) return "live"
  if (low.includes("angel") || low.includes("judge") || low.includes("trial") || low.includes("round")) return "judge"
  if (tone === "wait" || tone === "calm" || low.includes("plan") || low.includes("wait") || low.includes("queue")) {
    return "planned"
  }
  return "building"
}

// --- Lazy-loaded sigil packs ---

type QuestPack = typeof import("./sigil-quest-pack.ts")
type RelicsPack = typeof import("../sigil/relics.ts")
type WorldPack = typeof import("../sigil/world.ts")

function makeLazyPack<T>(load: () => Promise<T>) {
  let mod: T | undefined
  let pending: Promise<T> | undefined
  return {
    get: () => mod,
    ensure: () => pending ??= load().then(m => (mod = m), e => { pending = undefined; throw e }),
  }
}

const questPack = makeLazyPack<QuestPack>(() => import("./sigil-quest-pack.ts"))
const relicsPack = makeLazyPack<RelicsPack>(() => import("../sigil/relics.ts"))
const worldPack = makeLazyPack<WorldPack>(() => import("../sigil/world.ts"))

function useLazyPack<T>(pack: { get: () => T | undefined; ensure: () => Promise<T> }, enabled: boolean): T | undefined {
  const current = pack.get()
  const [, setReady] = useState(0)
  useEffect(() => {
    if (!enabled || pack.get()) return
    let alive = true
    pack.ensure().then(() => { if (alive) setReady(n => n + 1) }, () => {})
    return () => { alive = false }
  }, [pack, enabled])
  return current
}

const UI_ICON_SET = new Set<string>(UI_ICON_NAMES)
const QUEST_STATE_SET = new Set<string>(["planned", "building", "waiting", "judging", "live", "stuck"])
const STEP_SET = new Set<string>(["plan", "build", "judge"])
const CREST_SET = new Set<string>(["smith", "scout", "healer", "mason", "seer", "warden"])

export type GlyphName =
  | UiIconName
  | QuestStateName
  | StepName
  | ClassCrestName

export function Glyph({
  name,
  size = 15,
  active = true,
  className,
}: {
  name: GlyphName
  size?: number
  active?: boolean
  className?: string
}) {
  const theme = useThemeMode()

  if (UI_ICON_SET.has(name)) {
    const svg = uiIcon(name as UiIconName, { tone: theme, active, size })
    return <img className={`gk-art-img${className ? ` ${className}` : ""}`} src={svgToDataUrl(svg)} width={size} height={size} alt="" aria-hidden="true" draggable={false} />
  }
  if (QUEST_STATE_SET.has(name)) {
    const svg = questState(name as QuestStateName, { tone: theme, active, size })
    return <img className={`gk-art-img${className ? ` ${className}` : ""}`} src={svgToDataUrl(svg)} width={size} height={size} alt="" aria-hidden="true" draggable={false} />
  }
  if (STEP_SET.has(name)) {
    const svg = stepEmblem(name as StepName, { tone: theme, active, size })
    return <img className={`gk-art-img${className ? ` ${className}` : ""}`} src={svgToDataUrl(svg)} width={size} height={size} alt="" aria-hidden="true" draggable={false} />
  }
  if (CREST_SET.has(name)) {
    const svg = classCrest(name as ClassCrestName, { tone: theme, active, size })
    return <img className={`gk-art-img${className ? ` ${className}` : ""}`} src={svgToDataUrl(svg)} width={size} height={size} alt="" aria-hidden="true" draggable={false} />
  }

  const svg = uiIcon("empty", { tone: theme, active, size })
  return <img className={`gk-art-img${className ? ` ${className}` : ""}`} src={svgToDataUrl(svg)} width={size} height={size} alt="" aria-hidden="true" draggable={false} />
}

export type SigilBaseRole =
  | FrameKind
  | Doing["kind"]
  | "quest"
  | "angel"
  | "relic"
  | "empty"

export type SigilFrameViewProps = {
  wearer?: string
  sigil?: number
  src?: string
  kind?: SigilBaseRole
  tone?: Tone
  size?: number
  level?: number
  active?: boolean
  vacant?: boolean
  label?: string
  className?: string
  quest?: Omit<Partial<QuestSigilSpec>, "state"> & {
    id?: string
    n?: number
    title?: string
    gets?: string
    tone?: Tone
    state?: string
    sigil?: QuestGlance["sigil"]
    sigilState?: SigilQuestState
  }
  being?: string | number
  beingState?: BeingState
  judgeState?: JudgeState
  relic?: RelicSpec
  emptyKind?: EmptySceneName | "quests" | "heroes" | "trophies"
  glow?: boolean
}

const FRAME_STROKES: Record<Tone, string> = {
  calm: "var(--silver)",
  run: "var(--blood-bright)",
  you: "var(--gold)",
  wait: "var(--text-2)",
  done: "var(--done-ink)",
  bad: "var(--bad-bright)",
}

export function SigilFrameView({
  wearer,
  sigil,
  src,
  kind = "leader",
  tone = "calm",
  size = 38,
  level,
  active,
  vacant,
  label,
  className,
  quest,
  being,
  beingState,
  judgeState = "fighting",
  relic: relicProp,
  emptyKind = "no-quests",
  glow,
}: SigilFrameViewProps) {
  const theme = useThemeMode()
  const needsQuest = kind === "quest" && !src && !vacant
  const needsRelic = kind === "relic" && !src && !vacant
  const needsWorld = (kind === "angel" || kind === "empty") && !src && !vacant

  const qPack = useLazyPack(questPack, needsQuest)
  const rPack = useLazyPack(relicsPack, needsRelic)
  const wPack = useLazyPack(worldPack, needsWorld)

  const isBeingKind = !src && !vacant && (kind === "leader" || kind === "builder" || kind === "checker" || kind === "judge")
  const beingInput = isBeingKind
    ? (being ?? (sigil !== undefined ? Math.max(1, sigil) : kind === "judge" ? "vesper" : "sable"))
    : undefined
  const beingCanonicalId = beingInput !== undefined ? resolveBeingId(beingInput) : undefined
  const beingReady = useBeing(beingCanonicalId)

  const spec = useMemo(
    () => (needsQuest && qPack ? qPack.pickQuestSigil({ ...quest, tone: quest?.tone ?? tone }) : undefined),
    [needsQuest, qPack, quest, tone],
  )
  const subjectReady = useSubject(spec?.subject)

  const art = useMemo<{ url: string; w: number; h: number; isLive?: boolean } | null>(() => {
    if (src || vacant) return null
    if (needsQuest) {
      if (!qPack || !spec || !subjectReady) return { url: "", w: size, h: size }
      const url = drawn(["quest", spec.subject, spec.act, spec.ground, spec.state, theme, size],
        () => qPack.questSigil(spec.subject, spec.act, spec.ground, spec.state, { theme, size }))
      return { url, w: size, h: size, isLive: spec.state === "live" }
    }
    if (isBeingKind && beingCanonicalId) {
      const st: BeingState =
        beingState ??
        (tone === "done"
          ? "won"
          : kind === "judge" && active
            ? "fighting"
            : active || tone === "run"
              ? "working"
              : "resting")
      const render = () => beingSvg(beingCanonicalId, level ?? 1, st, { wearer, theme, size })
      const url = beingReady ? drawn(["being", beingCanonicalId, level ?? 1, st, wearer, theme, size], render) : svgToDataUrl(render())
      return { url, w: size, h: size, isLive: st === "won" }
    }
    if (kind === "workspace") {
      const svg = extendedUiIcon("workspace", { tone: theme, size })
      return { url: svgToDataUrl(svg), w: size, h: size, isLive: tone === "done" }
    }
    if (needsWorld && kind === "angel") {
      if (!wPack) return { url: "", w: size, h: size }
      const svg = size >= 96
        ? wPack.angel256(judgeState, { tone: theme, active: judgeState !== "waiting", size })
        : wPack.angel(judgeState, { tone: theme, active: judgeState !== "waiting", size })
      return { url: svgToDataUrl(svg), w: size, h: size, isLive: judgeState === "beaten" }
    }
    if (needsRelic) {
      if (!rPack) return { url: "", w: size, h: size }
      const svg = rPack.relic(relicProp ?? rPack.RELIC_SHOWCASE.pages, { tone: theme, active: true, size })
      return { url: svgToDataUrl(svg), w: size, h: size, isLive: true }
    }
    if (needsWorld && kind === "empty") {
      const w = Math.round(size * (160 / 96))
      if (!wPack) return { url: "", w, h: size }
      const alias: Record<string, EmptySceneName> = {
        quests: "no-quests",
        heroes: "no-heroes",
        trophies: "archive",
      }
      const resolved = alias[emptyKind] ?? (emptyKind as EmptySceneName)
      const svg = wPack.emptyScene(resolved, { tone: theme, active: false, size: w })
      return { url: svgToDataUrl(svg), w, h: size }
    }
    return null
  }, [needsQuest, qPack, needsRelic, rPack, needsWorld, wPack, beingReady, wearer, spec, subjectReady, src, vacant, kind, isBeingKind, beingCanonicalId, tone, theme, size, beingState, active, level, judgeState, relicProp, emptyKind])

  const litGlow = glow ?? (art?.isLive || tone === "done")

  if (art) {
    return (
      <span
        className={`gk-sigil face${className ? ` ${className}` : ""}`}
        data-tone={tone}
        data-glow={litGlow || undefined}
        role={label ? "img" : undefined}
        aria-label={label}
        aria-hidden={label ? undefined : true}
        style={{ width: art.w, height: art.h }}
      >
        {art.url && <img className="gk-art-img" src={art.url} width={art.w} height={art.h} alt="" aria-hidden="true" draggable={false} />}
        {level !== undefined && kind !== "leader" && kind !== "builder" && kind !== "checker" && kind !== "judge" && (
          <span className="gk-sigil-lv" aria-hidden="true">{level}</span>
        )}
      </span>
    )
  }

  const fk: FrameKind = kind === "person" ? "person" : kind === "ichor" ? "workspace" : "leader"
  const f = frames[fk]
  const imgSrc = vacant ? vacantSigil : (src ?? sigilByNumber(sigil ?? 1))
  return (
    <span
      className={`gk-sigil face${vacant ? " nobody" : ""}${className ? ` ${className}` : ""}`}
      data-tone={tone}
      data-glow={litGlow || undefined}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
        <path
          d={f.d}
          fill="var(--ground)"
          stroke={FRAME_STROKES[tone]}
          strokeWidth={2.5}
          strokeLinejoin="round"
          strokeDasharray={vacant ? "6 4" : undefined}
        />
        <image href={imgSrc} x={f.x} y={f.y} width={f.s} height={f.s} />
      </svg>
      {level !== undefined && <span className="gk-sigil-lv" aria-hidden="true">{level}</span>}
    </span>
  )
}
