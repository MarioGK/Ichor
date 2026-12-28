/** A long batch on a shared worker must leave turns for unrelated quests
 * waiting only for their independent compiler. Both queues keep FIFO order. */
export class ProofQueue {
  private readonly ordinary: (() => void)[] = []
  private readonly compilers: (() => void)[] = []
  private compilerNext = true

  get length() { return this.ordinary.length + this.compilers.length }

  push(start: () => void, compiler: boolean) {
    const queue = compiler ? this.compilers : this.ordinary
    queue.push(start)
  }

  shift(compiling: boolean) {
    const compiler = this.compilers.length > 0 && (!this.ordinary.length || (this.compilerNext && !compiling))
    this.compilerNext = !compiler
    return { compiler, start: (compiler ? this.compilers : this.ordinary).shift()! }
  }
}
