/** Decide how long to give an owned worker and which compatible sleeping disk best fits a real queue. */
import { hourly, type Size } from "./rent-sizes.ts"

export type Queue = { writers: number; tests: number }

/** A workshop miss lasts five seconds, a worker miss fifteen. One 2s poll gives an owned worker
 * a chance to return. Give a cold order for a single writer two extra polls to avoid short spikes. */
export function waitForRoom(queue: Queue, own: boolean, warm: boolean, waitSeconds: number) {
  if (!own) return 0
  const singleWriter = queue.writers === 1 && !queue.tests
  return Math.min(waitSeconds * 1_000, !warm && singleWriter ? 6_000 : 2_000)
}

type Disk<T> = { machine: T; size: Size; barred: boolean; last: number; id: string }

/** Estimate throughput only for ordering disks. Agent and workshop dispatch still require a live measurement.
 * New workshops reserve two cores. Each writer uses half a core with a 20% margin on paid workers. */
export function bestDisk<T>(disks: Disk<T>[], queue: Queue) {
  const short = (s: Size) => Math.max(0, queue.tests * 2 + queue.writers * 0.5 / 0.8 - s.cpu)
  return disks.sort((a, b) =>
    Number(a.barred) - Number(b.barred) || short(a.size) - short(b.size) ||
    hourly(a.size) - hourly(b.size) || b.last - a.last || a.id.localeCompare(b.id))[0]
}
