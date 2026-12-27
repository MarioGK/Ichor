import { ulid } from "@terrascale/sdk"
import { deletedQuests } from "./deleted-quests.ts"
import { get } from "./store.ts"

/** Check all workspaces before reserving a local number. Post saves in the same turn. */
export function newQuestId() {
  for (let attempt = 0; attempt < 4; attempt++) {
    const id = ulid()
    if (!get("quest", id) && !deletedQuests().has(id)) return id
  }
  throw new Error("Could not allocate a unique quest ID.")
}
