/** Local catalogue fixtures. No event dispatch, live destination lookup or delivery receipt. */
import { boardImpact } from "./impact-board.ts"
import { chatImpact } from "./impact-chat.ts"
import { detailImpact } from "./impact-detail.ts"
import { IMPACT_DURATIONS, startImpact, type ImpactScene } from "./impact.ts"
import { prefs, reducedMotion } from "./prefs.ts"
import { playImpactCue, soundEligible, type ActiveSound } from "./sound.ts"
import { claimSample } from "./stage.ts"
import type { MomentDetail } from "./types.ts"

function fixture(index: number, sample: HTMLElement): MomentDetail {
  const base = { sample, questId: "fx-preview" }
  switch (index) {
    case 0: return { ...base, name: "task", taskN: 2, impact: { done: 2, total: 3, fromPct: 33, toPct: 67 } }
    case 6: return { ...base, name: "task", taskN: 3, impact: { done: 3, total: 5, fromPct: 40, toPct: 60 } }
    case 1:
    case 7: return { ...base, name: "asks", decision: "release" }
    case 3: return { ...base, name: "judge" }
    case 4: return { ...base, name: "back", repairCount: 2 }
    default: return { ...base, name: index === 5 ? "live" : "delivered", report: false,
      impact: { confirmedLive: true, fromPct: index === 8 ? 82 : 85, toPct: 100 } }
  }
}

function previewScene(index: number, root: HTMLElement): ImpactScene | null {
  const detail = fixture(index, root)
  if (index < 3) return boardImpact(detail, root)
  if (index < 6) return detailImpact(detail, root)
  const facts = detail.impact
  return chatImpact({
    ...detail, ...facts,
    prevProgress: facts?.fromPct === undefined ? undefined : facts.fromPct / 100,
    nextProgress: facts?.toPct === undefined ? undefined : facts.toPct / 100,
  }, root)
}

export function sampleImpact(index: number, root: HTMLElement, done: () => void): (() => void) | null {
  const matches = () => root.isConnected && root.dataset.previewIndex === String(index)
  if (!Number.isInteger(index) || index < 0 || index >= IMPACT_DURATIONS.length || !matches()) return null

  const sounds: ActiveSound[] = []
  let stop: (() => void) | undefined
  let ended = false
  function dispose() {
    if (ended) return
    ended = true
    release?.()
    stop?.()
    for (const sound of sounds) sound.stop()
    sounds.length = 0
  }
  const release = claimSample(root, dispose)
  if (!release) return null
  const scene = previewScene(index, root)
  if (!scene || scene.index !== index) {
    scene?.cleanup()
    dispose()
    return null
  }

  const audible = soundEligible()
  const strength = prefs().strength
  const reduced = reducedMotion()
  const current = () => matches() && prefs().strength === strength && reducedMotion() === reduced
  stop = startImpact(scene, root, (i, hit) => {
    if (!audible) return
    const sound = playImpactCue(i, hit)
    if (sound) sounds.push(sound)
  }, () => {
    if (ended) return
    dispose()
    done()
  }, { current, abort: dispose })
  return ended ? null : dispose
}
