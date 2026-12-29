function capacity(limit: number) {
  let running = 0
  const waiting: (() => void)[] = []
  return async function run<T>(job: () => Promise<T>) {
    if (running === limit) await new Promise<void>(resolve => waiting.push(resolve))
    else running++
    try { return await job() }
    finally {
      const next = waiting.shift()
      if (next) next()
      else running--
    }
  }
}

export const inspectHost = capacity(12)
export const settleMember = capacity(12)
export const sweepFolders = capacity(3)
