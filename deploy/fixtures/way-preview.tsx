// bun deploy/fixtures/way-preview.html — tap 1, Show all, scroll to END-1, Show less.
// Expand 1 again and tap 2, then 3 (short) and 4 (Markdown summary).
import { createRoot } from "react-dom/client"
import type { Task } from "../../src/types.ts"
import { Way } from "../../src/web/way.tsx"

function task(n: number, title: string, done_means: string, summary?: string): Task {
  return {
    id: `preview-${n}`, quest: "preview", n, title, brief: title, done_means, summary,
    after: n > 1 ? [n - 1] : [], state: "waiting", tries: 0,
  }
}

const tasks = [
  task(1, "Long checklist", "Read every item. ".repeat(3000).slice(0, 49994) + " END-1"),
  task(2, "Unbroken text", "Reference: " + "X".repeat(350) + " END-2"),
  task(3, "Short checklist", "All checks pass."),
  task(4, "With summary", "Hidden instructions", "**Ready** for review."),
]

createRoot(document.getElementById("app")!).render(<Way tasks={tasks} state="working" />)
