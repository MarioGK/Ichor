/** Orders of the page: todo. */
import type { Orders } from "../orders.ts"
import { setOwnerTodo } from "../todos.ts"

export const orders = {
  todo(x) { setOwnerTodo(x) },
} satisfies Orders
