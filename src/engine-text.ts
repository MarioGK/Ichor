/** Engine wording shared by the server and the schedules page. */


export const LEGACY_ENGINE_RE = /t3\s*code|t3\.codes|t3(?:code)?:\/\/|\bthread\b|messages are gone|did not take the message:|did not answer for three minutes|did not take the question for three minutes|did not answer\.|open the thread|permission approval|waiting on (?:\d+|a) question|server [\w.-]+ is gone/i

/** Rewrites legacy engine-written mentions or links of T3 Code and raw provider failure wording in stored documents without touching a person's words. */
export function scrubEngineText(text: string): string {
  if (!text || !LEGACY_ENGINE_RE.test(text)) return text
  return text
    .replace(/https?:\/\/[^\s)>"']*t3\.codes[^\s)>"']*/gi, "")
    .replace(/\bt3(?:code)?:\/\/[^\s)>"']*/gi, "")
    .replace(/\bT3 Code on ([\w.-]+) started nothing:/gi, "The server $1 started nothing:")
    .replace(/\bT3 Code on ([\w.-]+) did not take the message:[^\r\n]*/gi, "The server $1 did not take the message.")
    .replace(/\bThe server ([\w.-]+) did not take the message:[^\r\n]*/gi, "The server $1 did not take the message.")
    .replace(/\bT3 Code on ([\w.-]+) does not list its threads\./gi, "The server $1 does not list its agents.")
    .replace(/\bThe thread is gone from T3 Code\./gi, "The agent is gone.")
    .replace(/\bThe agent's messages are gone from its server\./gi, "The agent is gone.")
    .replace(/\bthe follow-up thread is gone\b\.?/gi, "The agent is gone.")
    .replace(/\bThread\s+[\w-]+\s+is\s+waiting\s+on\s+a\s+permission(?:\s+approval)?\.\s*(?:Answer\s+it\s+in\s+T3\s+Code\.?)?/gi, "The agent waits for a permission that Ichor cannot give. Try again in Ichor.")
    .replace(/\bThread\s+[\w-]+\s+is\s+waiting\s+on\s+(\d+)\s+questions?\.\s*(?:Answer\s+(?:them|it)\s+in\s+T3\s+Code\.?)?/gi, (_m, n: string) =>
      Number(n) > 1
        ? `The agent waits on ${n} questions that Ichor cannot read. Try again in Ichor.`
        : "The agent waits for an answer that Ichor cannot read. Try again in Ichor.")
    .replace(/\b(?:The\s+)?thread\s+(?:[\w-]+\s+)?(?:is\s+)?(?:no longer available|was not found)\b\.?/gi, "The agent is gone.")
    .replace(/\b(?:The\s+)?thread\s+(?:[\w-]+\s+)?is\s+gone\b\.?/gi, "The agent is gone.")
    .replace(/\bThe thread waits for an answer to a question\./gi, "The agent waits for an answer to a question.")
    .replace(/\bOpen the thread (?:in T3 Code )?to give it\./gi, "Try again in Ichor.")
    .replace(/\bOpen the thread in T3 Code\b/gi, "Open the agent")
    .replace(/\boutside T3 Code's worktree folder\b/gi, "outside the worktree folder")
    .replace(/\band T3 Code takes at most\b/gi, "and an agent takes at most")
    .replace(/\b(?:(The\s+)?[Ss]erver\s+)?([\w.-]+)\s+did not answer for three minutes\./g, (_m, prefix: string | undefined, name: string) =>
      prefix ? `The server ${name} did not answer for three minutes.`
        : name.toLowerCase() === "server" ? "The server did not answer for three minutes."
          : `The server ${name} did not answer for three minutes.`)
    .replace(/\b(?:(The\s+)?[Ss]erver\s+)?([\w.-]+)\s+did not take the question for three minutes\./g, (_m, prefix: string | undefined, name: string) =>
      prefix ? `The server ${name} did not take the question for three minutes.`
        : name.toLowerCase() === "server" ? "The server did not take the question for three minutes."
          : `The server ${name} did not take the question for three minutes.`)
    .replace(/\bServer ([\w.-]+) did not answer\./g, "The server $1 did not answer.")
    .replace(/\bServer ([\w.-]+) is gone\./g, "The server $1 is gone.")
    .replace(/\bT3 Code's\b/gi, "the server's")
    .replace(/\b(?:in|from|on|of)\s+T3 Code\b/gi, "on the server")
    .replace(/\bT3 Code\b/gi, "the server")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+\./g, ".")
    .trim()
}
