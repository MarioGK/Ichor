/**
 * Safe isolated file content reader.
 * All parsing runs in a child process (this file with --worker) with a clean environment,
 * concurrency cap (max 2), wall-clock timeout (~20 s), real RSS memory cap (~500 MB via
 * /proc/<pid>/statm), and bounded IPC output. Never throws for a bad file.
 */
export type { ReadableOptions } from "./readable/common.ts"
export { isTransient, readable, workerCount } from "./readable/pool.ts"

if (import.meta.main && process.argv[2] === "--worker") {
  const { runWorker } = await import("./readable/worker.ts")
  await runWorker()
}
