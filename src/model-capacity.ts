/** A provider overload is short lived and must never become a saved quota limit.
 * All thinking levels use the same route. Normal priority returns after the cooldown. */
import { splitModel } from "./model-words.ts"

const unavailable = new Map<string, number>()
export const capacityUntil = (model: string) => unavailable.get(splitModel(model).key)
export function atCapacity(model: string, now = Date.now()) {
  const key = splitModel(model).key
  const until = unavailable.get(key)
  if (!until) return
  if (until > now) return until
  unavailable.delete(key)
}

export function overloaded(model: string) {
  const key = splitModel(model).key
  if (key) unavailable.set(key, Date.now() + 60_000)
}

export const clearCapacity = () => unavailable.clear()
