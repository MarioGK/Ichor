import type { Orders } from "../orders.ts"
import { archiveRental } from "../rental-archive.ts"

export const orders = {
  "rent.archive": async (x, me) => ({ rentalArchive: await archiveRental(x, me) }),
} satisfies Orders
