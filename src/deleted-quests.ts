import { privateTable, type PrivateTable } from "./private-store.ts"

// Keep only identity, never the wish, questions or agent output. The store imports
// this module during initialization, so open the table on first use.
type Deleted = { project: string; n: number }
let table: PrivateTable<Deleted> | undefined
export const deletedQuests = () => table ??= privateTable<Deleted>("deleted_quests")
