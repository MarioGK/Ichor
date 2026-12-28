/** Part of deploy/smoke.ts: the God's own to-do list is the owner's. A member may not add to it and sees nothing of it, and no key stays in it. */
const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }

/** A page's live connection, as deploy/smoke.ts makes it. */
type Live = {
  told: any[]
  until<T>(what: string, find: (m: any, all: any[]) => T): Promise<NonNullable<T>>
  order(order: string, x: object): void
}

export async function todoStaysTheOwners({ owner, member, project, storedBytes }: { owner: Live; member: Live; project: string; storedBytes: () => string }) {
  const refused = (all: any[]) => all.filter(m => m.wrong === "Only the owner can do that.").length
  const before = refused(member.told)
  member.order("todo", { project, text: "Guest todo attempt" })
  await member.until("Guest was allowed to add a to-do.", (_, all) => refused(all) >= before + 1)

  const secret = ["sk_live", "SmokeTodoKey123456"].join("_")
  owner.order("todo", { project, text: `Owner private todo ${secret}` })
  await owner.until("Owner could still add a to-do.", m => m.wrong === "Only the God can change the to-do list. Ask in chat.")
  need(!owner.told.some(m => m.kind === "todo" && m.doc?.text?.includes("Owner private todo")), "Manual add created an item.")
  need(!member.told.some(m => m.kind === "todo" || JSON.stringify(m).includes("Owner private todo")), "Guest saw owner to-do.")
  need(!storedBytes().includes(secret) && !JSON.stringify(owner.told).includes(secret), "To-do secret leaked.")
}
