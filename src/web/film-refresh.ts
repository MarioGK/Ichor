import type { Film } from "../types.ts"
import { liveSnapshot, onLive } from "./live.ts"

const GRACE_MS = 5_000

/** Aborting the response doesn't stop either server request from replacing the film. */
export function savedFilm(id: string, signal: AbortSignal): Promise<Film | undefined> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve(undefined)

    const read = () => liveSnapshot().media.find(doc => doc.id === id)?.film
    const cancel = () => finish(undefined)
    function finish(film: Film | undefined) {
      clearTimeout(timer)
      unsubscribe()
      signal.removeEventListener("abort", cancel)
      resolve(film)
    }
    function check() {
      const film = read()
      // An empty result may still be replaced by the other request.
      if (film?.stills.length || film?.words) finish(film)
    }

    const timer = setTimeout(() => finish(read()), GRACE_MS)
    signal.addEventListener("abort", cancel, { once: true })
    const unsubscribe = onLive(check)
    check()
  })
}
