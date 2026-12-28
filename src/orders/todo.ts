import { no } from "../asked.ts"
import type { Orders } from "../orders.ts"

// Older pages can still send this order. Reject it before reading any item.
export const orders = {
  todo() { no("Only the God can change the to-do list. Ask in chat.") },
} satisfies Orders
