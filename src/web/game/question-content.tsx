import { createElement, type ReactNode } from "react"
import { parseQuestionContent, type QuestionNode } from "../../question-content.ts"

function render(node: QuestionNode, key: number): ReactNode {
  if (typeof node === "string") return node
  if (node.tag === "br") return <br key={key} />
  return createElement(node.tag, { key }, node.children.map(render))
}

export function QuestionContent({ text }: { text: string }) {
  return <>{parseQuestionContent(text).map(render)}</>
}
