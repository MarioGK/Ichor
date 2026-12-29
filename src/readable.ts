export type { ReadableOptions } from "./readable/common.ts"
export { isTransient, readable, workerCount } from "./readable/pool.ts"

if (import.meta.main && process.argv[2] === "--worker") {
  const { runWorker } = await import("./readable/worker.ts")
  await runWorker()
}
