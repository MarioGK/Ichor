/** Owner-only link to the Teach page (global or for one God). */
import { useOwner } from "../live.ts"
import { injectStyleOnce } from "../style-once.ts"
import tryCss from "./try.css" with { type: "text" }

injectStyleOnce("teach-try", tryCss)

export type TeachLinkProps = {
  project?: string
  /** Optional override for SSR tests. */
  owner?: boolean
}

export function TeachLink({ project, owner }: TeachLinkProps) {
  const liveOwner = useOwner()
  const isOwner = owner ?? liveOwner
  if (!isOwner) return null

  return (
    <a className="teach-link" href={project ? `#w/${project}/setup/teach` : "#settings/teach"}>
      Teach when to use which
    </a>
  )
}
