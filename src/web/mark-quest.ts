import type { Quest } from "../types.ts"
import { attachMarked } from "./composer.tsx"

export function markQuest(q: Quest) {
  const prefix = q.n !== undefined ? `About quest ${q.n}, "${q.title}": ` : `About "${q.title}": `
  return (file: File) => attachMarked(q.project, { project: q.project }, file, {
    prefix,
    open: `w/${q.project}/chat`,
  })
}
