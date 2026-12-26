/** Registers the service worker quietly and lets notification clicks navigate an open tab. */
import { emitJump } from "./game/search.tsx"
import { go, innerOf } from "./where.ts"

const sw = typeof navigator !== "undefined" ? navigator.serviceWorker : undefined

export const worker: Promise<ServiceWorkerRegistration | undefined> = sw
  ? sw.register("/sw.js", { updateViaCache: "none" }).catch(() => undefined)
  : Promise.resolve(undefined)

sw?.addEventListener("message", event => {
  const to = (event.data as { go?: unknown } | null)?.go
  if (typeof to !== "string" || !to) return
  try {
    const u = new URL(to, location.origin)
    if (u.origin !== location.origin) return
    go(innerOf(u.pathname + u.search + u.hash))
    emitJump()
  } catch {}
})
