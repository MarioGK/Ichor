/** Bound the caller's wait. Leave the job running on timeout and retire the timer on any earlier result. */
export async function waitUpTo<T>(job: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const limit = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms) })
  try { return await Promise.race([job, limit]) }
  finally { clearTimeout(timer) }
}
