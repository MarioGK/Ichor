/**
 * Remembers every agent of a quest and every turn of a workspace's God, keeps their redacted transcripts gzipped
 * outside of the documents, refreshes running ones, and serves them to the owner over /agents/*.
 *
 * Also holds Ichor's side of the small agent that runs on each machine: one-time join codes, per-machine keys (stored
 * only as hashes), the lasting join log, WebSocket connections, the chunked never-twice command protocol, and
 * self-updates under /agent/*.
 */
export {
  MAX_AGENTS,
  MAX_MESSAGE_CHARS,
  MAX_TRANSCRIPT_BYTES,
  MAX_TURNS,
  PAGE_BYTES,
  PAGE_MESSAGES,
  PART_CHARS,
  agentsTiming,
  type AgentQuestion,
  type StoredMessage,
  type StoredTranscript,
} from "./agents/types.ts"

export { deleteTranscriptFile, readTranscriptFile } from "./agents/storage.ts"

export { assignTurns, buildTranscript, splitParts, splitResult } from "./agents/transcript.ts"

export {
  agentsOfQuest,
  beginOwnerSayId,
  cancelOwnerSayId,
  hasOwnerSayId,
  noteAgentEnd,
  noteGodEnd,
  recordOwnerSay,
  turnsOfProject,
} from "./agents/records.ts"

export { agentsTick, flushCaptures } from "./agents/capture.ts"

export { agentsLoop, startAgents, stopAgents } from "./agents/sync.ts"

export { agentsRoute, invalidateLive } from "./agents/route.ts"

export {
  program,
  setOrigin,
  type AgentJoinEntry,
  type AgentSocketData,
  type AgentVia,
} from "./agents/machine-state.ts"

export { onClose, onMessage, onOpen } from "./agents/machine-socket.ts"

export { code, connected, drop, list, onStart, revoke, route, runOnAgent, stop } from "./agents/machine.ts"
