/** Orders of the page: logo. */
import type { Orders } from "../orders.ts"
import { chooseLogo } from "../logo.ts"
import { save } from "../store.ts"
import { match, one, opt, workspace } from "../asked.ts"

export const orders = {
  logo(x) {
    const p = workspace(x.project)
    const pick = one(x.pick, ["auto", "file", "own", "none"])
    const file = opt(x.file, v => match(v, /^[0-9a-f]{64}$/, "That is no logo file."))
    save("project", { ...p, logo: chooseLogo(p.logo, pick, file) })
  },
} satisfies Orders
