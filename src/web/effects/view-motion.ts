import { activeAnswer, subscribeAnswer } from "../answer-session.ts"
import { cancelControlMotion } from "./control-motion.ts"
import { prefs, reducedMotion, subscribePrefs, watchDevice } from "./prefs.ts"
export { routeDirection } from "./route-direction.ts"

type View = {
  scope: string
  key: string
  content: HTMLElement | null
  selected: HTMLElement | null
  direction: -1 | 1
}
type Part = "content" | "selection"
type Run = { scope: string; part: Part; target: HTMLElement; animation: Animation }
const committed = new Map<string, string>()
const running = new Set<Run>()
let observer: MutationObserver | undefined

function release(run: Run) {
  running.delete(run)
  if (!running.size) observer?.disconnect()
}

function stop(run: Run) {
  release(run)
  run.animation.cancel()
}

export function cancelView(scope: string): void {
  committed.delete(scope)
  for (const run of running) if (run.scope === scope) stop(run)
}

function stopAll() {
  for (const run of running) stop(run)
}

function holdsAnswer(target: HTMLElement) {
  const answer = activeAnswer()
  return !!answer && target.contains(answer.root)
}

if (typeof document !== "undefined") {
  // An editor can open before the page finishes sliding. Settle only its pane.
  subscribeAnswer(() => {
    for (const run of running) if (run.part === "content" && holdsAnswer(run.target)) stop(run)
  })
  subscribePrefs(stopAll)
  watchDevice(stopAll)
  document.addEventListener("visibilitychange", () => { if (document.hidden) stopAll() })
  window.addEventListener("pagehide", stopAll)
}

function play(scope: string, part: Part, target: HTMLElement, frames: Keyframe[], duration: number) {
  if (!target.isConnected || !target.animate) return
  if (part === "content" && holdsAnswer(target)) return
  // A pane and its nested panel may commit in either order. Move the outer
  // surface once, while independent siblings can both enter.
  for (const run of running) {
    if (run.part !== part) continue
    if (run.target.contains(target)) return
    if (target.contains(run.target)) stop(run)
  }
  if (part === "selection") cancelControlMotion(target)
  const animation = target.animate(frames, { id: "ichor-view-" + part, duration })
  const run = { scope, part, target, animation }
  animation.onfinish = animation.oncancel = () => release(run)
  running.add(run)
  if (running.size === 1 && typeof MutationObserver !== "undefined") {
    observer ??= new MutationObserver(() => {
      for (const run of running) if (!run.target.isConnected) stop(run)
    })
    observer.observe(document.documentElement, { childList: true, subtree: true })
  }
}

const travel = {
  calm: [2, 1, 0],
  strong: [8, 5, 3, 1, 0],
  wild: [16, 10, 6, 3, 1, 0],
}

/** Called on a committed change, never on initial render or a live refresh. */
export function moveView({ scope, key, content, selected, direction }: View): void {
  if (committed.get(scope) === key) return
  cancelView(scope)
  committed.set(scope, key)
  const { strength } = prefs()
  if (strength === "none" || typeof document === "undefined" || document.hidden || reducedMotion()) return
  const pixels = travel[strength], duration = pixels.length * 28
  if (content) play(scope, "content", content, pixels.map(x => ({
    easing: "steps(1, end)",
    translate: direction * x + "px",
  })), duration)
  if (selected) {
    // A solid stripe on the control itself follows scrolling and clipping.
    const height = strength === "calm" ? 2 : strength === "strong" ? 3 : 4
    const color = strength === "wild" ? "var(--gold)" : "var(--bright)"
    play(scope, "selection", selected, pixels.map((_, i) => ({
      easing: "steps(1, end)",
      backgroundImage: `linear-gradient(${color}, ${color})`,
      backgroundRepeat: "no-repeat",
      backgroundPosition: direction > 0 ? "left bottom" : "right bottom",
      backgroundSize: `${Math.min(100, Math.round(100 * (i + 1) / (pixels.length - 1)))}% ${height}px`,
    })), duration)
  }
}
