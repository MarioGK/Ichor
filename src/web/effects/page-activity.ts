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
        }
      }
    }
  } else if (pausedByHidden.size) {
    for (const anim of pausedByHidden) {
      try {
        if (anim.playState === "paused") anim.play()
      } catch {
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
