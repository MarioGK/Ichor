/** Orders of the page: skills. */
import type { Orders } from "../orders.ts"
import * as skills from "../skills.ts"
import { no, match, one, opt, SERVER } from "../asked.ts"
import { SKILL_NAME, SKILL_ANY_NAME, SKILL_HASH, SKILL_TO, fitSkillText } from "./home.ts"

export const orders = {
  "skills.list"() {
    return { skills: skills.view() }
  },
  "skills.look": async () => {
    await skills.look()
    return { skills: skills.view() }
  },
  "skills.text"(x) {
    const name = match(x.name, SKILL_ANY_NAME, "That is no skill name.")
    const t = skills.text(name)
    return { skillText: t ? fitSkillText(t) : null, name }
  },
  "skills.accept"(x) {
    const name = match(x.name, SKILL_NAME, "That is no skill name.")
    const hash = match(x.hash, SKILL_HASH, "That is no skill hash.")
    const to = opt(x.to, v => one(v, SKILL_TO))
    const res = skills.accept(name, hash, to)
    if (!res.ok) no(res.error)
    return { skills: skills.view() }
  },
  "skills.where"(x) {
    const name = match(x.name, SKILL_NAME, "That is no skill name.")
    const to = one(x.to, SKILL_TO)
    const res = skills.where(name, to)
    if (!res.ok) no(res.error)
    return { skills: skills.view() }
  },
  "skills.take": async x => {
    const name = match(x.name, SKILL_ANY_NAME, "That is no skill name.")
    const server = match(x.server, SERVER, "That is no server.")
    const hash = match(x.hash, SKILL_HASH, "That is no skill hash.")
    const res = await skills.take(name, server, hash)
    return { skillTaken: res.ok ? { ok: true, name } : { ok: false, error: res.error, name }, skills: skills.view() }
  },
} satisfies Orders
