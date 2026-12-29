import { no } from "../asked.ts"
import type { Orders } from "../orders.ts"

export const orders = {
  todo() { no("Only the God can change the to-do list. Ask in chat.") },
} satisfies Orders
