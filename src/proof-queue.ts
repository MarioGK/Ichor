type Eligibility = { current: () => boolean; cancel: () => void }

/** A long batch on a shared worker must leave turns for unrelated quests
 * waiting only for their independent compiler. Both queues keep FIFO order. */
export class ProofQueue<T> {
  private readonly ordinary: ((hold?: T) => void)[] = []
  private readonly compilers: { start: (hold?: T) => void; reserve: () => T | undefined; guard?: Eligibility }[] = []
  private compilerNext = true

  get length() { return this.ordinary.length + this.compilers.length }

  push(start: (hold?: T) => void, reserve?: () => T | undefined, guard?: Eligibility) {
    return reserve ? enqueue(this.compilers, { start, reserve, guard }) : enqueue(this.ordinary, start)
  }

  /** A worker can stay full for minutes. Release obsolete checks without
   * reserving a slot, waiting for the head or changing the next turn. */
  dropStale() {
    for (let i = this.compilers.length - 1; i >= 0; i--) {
      const { guard } = this.compilers[i]!
      if (!guard || guard.current()) continue
      this.compilers.splice(i, 1)
      guard.cancel()
    }
  }

  shift(compiling: boolean) {
    const turn = this.compilers.length && (!this.ordinary.length || (this.compilerNext && !compiling))
    const hold = turn ? this.compilers[0]!.reserve() : undefined
    const compiler = hold !== undefined
    if (!compiler && !this.ordinary.length) return
    this.compilerNext = !compiler
    return { hold, start: compiler ? this.compilers.shift()!.start : this.ordinary.shift()! }
  }
}

function enqueue<T>(queue: T[], entry: T) {
  queue.push(entry)
  return () => {
    const index = queue.indexOf(entry)
    if (index < 0) return false
    queue.splice(index, 1)
    return true
  }
}
