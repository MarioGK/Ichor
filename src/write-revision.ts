import { AsyncLocalStorage } from "node:async_hooks"

/** Associate a write with the async call that made it. No marker travels in a document. */
type Capture = { store: "public" | "private"; collection: string; id: string; revision?: number }
const capture = new AsyncLocalStorage<Capture>()

export function noteRevision(store: Capture["store"], collection: string, id: string, revision: number) {
  const current = capture.getStore()
  if (current && current.store === store && current.collection === collection && current.id === id)
    current.revision = revision
}

export async function writtenRevision(target: Capture, write: () => void | Promise<void>) {
  await capture.run(target, write)
  return target.revision
}
