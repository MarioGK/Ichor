import type { LocalRequest, LocalResult } from "../local-files.ts"
import { change, onFolder } from "./live.ts"

let sequence = 0

export async function requestLocal(project: string, request: LocalRequest): Promise<LocalResult> {
  const ask = ++sequence
  let result: LocalResult | undefined
  // The server sends the private reply on this socket before acknowledging the order.
  const off = onFolder(reply => {
    if (reply.ask === ask && reply.localFile) result = reply.localFile
  })
  try {
    const answer = await change("home.local", { ...request, project, ask }, 15_000)
    if (!answer.ok) throw new Error(answer.why)
    if (!result) throw new Error("Git did not confirm this request. Check the file before trying again.")
    return result
  } finally {
    off()
  }
}
