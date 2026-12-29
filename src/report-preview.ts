import { createHash } from "node:crypto"
import type { Docs, Kind, Quest, Report, Task } from "./types.ts"

export function bodyRef(text: string): string {
  return text ? createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16) : ""
}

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

export function previewQuest(quest: Quest): Quest {
  if (!quest.report) return quest
  return { ...quest, report: previewReport(quest.report) }
}

export function previewTask(task: Task): Task {
  if (task.role !== "scout") return task
  if (task.summary === undefined) return task
  const { summary, summaryRef: prevRef, ...rest } = task
  const summaryRef = summary ? bodyRef(summary) : prevRef
  return summaryRef ? { ...rest, summaryRef } : rest
}

export function previewDoc<K extends Kind>(kind: K, doc: Docs[K]): Docs[K] {
  if (kind === "quest") return previewQuest(doc as Docs["quest"]) as Docs[K]
  if (kind === "task") return previewTask(doc as Docs["task"]) as Docs[K]
  return doc
}
