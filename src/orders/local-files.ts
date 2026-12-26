import { match, no, one, parse, text, vInt, workspace } from "../asked.ts"
import { localFiles } from "../home/local.ts"
import type { LocalRequest } from "../local-files.ts"
import type { Orders } from "../orders.ts"

const revision = (value: unknown) => match(value, /^[a-f0-9]{40}$/, "That is no file version.")

function request(x: Record<string, unknown>): LocalRequest {
  const op = one(x.op, ["list", "history", "read", "save"])
  if (op === "list") return { op }
  const path = text(x.path, 240)
  if (op === "history") return { op, path }
  if (op === "read") return { op, path, commit: x.commit === undefined ? undefined : revision(x.commit) }
  return { op, path, base: x.base === "" ? "" : revision(x.base), text: text(x.text, path === "INSTRUCTIONS.md" ? 1500 : 102400) }
}

export const orders = {
  "home.local": async x => {
    const p = workspace(x.project)
    const ask = parse(vInt(1, Number.MAX_SAFE_INTEGER), x.ask)
    if (p.archived) return no("This workspace is archived.")
    return { ask, localFile: await localFiles(p, request(x)) }
  },
} satisfies Orders
