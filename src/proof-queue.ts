/** A long batch on a shared worker must leave turns for unrelated quests
 * waiting only for their independent compiler. Both queues keep FIFO order. */
export class ProofQueue<T> {
  private readonly ordinary: ((hold?: T) => void)[] = []
  private readonly compilers: ((hold?: T) => void)[] = []
  private compilerNext = true

  get length() { return this.ordinary.length + this.compilers.length }

  push(start: (hold?: T) => void, compiler: boolean) {
    const queue = compiler ? this.compilers : this.ordinary
    queue.push(start)
    return () => {
      const index = queue.indexOf(start)
      if (index < 0) return false
      queue.splice(index, 1)
      return true
    }
  }

  shift(compiling: boolean, reserve: () => T | undefined) {
    const turn = this.compilers.length && (!this.ordinary.length || (this.compilerNext && !compiling))
    const hold = turn ? reserve() : undefined
    const compiler = hold !== undefined
    if (!compiler && !this.ordinary.length) return
    this.compilerNext = !compiler
    return { hold, start: (compiler ? this.compilers : this.ordinary).shift()! }
  }
}
