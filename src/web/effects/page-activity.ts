/**
 * Pauses active CSS/WAAPI animations via Web Animations API whenever the page
 * is hidden, and resumes only those animations when visible again.
 * Avoids adding any universal `:root[data-page-hidden] *` CSS selector cost
 * during visible frames while eliminating background animation/style CPU.
 */
const pausedByHidden = new Set<Animation>()

function syncPageHidden() {
  if (typeof document === "undefined" || typeof document.getAnimations !== "function") return
  if (document.hidden) {
    for (const anim of document.getAnimations()) {
      if (anim.playState === "running") {
        try {
          anim.pause()
          pausedByHidden.add(anim)
        } catch {
          // Ignore animations that cannot be paused.
        }
      }
    }
  } else if (pausedByHidden.size) {
    for (const anim of pausedByHidden) {
      try {
        if (anim.playState === "paused") anim.play()
      } catch {
        // Ignore animations whose target was disconnected.
      }
    }
    pausedByHidden.clear()
  }
}

if (typeof document !== "undefined") {
  syncPageHidden()
  document.addEventListener("visibilitychange", syncPageHidden)
}

export { syncPageHidden }
