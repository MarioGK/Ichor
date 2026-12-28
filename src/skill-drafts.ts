import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { insufficientHeroEvidence } from "./hero-method.ts"
import { library, status } from "./home.ts"
import { validateMethod, type SkillDraft, type SkillSource } from "./skill-method.ts"
import { publishMethod } from "./skills.ts"
import { home } from "./store.ts"

type Method = Pick<SkillDraft, "name" | "text">
type Request = Partial<Method> & {
  source: SkillSource
  action: "open" | "save" | "cancel" | "accept"
  revision?: string
}
type RecordOnDisk = { draft: SkillDraft; publication?: { token: string; destination: string } }
const digest = (value: string) => createHash("sha256").update(value).digest("hex")
const directory = join(home, "skill-drafts")
const storageError = "Could not read or save the private draft. Reopen it before continuing."

function read(path: string): RecordOnDisk | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw new Error(storageError)
  }
}

function write(path: string, record: RecordOnDisk) {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const tmp = path + "." + randomUUID()
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: "wx", flush: true })
    renameSync(tmp, path)
    return record.draft
  } catch {
    throw new Error(storageError)
  }
}

function checked(method: Method) {
  try {
    validateMethod(method.name, method.text)
    if (Buffer.from(method.text).toString() !== method.text) throw new Error()
  } catch {
    throw new Error("Check the skill name, header and instructions. Remove private details before saving.")
  }
  return { name: method.name, text: method.text }
}

// One Ichor process. Resolve eligibility inside the queue, including after another request's Git round trip.
let tail = Promise.resolve()
export function skillDraft(input: Request, resolve: () => () => Method): Promise<SkillDraft> {
  const result = tail.then(() => operate(input, resolve()))
  tail = result.then(() => {}, () => {})
  return result
}

async function operate(input: Request, generate: () => Method): Promise<SkillDraft> {
  const { source, action, name, text, revision } = input
  const path = join(directory, digest(JSON.stringify([source.kind, source.id])) + ".json")
  const record = read(path)
  const draft = record?.draft
  if (action !== "save" && (name !== undefined || text !== undefined)) {
    throw new Error("Save changes and review the saved revision first.")
  }
  if (draft && (draft.source.kind !== source.kind || draft.source.id !== source.id)) throw new Error(storageError)
  if (action === "open" && !draft) {
    let method: Method
    try { method = checked(generate()) }
    catch {
      throw new Error(source.kind === "hero" ? insufficientHeroEvidence
        : "There is too little safe evidence. Choose a better documented delivery.")
    }
    return write(path, { draft: { source, ...method, revision: randomUUID(), status: "draft" } })
  }
  if (!draft || (action !== "open" && !(action === "cancel" && !revision) && revision !== draft.revision)) {
    throw new Error("The saved revision changed. Reopen the draft and review it again.")
  }
  if (action === "cancel" || (action === "open" && draft.status !== "accepting")) return draft
  if (action === "save") {
    if (draft.status !== "draft" || name === undefined || text === undefined) throw new Error("Reopen the draft before editing.")
    return write(path, { draft: { source, ...checked({ name, text }), revision: randomUUID(), status: "draft" } })
  }
  if (draft.status === "accepted") return draft
  checked(draft)
  const url = status().url
  if (!url) throw new Error("The shared library is turned off.")
  const destination = digest(url)
  const collision = "That skill name is taken. Choose another name and review the saved revision."
  let publication = record?.publication
  if (draft.status === "draft") {
    if (library().skills.has(draft.name)) throw new Error(collision)
    publication = { token: randomUUID(), destination }
    write(path, { draft: { ...draft, status: "accepting" }, publication })
  }
  if (!publication || publication.destination !== destination) throw new Error("Restore the original library to check acceptance.")
  // A reopen can only look up the durable Git receipt. It cannot initiate a push.
  const uncertain = "Could not verify acceptance. Reopen the draft to check the library."
  const result = await publishMethod(draft.name, draft.text, publication.token, action === "open")
    .catch(() => { throw new Error(uncertain) })
  if (result.ok) return write(path, { draft: { ...draft, status: "accepted" } })
  if (!result.unpublished) throw new Error(uncertain)
  const restored = write(path, { draft: { ...draft, status: "draft" } })
  if (action === "open") return restored
  throw new Error(result.error)
}
