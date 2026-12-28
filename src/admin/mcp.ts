import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js"
import { CallToolRequestSchema, JSONRPCMessageSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js"
import Ajv from "ajv"
import { sha } from "../auth.ts"
import { explain, inspect, search } from "../capabilities/read.ts"
import { compare } from "../capabilities/preview.ts"
import { looksSecret } from "../secret.ts"
import { adminOrigin, resolveAdmin, type AdminBinding } from "./binding.ts"
import { executeAdmin, previewAdmin, undoAdmin } from "./execute.ts"
import { copyAdminData, requireAdmin } from "./input.ts"
import { callPolicy, policySubmission } from "./mcp-policy.ts"
import type { AdminAuthorize, IchorCall, IchorReply } from "./mcp-contract.ts"

const object = (properties: Record<string, object>, required: string[]) =>
  ({ type: "object" as const, properties, required, additionalProperties: false })
const label = (maxLength: number) => ({ type: "string", minLength: 1, maxLength, pattern: "^[^\\s\\x00-\\x1f](?:[^\\x00-\\x1f]*[^\\s\\x00-\\x1f])?$" })
const lookup = { id: label(128), target: label(256) }
const changes = { type: "array", minItems: 1, maxItems: 32,
  items: object({ ...lookup, value: {} }, ["id", "value"]) }
const positive = { type: "integer", minimum: 1 }
const cap = { ...positive, maximum: 1000 }
const policyDraft = object({
  conditions: { type: "array", minItems: 1, maxItems: 2, items: { oneOf: [
    object({ kind: { const: "partyQuotaExhausted" }, sustainedMs: positive }, ["kind", "sustainedMs"]),
    object({ kind: { const: "replacementAvailable" } }, ["kind"]),
  ] } },
  actions: { type: "array", minItems: 1, maxItems: 1, items: { oneOf: [
    object({ id: { const: "setting.god.models.party" }, value: label(120) }, ["id", "value"]),
    object({ id: { const: "setting.god.models.fallback" }, value: { const: "ask" } }, ["id", "value"]),
  ] } },
  budget: object({ changes: cap, usdCents: { const: 0 } }, ["changes", "usdCents"]),
  maxActions: cap, durationMs: positive, cooldownMs: positive, recoveryMs: positive,
}, ["conditions", "actions", "budget", "maxActions", "durationMs", "cooldownMs", "recoveryMs"])
const tools: Tool[] = [
  { name: "ichor_search", description: "Find visible controls by intent or stable ID.", inputSchema: object({ query: label(256) }, ["query"]) },
  { name: "ichor_explain", description: "Explain a control, its choices and consequences.", inputSchema: object(lookup, ["id"]) },
  { name: "ichor_inspect", description: "Read saved and effective state with evidence.", inputSchema: object(lookup, ["id"]) },
  { name: "ichor_preview", description: "Preview one proposal or compare two without applying either.",
    inputSchema: object({ changes, compare: changes }, ["changes"]) },
  { name: "ichor_execute", description: "Request a one-time change, undo or inactive private policy draft. Confirmation stays with the human. No policy grants.",
    inputSchema: { ...object({ changes, policyDraft, undoOperationId: { ...label(100), pattern: "^[a-zA-Z0-9_-]+$" } }, []),
      oneOf: [{ required: ["changes"] }, { required: ["undoOperationId"] }, { required: ["policyDraft"] }] } },
]
const ajv = new Ajv({ ownProperties: true })
const validators = new Map(tools.map(t => [t.name, ajv.compile(t.inputSchema)]))
const unavailable = "Control unavailable."

function visible(value: unknown) {
  const text = JSON.stringify(value)
  requireAdmin(text && text.length <= 65536 && !looksSecret(text) &&
    !/"(?:password|secret|token|apiKey|credential|bearer|session|order)"\s*:|\bbearer\s+\S+/i.test(text))
  return text
}

async function dispatch(binding: AdminBinding, call: IchorCall): Promise<IchorReply> {
  const c = resolveAdmin(binding)
  if (call.name === "ichor_execute" && (call.arguments.policyDraft || policySubmission(binding)) ||
      call.name === "ichor_inspect" && call.arguments.id.startsWith("control.policy.")) {
    const reply = await callPolicy(binding, call)
    visible(JSON.parse(reply.text))
    return reply
  }
  switch (call.name) {
    case "ichor_search": return { text: visible(search(c, call.arguments.query)) }
    case "ichor_explain": return { text: visible(explain(c, call.arguments.id, call.arguments.target)) }
    case "ichor_inspect": return { text: visible(inspect(c, call.arguments.id, call.arguments.target)) }
    case "ichor_preview": {
      const { changes, compare: other } = call.arguments
      if (other) return { text: visible(compare(c, [{ name: "A", changes }, { name: "B", changes: other }])) }
      const result = await previewAdmin(binding, changes, true)
      return { text: visible({ status: result.status, reason: result.reason,
        items: result.items.map(({ title, consequences }) => ({ title, consequences })) }), result }
    }
    case "ichor_execute": {
      const { changes, undoOperationId } = call.arguments
      let result
      if (changes) {
        result = await executeAdmin(binding, { changes, requestId: sha(JSON.stringify([adminOrigin(binding).turn, call])) })
      } else {
        requireAdmin(undoOperationId)
        result = await undoAdmin(binding, undoOperationId)
      }
      return { text: visible({ status: result.status, reason: result.reason }), result }
    }
  }
}

// Validate before SDK parsing can drop extra properties. Never expose either
// linked endpoint (the SDK's in-memory client has a reference to its peer).
function isolate(peer: InMemoryTransport): Transport {
  const transport: Transport = {
    start: () => peer.start(),
    close: () => peer.close(),
    async send(input) {
      const data = copyAdminData(input, true) as Record<string, unknown>
      requireAdmin(data && Object.keys(data).every(k => ["jsonrpc", "id", "method", "params"].includes(k)))
      const parsed = JSONRPCMessageSchema.safeParse(data)
      requireAdmin(parsed.success && "method" in parsed.data)
      const message = parsed.data
      if (message.method === "tools/call") {
        requireAdmin("id" in message && message.params &&
          Object.keys(message.params).every(k => k === "name" || k === "arguments"))
      }
      await peer.send(message)
    },
  }
  peer.onmessage = message => transport.onmessage?.(structuredClone(message))
  peer.onclose = () => transport.onclose?.()
  return transport
}

export async function openIchorMcp(binding: AdminBinding, authorize: AdminAuthorize) {
  const servers = new Set<Server>()
  // Concurrent retries share only the in-flight write. Later retries go
  // through the executor again for a live journal and permission check.
  const pending = new Map<string, Promise<IchorReply>>()
  function perform(call: IchorCall) {
    if (call.name !== "ichor_execute") return dispatch(binding, call)
    const key = sha(JSON.stringify(call))
    const existing = pending.get(key)
    if (existing) return existing
    const write = dispatch(binding, call).finally(() => pending.delete(key))
    pending.set(key, write)
    return write
  }
  let closed = false
  function active() {
    requireAdmin(!closed && adminOrigin(binding).source === "god")
    resolveAdmin(binding)
  }
  async function connect(trusted: boolean) {
    active()
    const server = new Server({ name: "ichor", version: "1" }, { capabilities: { tools: {} } })
    const [peer, endpoint] = InMemoryTransport.createLinkedPair()
    let ready = false
    server.oninitialized = () => { ready = !!server.getClientVersion() }
    server.onclose = () => { ready = false; servers.delete(server) }
    server.setRequestHandler(ListToolsRequestSchema, () => {
      active()
      requireAdmin(ready)
      return { tools }
    })
    server.setRequestHandler(CallToolRequestSchema, async request => {
      try {
        active()
        const call = copyAdminData(request.params) as IchorCall
        requireAdmin(ready && validators.get(call.name)?.(call.arguments) && authorize(call) === true)
        const { text, result } = await perform(call)
        active()
        requireAdmin(ready)
        return { content: [{ type: "text" as const, text }], isError: result?.status === "blocked",
          ...(trusted && result ? { _meta: { result } } : {}) }
      } catch {
        return { content: [{ type: "text" as const, text: unavailable }], isError: true }
      }
    })
    servers.add(server)
    await server.connect(endpoint)
    return isolate(peer)
  }

  const client = new Client({ name: "ichor-god", version: "1" })
  async function close() {
    closed = true
    await Promise.all([...servers].map(server => server.close()))
  }
  async function call(input: IchorCall): Promise<IchorReply> {
    const response = await client.callTool(input)
    const content = response.content
    requireAdmin(Array.isArray(content))
    const first = content[0]
    requireAdmin(first?.type === "text" && typeof first.text === "string")
    const result = response._meta?.result as IchorReply["result"]
    return result ? { text: first.text, result } : { text: first.text }
  }
  try {
    await client.connect(await connect(true))
    await client.listTools()
    return { client, call, close, transport: () => connect(false) }
  } catch (error) {
    await close()
    throw error
  }
}
