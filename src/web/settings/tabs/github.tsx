import { later } from "../../game/later.tsx"
import { items, type Tab } from "../tab.ts"

const S = items({
  app: { name: "The Ichor app at GitHub", what: "Lets Ichor read and write your repositories without a key of yours.", help: "You choose at GitHub which repositories it may use, and can take it off at any time.", words: "key token install repository access permission" },
})
const Page = later(async () => (await import("../../game/github.tsx")).GithubPage, "div")
export const github: Tab = { id: "github", place: "ichor", name: "GitHub", what: "How Ichor reaches your repositories, without a key of yours.", icon: "repo", who: "member", items: S, View: () => <div data-setting={S.app.id} data-wide=""><Page /></div> }
