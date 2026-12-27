/**
 * Theme detection, quest sigil resolver, Glyph icon entry point, and forged SVG SigilFrame renderer.
 */
import { useMemo } from "react"
import { svgUrl, useBeing, useSubject } from "../art.tsx"
import { frames, type FrameKind } from "../../frames.ts"
import { sigil as sigilByNumber, vacant as vacantSigil } from "../../sigils.ts"
import { beingSvg, resolveBeingId, type BeingState } from "../sigil/being.ts"
import { ACT_CATALOGUE, chooseFor, subjectFor, SUBJECT_CATALOGUE } from "../sigil/catalogue.ts"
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
import {
  ACT_IDS,
  GROUND_IDS,
  questSigil,
  SUBJECT_IDS,
  type ActId,
  type GroundId,
  type QuestState as SigilQuestState,
  type SubjectId,
} from "../sigil/quest.ts"
import { relic, RELIC_SHOWCASE, type RelicSpec } from "../sigil/relics.ts"
import {
  angel,
  angel256,
  citadel,
  emptyScene,
  type CitadelStage,
  type CitadelState,
  type EmptySceneName,
} from "../sigil/world.ts"
import type { Doing, QuestGlance, Tone } from "../types.ts"

export type CitadelHealth = CitadelState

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

function hashStr(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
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

// A title appears in chat, the board and the map. Cache only its artwork, never its live state.
const titleArt = new Map<string, Omit<QuestSigilSpec, "state">>()

/** Picks a fitting deterministic (subject, act, ground, state) for any quest from its title/gets/id. */
export function pickQuestSigil(q: {
  id?: string
  n?: number
  title?: string
  gets?: string
  tone?: Tone
  state?: string
  subject?: SubjectId
  act?: ActId
  ground?: GroundId
  /** What the Leader chose. It wins over what the title says. */
  sigil?: { subject: SubjectId; act: ActId; ground: GroundId }
  sigilState?: SigilQuestState
}): QuestSigilSpec {
  if (q.sigil && SUBJECT_IDS.includes(q.sigil.subject) && ACT_IDS.includes(q.sigil.act) && GROUND_IDS.includes(q.sigil.ground)) {
    return { ...q.sigil, state: q.sigilState ?? toneToSigilState(q.tone, q.state) }
  }
  const state = q.sigilState ?? toneToSigilState(q.tone, q.state)
  const title = !q.subject && !q.act && !q.ground ? q.title : undefined
  const cached = title && titleArt.get(title)
  if (cached) return { ...cached, state }
  // Else only the title counts: every page knows it, so a quest has the same picture everywhere.
  const auto = q.subject && q.act && q.ground ? "none" : chooseFor(q.title ?? "")
  const picked = auto !== "none" ? auto : undefined
  // Nearly every wish names the God, so that word says nothing about it.
  const hay = (q.title ?? "").toLowerCase().replace(/\bgod\b/g, "")
  const seed = hashStr(q.title || q.id || String(q.n ?? 0))

  let subject: SubjectId | undefined = q.subject ?? picked?.subject ?? subjectFor((q.title ?? "").replace(/\bgod\b/gi, ""))
  if (!subject) {
    let bestScore = 0
    for (const id of SUBJECT_IDS) {
      const entry = SUBJECT_CATALOGUE[id]
      let score = 0
      for (const word of entry.near) {
        if (hay.includes(word)) score += word.length
      }
      if (score > bestScore) {
        bestScore = score
        subject = id
      }
    }
    subject ??= SUBJECT_IDS[seed % SUBJECT_IDS.length]!
  }

  let act: ActId | undefined = q.act ?? picked?.act
  if (!act) {
    let bestScore = 0
    for (const id of ACT_IDS) {
      const entry = ACT_CATALOGUE[id]
      let score = 0
      for (const word of entry.near) {
        if (hay.includes(word)) score += word.length
      }
      if (score > bestScore) {
        bestScore = score
        act = id
      }
    }
    act ??= ACT_IDS[(seed >>> 5) % ACT_IDS.length]!
  }

  const ground: GroundId = q.ground ?? picked?.ground ?? GROUND_IDS[(seed >>> 9) % GROUND_IDS.length]!
  if (title) {
    if (titleArt.size >= 256) titleArt.delete(titleArt.keys().next().value!)
    titleArt.set(title, { subject, act, ground })
  }
  return { subject, act, ground, state }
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
  | "citadel"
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
  citadelStage?: CitadelStage
  citadelHealth?: CitadelHealth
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

/**
 * Unified forged SVG art frame:
 * - kind="quest": pure questSigil() from src/web/game/sigil/quest.ts (state baked into frame, small & large)
 * - kind="leader"|"builder"|"checker"|"judge": pure beingSvg() from src/web/game/sigil/being.ts (state shown by eyes & light planes, NO corner red bobble)
 * - kind="citadel"|"workspace": pure citadel() from src/web/game/sigil/world.ts
 * - kind="angel": pure angel() / angel256() from src/web/game/sigil/world.ts
 * - kind="relic": pure relic() from src/web/game/sigil/world.ts
 * - kind="empty": pure emptyScene() from src/web/game/sigil/world.ts
 * - custom `src` or `vacant` or `person`/`ichor`: framed sigil SVG
 */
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
  citadelStage = 4,
  citadelHealth,
  judgeState = "fighting",
  relic: relicProp = RELIC_SHOWCASE.pages,
  emptyKind = "no-quests",
  glow,
}: SigilFrameViewProps) {
  const theme = useThemeMode()
  const isBeingKind = !src && !vacant && (kind === "leader" || kind === "builder" || kind === "checker" || kind === "judge")
  const beingInput = isBeingKind
    ? (being ?? (sigil !== undefined ? Math.max(1, sigil) : kind === "judge" ? "vesper" : "sable"))
    : undefined
  const beingCanonicalId = beingInput !== undefined ? resolveBeingId(beingInput) : undefined
  const beingReady = useBeing(beingCanonicalId)
  const spec = useMemo(
    () => (kind === "quest" && !src && !vacant ? pickQuestSigil({ ...quest, tone: quest?.tone ?? tone }) : undefined),
    [kind, src, vacant, quest, tone],
  )
  const subjectReady = useSubject(spec?.subject)

  const art = useMemo<{ url: string; w: number; h: number; isLive?: boolean } | null>(() => {
    if (src || vacant) return null
    if (spec) {
      if (!subjectReady) return { url: "", w: size, h: size }
      const url = drawn(["quest", spec.subject, spec.act, spec.ground, spec.state, theme, size],
        () => questSigil(spec.subject, spec.act, spec.ground, spec.state, { theme, size }))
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
    if (kind === "citadel" || kind === "workspace") {
      const health: CitadelHealth = citadelHealth ?? (tone === "bad" ? "cracked" : "whole")
      const w = Math.round(size * (160 / 112))
      const svg = citadel(citadelStage, health, { tone: theme, active: active ?? tone !== "calm", size: w })
      return { url: svgToDataUrl(svg), w, h: size, isLive: tone === "done" }
    }
    if (kind === "angel") {
      const svg = size >= 96
        ? angel256(judgeState, { tone: theme, active: judgeState !== "waiting", size })
        : angel(judgeState, { tone: theme, active: judgeState !== "waiting", size })
      return { url: svgToDataUrl(svg), w: size, h: size, isLive: judgeState === "beaten" }
    }
    if (kind === "relic") {
      const svg = relic(relicProp, { tone: theme, active: true, size })
      return { url: svgToDataUrl(svg), w: size, h: size, isLive: true }
    }
    if (kind === "empty") {
      const alias: Record<string, EmptySceneName> = {
        quests: "no-quests",
        heroes: "no-heroes",
        trophies: "archive",
      }
      const resolved = alias[emptyKind] ?? (emptyKind as EmptySceneName)
      const w = Math.round(size * (160 / 96))
      const svg = emptyScene(resolved, { tone: theme, active: false, size: w })
      return { url: svgToDataUrl(svg), w, h: size }
    }
    return null
  }, [beingReady, wearer, spec, subjectReady, src, vacant, kind, isBeingKind, beingCanonicalId, tone, theme, size, beingState, active, level, citadelHealth, citadelStage, judgeState, relicProp, emptyKind])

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
