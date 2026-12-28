import type { Server } from "./types.ts"

// Hand the slot directly to the oldest waiter. Never start a command after
// its caller has given up waiting for admission.
const lanes = new Map<string, Set<() => void>>()
export async function checkout<T>(s: Server, project: string, work: () => Promise<T>): Promise<T | undefined> {
  const key = JSON.stringify([s.ssh ?? "@local", project])
  const queue = lanes.get(key) ?? new Set<() => void>()
  if (!lanes.has(key)) lanes.set(key, queue)
  else {
    if (queue.size >= 8) return
    const admitted = await new Promise<boolean>(resolve => {
      const enter = () => { clearTimeout(timer); resolve(true) }
      const timer = setTimeout(() => { queue.delete(enter); resolve(false) }, 30_000)
      queue.add(enter)
    })
    if (!admitted) return
  }
  try { return await work() }
  finally {
    const next = queue.values().next().value
    if (next) { queue.delete(next); next() }
    else lanes.delete(key)
  }
}

// The ordinary finish clock and the event listener can both reach the same
// document. Read it again after the previous writer commits its progress.
const writers = new Map<string, Promise<void>>()
export async function writeCleanup<T>(id: string, work: () => Promise<T>) {
  const before = writers.get(id)
  let release!: () => void
  const current = new Promise<void>(resolve => { release = resolve })
  writers.set(id, current)
  try {
    if (before) await before
    return await work()
  } finally {
    if (writers.get(id) === current) writers.delete(id)
    release()
  }
}
