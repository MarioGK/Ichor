/** Pure browser projection that strips full report bodies and scout summaries from live feed documents while keeping compact deterministic refs. */
import { createHash } from "node:crypto"
import type { Docs, Kind, Quest, Report, Task } from "./types.ts"

/** Compact deterministic revision of a visible report or scout body, with no body content embedded. */
export function bodyRef(text: string): string {
  return text ? createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16) : ""
}

/** Projects a visible report for browser delivery: keeps metadata and replaces nonempty bodies with compact refs. */
export function previewReport(report: Report): Report {
  const ref = report.text ? bodyRef(report.text) : report.ref
  const parts = report.parts?.map(part => {
    const partRef = part.text ? bodyRef(part.text) : part.ref
    return {
      title: part.title,
      ...(part.model !== undefined ? { model: part.model } : {}),
      text: "",
      ...(partRef ? { ref: partRef } : {}),
    }
  })
  return {
    short: report.short,
    text: "",
    ...(ref ? { ref } : {}),
    suggests: report.suggests.map(s => ({ ...s })),
    ...(parts !== undefined ? { parts } : {}),
  }
}

/** Projects a visible quest for browser delivery without mutating stored or cached documents. */
export function previewQuest(quest: Quest): Quest {
  if (!quest.report) return quest
  return { ...quest, report: previewReport(quest.report) }
}

/** Projects a visible task for browser delivery: omits scout summaries and supplies summaryRef instead. */
export function previewTask(task: Task): Task {
  if (task.role !== "scout") return task
  if (task.summary === undefined) return task
  const { summary, summaryRef: prevRef, ...rest } = task
  const summaryRef = summary ? bodyRef(summary) : prevRef
  return summaryRef ? { ...rest, summaryRef } : rest
}

/** Projects any already-filtered document for browser delivery without mutating stored or cached inputs. */
export function previewDoc<K extends Kind>(kind: K, doc: Docs[K]): Docs[K] {
  if (kind === "quest") return previewQuest(doc as Docs["quest"]) as Docs[K]
  if (kind === "task") return previewTask(doc as Docs["task"]) as Docs[K]
  return doc
}
