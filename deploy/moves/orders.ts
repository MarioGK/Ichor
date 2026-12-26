/** What the page asks for, one file for each kind of thing: src/main.ts → src/orders/. Run: bun deploy/moves/run.ts orders */
import type { Move } from "./move.ts"

const ASKED = "src/asked.ts"
/** `home.save` is in home.ts. */
const groupOf = (order: string) => ({ words: "word", older: "say", typing: "say", search: "say" })[order] ?? order.split(".")[0]!

export const move: Move = {
  from: "src/main.ts",
  stay: ["version", "OWNER", "server"],
  to: {
    [ASKED]: { what: "Whatever the page, an agent or the CLI sends is checked here before anything is done with it.",
      names: "Retry no again text match id msgId line one list flag num opt SERVER SSH model TIERS tiers email workspace quest hero replyTarget WHAT".split(" ") },
    "src/orders/project.ts": { what: "Orders about a workspace.", names: ["setProject"] },
    "src/orders/home.ts": { what: "Orders about the God's own folder.", names: ["GIT_URL", "HOME_SHA", "setHome", "parseHomeOp"] },
  },
  alone: true,
  place: (_, name) => name.startsWith("orders_") ? { file: `src/orders/${name.slice(7)}.ts`, what: `Orders of the page: ${name.slice(7)}.` } : name === "orders" ? { file: "src/main.ts", what: "" } : undefined,
  unfold(ts, code) {
    const file = ts.createSourceFile("main.ts", code, ts.ScriptTarget.ESNext, true)
    const at = file.statements.find(s => ts.isVariableStatement(s) && s.declarationList.declarations[0]?.name.getText() === "orders")
    const all = at && ts.isVariableStatement(at) ? at.declarationList.declarations[0]!.initializer : undefined
    if (!at || !all || !ts.isObjectLiteralExpression(all)) return code
    const groups = new Map<string, string>()
    for (const p of all.properties) {
      const name = p.name && (ts.isStringLiteral(p.name) || ts.isIdentifier(p.name)) ? p.name.text : ""
      if (!name) throw new Error("An order without a name.")
      groups.set(groupOf(name), `${groups.get(groupOf(name)) ?? ""}${code.slice(p.getFullStart(), p.end)},`)
    }
    const consts = [...groups].map(([g, body]) => `\n\nconst orders_${g} = {${body}\n} satisfies Orders`).join("")
    const first = file.statements[0]!.getStart()
    return `${code.slice(0, first)}import { allOrders, type Orders } from "./orders.ts"\n${code.slice(first, at.getFullStart())}${consts}\n\n/** What the page can ask for. Each name is one message over the socket. What an order returns goes back to that socket. */\nconst orders = await allOrders()${code.slice(at.end)}`
  },
  finish: (path, text) => path.startsWith("src/orders/") ? text.replace(/^export const orders_\w+ = /m, "export const orders = ") : text,
  extra: {
    "src/orders.ts": `/** What the page can ask for. Every file in src/orders/ is found by itself and gives its part: \`export const orders = { "thing.do": (x, me) => … } satisfies Orders\`. */
import { readdirSync } from "node:fs"
import { join } from "node:path"
import type { Me } from "./auth.ts"
import { ORDERS, type OrderName } from "./rights.ts"

export type Order = (x: Record<string, unknown>, me: Me, ws?: unknown) => unknown
export type Orders = Partial<Record<OrderName, Order>>

/** All of them. Ichor does not start when one is there twice, or has its row in rights.ts and nobody does it. */
export async function allOrders(): Promise<Record<OrderName, Order>> {
  const all: Record<string, Order> = {}
  for (const f of readdirSync(join(import.meta.dir, "orders")).filter(f => f.endsWith(".ts")).sort())
    for (const [name, order] of Object.entries((await import(\`./orders/\${f}\`) as { orders: Orders }).orders)) {
      if (name in all) throw new Error(\`The order "\${name}" is there twice, the second time in src/orders/\${f}.\`)
      all[name] = order
    }
  const without = Object.keys(ORDERS).filter(name => !(name in all))
  if (without.length) throw new Error(\`Nobody does these orders: \${without.join(", ")}\`)
  return all as Record<OrderName, Order>
}
`,
  },
}
