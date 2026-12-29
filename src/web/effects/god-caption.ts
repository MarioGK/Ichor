import type { CaptionPhase } from "./caption-clock.ts"
import type { MomentDetail } from "./types.ts"

export type GodCaptionFacts = {
  project: string
  questId?: string
  questN?: number
  title: string
  leaderId?: string
  leaderName?: string
  level?: number
  decision?: MomentDetail["decision"]
  report?: boolean
  confirmedLive?: boolean
  state: string
  text: string
  occurrence?: number
  moment: string
}

export type GodCaption = CaptionPhase & GodCaptionFacts

type Listener = (value: GodCaption | null) => void
type Controls = {
  refresh(): void
  dismiss(id: number): void
  expand(id: number, expanded: boolean): void
}

let controls: Controls | undefined
let target: { project: string; listener: Listener } | undefined
let current: GodCaption | null = null

// The mounted chat owns presentation only. The shared queue owns all time and data.
export function subscribeGodCaption(project: string, listener: Listener): () => void {
  target?.listener(null)
  const subscription = { project, listener }
  target = subscription
  current = null
  controls?.refresh()
  if (!current) listener(null)
  return () => {
    if (target !== subscription) return
    target = undefined
    current = null
    controls?.refresh()
  }
}

export function dismissGodCaption(id: number): void {
  if (current?.id === id) controls?.dismiss(id)
}

export function expandGodCaption(id: number, expanded: boolean): void {
  if (current?.id === id) controls?.expand(id, expanded)
}

export const godPresenter = {
  connect(queue: Controls) {
    controls = queue
    return () => {
      controls = undefined
      this.show(null)
    }
  },
  accepts(project: string) { return !!controls && target?.project === project },
  show(value: GodCaption | null) {
    if (value && value.project !== target?.project) return
    const previous = current
    current = value
    if (previous?.id !== value?.id || previous?.paused !== value?.paused ||
        previous?.folded !== value?.folded || previous?.expanded !== value?.expanded) target?.listener(value)
  },
}
