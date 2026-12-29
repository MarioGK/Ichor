import { activeAnswer } from "../../answer-session.ts"
import { revealEditor } from "../answer-visibility.ts"

export function revealChatAnswer(box: HTMLDivElement): void {
  const session = activeAnswer()
  const field = document.activeElement
  if (!session || !box.contains(session.root) || !(field instanceof HTMLElement) || !session.root.contains(field)) return

  const button = box.parentElement?.querySelector(".fresh-controls, .fresh")?.getBoundingClientRect()
  revealEditor(box, field, button)
}
