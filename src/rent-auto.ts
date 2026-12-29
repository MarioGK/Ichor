import { hourly, type Size } from "./rent-sizes.ts"

export type Queue = { writers: number; tests: number }

export function waitForRoom(queue: Queue, own: boolean, warm: boolean, waitSeconds: number) {
  if (!own) return 0
  const singleWriter = queue.writers === 1 && !queue.tests
  return Math.min(waitSeconds * 1_000, !warm && singleWriter ? 6_000 : 2_000)
}

type Disk<T> = { machine: T; size: Size; barred: boolean; last: number; id: string }

export function bestDisk<T>(disks: Disk<T>[], queue: Queue) {
  const short = (s: Size) => Math.max(0, queue.tests * 2 + queue.writers * 0.5 / 0.8 - s.cpu)
  return disks.sort((a, b) =>
    Number(a.barred) - Number(b.barred) || short(a.size) - short(b.size) ||
    hourly(a.size) - hourly(b.size) || b.last - a.last || a.id.localeCompare(b.id))[0]
}
