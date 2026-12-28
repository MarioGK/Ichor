import type { Orders } from "../orders.ts"
import { checkGateway } from "../skill-gateway.ts"

export const orders = {
  "skills.gateway": async () => ({ skillGateway: await checkGateway() }),
} satisfies Orders
