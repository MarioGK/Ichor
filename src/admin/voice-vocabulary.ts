import { sha } from "../auth.ts"
import { authorized } from "../capabilities/access.ts"
import { entries } from "../capabilities/personal.ts"
import type { Change, Context } from "../capabilities/types.ts"
import { orders } from "../orders/word.ts"
import { confirmWrite, get } from "../store.ts"
import { spelling, voiceWords } from "../voice-vocabulary.ts"
import type { Writer } from "./contracts.ts"

const entry = entries.find(e => e.id === voiceWords)!

function check(c: Context, x: Change) {
  const project = c.project && get("project", c.project.id)
  if (!project || project.archived || c.audience !== "private" || !c.me.owner || c.me.trying ||
      c.snapshot.speech !== true || x.id !== voiceWords || x.target !== undefined || !spelling(x.value) ||
      !authorized(c, entry, x.target, "change")) throw Error("Voice dictionary unavailable.")
  return x.value
}

export const vocabularyWriter: Writer = {
  ids: [voiceWords],
  async read(c, x) {
    check(c, x)
    await confirmWrite("settings", "main")
    const word = check(c, x)
    const words = get("settings", "main")?.words ?? []
    const last = words.at(-1)
    // Read back the exact append and fingerprint everything that must stay untouched.
    // Other spellings and their corrections never cross the tool boundary.
    const appended = last?.word === word && last.heard.length === 0
    const revision = sha(JSON.stringify(words)) + (appended ? ":" + sha(JSON.stringify(words.slice(0, -1))) : "")
    return { value: appended ? word : null, revision, evidence: ["Owner’s global dictation dictionary."] }
  },
  async apply(c, x, guard) {
    const live = guard.recheck()
    const word = check(live, x)
    if (live.me.id !== c.me.id || live.me.session !== c.me.session || live.project?.id !== c.project?.id ||
        !entry.adapter.validate(live, x).ok) throw Error("Review this spelling again in Voice.")
    orders["word.add"]({ word, expected: null })
    await confirmWrite("settings", "main")
  },
  verify(before, after, x) {
    return before.value === null && after.value === x.value && after.revision.endsWith(":" + before.revision)
  },
}
