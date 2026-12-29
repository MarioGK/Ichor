import { privateTable, type PrivateTable } from "./private-store.ts"

type Deleted = { project: string; n: number }
let table: PrivateTable<Deleted> | undefined
export const deletedQuests = () => table ??= privateTable<Deleted>("deleted_quests")
