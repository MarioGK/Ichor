// Match the entire request. Never search quotes, agent output, cited text or the model's summary.
export const command = /^delete (?:quest\s*#?\s*|q|#)([1-9]\d*)[.!]*$/i
export const contextual = /^delete (?:this|the) quest[.!]*$/i

export function instruction(text: string) {
  return text.trim().replace(/^(?:can|could|would) you (?:please )?(.+)\?$/i, "$1")
    .replace(/^please\s+/i, "")
    .replace(/^(?:no[, ]+)?(?:keep (?:it as is|the way it is) and )?reject and /i, "")
}

export const confirmation = /^(?:yes[, ]+)?delete it[.!]*$/i
const question = /^(?:should I |do you want (?:me )?to )?delete (?:quest\s*#?\s*|q|#)([1-9]\d*)(?:,? or keep it(?: as a cancel[l]?ed record)?)?\?$/i

export function confirmedNumber(text: string) {
  return Number(question.exec(text.trim())?.[1])
}
