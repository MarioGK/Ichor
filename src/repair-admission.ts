import type { Server } from "./types.ts"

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
