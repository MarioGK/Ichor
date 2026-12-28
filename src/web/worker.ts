/** Registers the service worker quietly and lets notification clicks navigate an open tab. */
import { emitJump } from "./game/search-state.ts"
import { go, innerOf } from "./where.ts"

const sw = typeof navigator !== "undefined" ? navigator.serviceWorker : undefined

const register = () => sw
  ? sw.register("/sw.js", { updateViaCache: "none" }).catch(() => undefined)
  : Promise.resolve(undefined)

let registration = register()
export async function worker(retry = false) {
  const reg = await registration
  if (!reg && retry) registration = register()
  return registration
}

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
