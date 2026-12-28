import type { Evidence, OutcomeResult } from "./outcome-coverage.ts"

// A numbered edit isn't necessarily a ticket. Read ticket markers from the
// source (including the heading before a quote), never from model item keys.
function tickets(e: Evidence) {
  const pattern = /\b(?:ticket|issue|chamado)\s*#?\s*(\d+)\b|(?:^|\s)#(\d+)\b|\b([A-Z][A-Z0-9]*-\d+)\b/gim
  const ids = (s: string) => [...s.matchAll(pattern)]
    .filter(m => !m[3] || m[3] === m[3].toUpperCase())
    .map(m => m[1] ?? m[2] ?? m[3]!)
  const quoted = ids(e.quote)
  if (quoted.length) return quoted
  return ids(e.text.slice(0, e.start)).slice(-1)
}

// These checks can only restrict grouping. They cannot approve an action.
function boundary(e: Evidence) {
  const kinds = [
    /\b(?:spend|purchase|pay|buy|comprar|gastar|pagar)\b/i,
    /\b(?:delete|erase|destroy|wipe|apagar|excluir|destruir)\b/i,
    /\b(?:rotate|revoke|replace|trocar|revogar)\b.*\b(?:keys?|tokens?|chaves?)\b/i,
    /\b(?:grant|revoke|conceder|revogar)\b.*\b(?:access|permissions?|acesso|permissões)\b/i,
  ]
  return JSON.stringify([e.approval, ...kinds.map(rule => rule.test(e.quote))])
}

const separate = /\b(?:separate quests|quests separadas|one quest (?:per|for each) (?:item|outcome|request|edit)|uma quest (?:por|para cada) (?:item|pedido|resultado)|cada resultado tem entrega própria)\b/i

export function groupingProblem(items: Evidence[], available: Map<string, Evidence>, rows: OutcomeResult[], single: boolean) {
  const first = items[0]
  if (!first) return
  const source = first.source
  if (items.some(e => e.source.by !== source.by || !!e.source.ownerOnly !== !!source.ownerOnly))
    return "Separate authors or visibility boundaries"
  if (new Set(items.map(boundary)).size > 1) return "Separate approval boundaries"
  if (single) {
    if (items.some(e => e.source !== source) || rows.some(r => (!r.note || r.note === source.id) && !items.some(e => e.result === r)))
      return "Include every outcome in the requested single quest"
    return
  }
  if (items.some(e => separate.test(e.source.text))) {
    return items.length > 1 ? "The request specifies separate quests" : undefined
  }
  const perTicket = /\b(?:one quest (?:per|for each) ticket|uma quest (?:por|para cada) ticket)\b/i.test(source.text)
  if (items.length > 1 || perTicket) {
    const ids = new Set(items.flatMap(tickets))
    if (ids.size > 1) return "Separate distinct ticket IDs"
    if (perTicket && ids.size && [...available.values()].some(e => e.source === source && !items.includes(e)
      && tickets(e).some(id => ids.has(id)))) return "Include all outcomes of this ticket"
  }
  if (new Set(items.map(e => e.delivery)).size > 1) return "Separate unrelated deliveries"
  if (first.delivery && [...available.values()].some(e => e.source === source && e.delivery === first.delivery && !items.includes(e)))
    return "Include all outcomes sharing this delivery"
}
