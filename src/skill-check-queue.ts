export type Check = { full: boolean; manual: boolean; background?: { signal?: AbortSignal } }

type Job = {
  check?: Check
  start: (removed: AbortSignal) => Promise<void>
  reject: (error: Error) => void
  done: Promise<void>
}

/** Only idle hosts enter the ready set. After one turn a host rejoins at the back. */
export class SkillCheckQueue {
  private pending = new Map<string, Job[]>()
  private active = new Map<string, AbortController>()
  private ready = new Set<string>()

  constructor(
    private runCheck: (id: string, check: Check, removed: AbortSignal) => Promise<void>,
    private limit = 4,
  ) {}

  running(id: string) {
    return this.active.has(id)
  }

  check(id: string, request: Check): Promise<void> {
    const tail = this.pending.get(id)?.at(-1)
    // Never merge across an explicit bring or take, or into an already running check.
    if (tail?.check) {
      tail.check.full ||= request.full
      tail.check.manual ||= request.manual
      if (request.background) tail.check.background = request.background
      return tail.done
    }
    return this.enqueue(id, removed => this.runCheck(id, request, removed), request)
  }

  exclusive<T>(id: string, run: (removed: AbortSignal) => Promise<T>): Promise<T> {
    let result: T
    return this.enqueue(id, async removed => { result = await run(removed) }).then(() => result)
  }

  remove(id: string) {
    this.active.get(id)?.abort()
    this.ready.delete(id)
    for (const job of this.pending.get(id) ?? []) job.reject(new Error("The server was removed."))
    this.pending.delete(id)
  }

  private enqueue(id: string, run: Job["start"], check?: Check) {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const jobs = this.pending.get(id) ?? []
    jobs.push({ check, done: promise, reject, start: removed => run(removed).then(resolve, reject) })
    this.pending.set(id, jobs)
    if (!this.active.has(id)) this.ready.add(id)
    // Let simultaneous requests for the same snapshot join before starting it.
    queueMicrotask(() => this.dispatch())
    return promise
  }

  private dispatch() {
    for (const id of this.ready) {
      if (this.active.size >= this.limit) break
      this.ready.delete(id)
      const jobs = this.pending.get(id)!
      const job = jobs.shift()!
      if (!jobs.length) this.pending.delete(id)
      const controller = new AbortController()
      this.active.set(id, controller)
      void job.start(controller.signal).finally(() => {
        this.active.delete(id)
        if (this.pending.has(id)) this.ready.add(id)
        this.dispatch()
      })
    }
  }
}
