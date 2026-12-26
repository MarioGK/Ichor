# Agent Questions

## How a question goes from an agent to the owner and back

1. **Agent asks (`src/prompts.ts`, `src/ask-run.ts`).** Every Leader, builder, helper check, and Angel prompt carries `ASK_RULE`: make safe assumptions and write them down, and ask only when a wrong guess would be costly or irreversible by ending the turn with a JSON `{"ask":[...],"about":"delete|money|keys|live|other"}` block instead of calling a question tool.
2. **Tool-question redirect (`src/t3.ts`, `src/ask-run.ts`).** If an agent calls its interactive question tool anyway, `t3.look()` sees `pendingRequestCount > 0` and reports `state: "asks"`. In `attend()`, `handleToolAsk()` saves the request IDs (`toolAsked`) and sends `prompts.ASK_TOOL` once with `{ answers: true }` so the agent repeats the question in the readable JSON form inside the same turn (`runCount` stays unchanged). Permission approvals (`pendingRequestCount > pendingQuestionRequestIds.length`), a second tool call with new request IDs, or a refusal by `t3 thread send` become `kind: "approval"` or `kind: "unread"` with a single `Try again` choice and no external links.
3. **Recording and reaching the owner (`src/ask.ts`, `src/status.ts`).** `parseAsk()` extracts up to 20 question parts (up to 20 deduplicated choices each, optional `multi: true`), scrubs secrets, and flags `secret: true` or risky categories (`delete`, `money`, `keys`, `live`, `unknown`; a question labeled `other` whose words speak of deleting, paying or going live is risky too). `recordQuestion()` appends an open `Question` on the quest without counting a try and lets the task's timer and server slot stand still while other tasks and quests continue. Non-risky questions may be held briefly (`hold`) so the God can answer if the owner's words, folder instructions, or memory already settle it; otherwise `ensureQuestionMessage()` posts one idempotent `ask-<question.id>` message in the God's conversation (or the quest's room), and `openQuestions()` / `waitsForOwner()` surface the same open question on the quest card, quest page, notifications, and future Inbox.
4. **Answering and resuming (`src/ask.ts`, `src/ask-run.ts`).** The owner answers by button or by writing in the conversation in any language. `answerQuestion()` rejects empty, late, double, or secret-looking replies (`looksSecret`), takes only the fixed choices for secret and `Try again` questions, marks the question `answered`, and wakes the owning agent step. On its next turn, `deliverAnswer()` checks `runCount` so crashes never double-send, formats the exact answer (`formatAnswerForAgent()`), appends any unheard quest words (`unheard()`), and delivers them via `t3.send(..., { answers: true })` to the same agent thread. Answering `Try again` on an `unread` or `approval` question starts a fresh agent without counting a try. Open questions close automatically when the quest stops, archives, the agent goes on by itself, or its thread disappears.

## What T3 Code does not give

Observed against real `t3 v0.1.18-nightly` (`t3 thread` has only `list`, `start`, `send`, `show`, `configure`, `settle`, `unsettle`):

- **No question text or choices in `t3 thread show --json`.** While an agent waits on its question tool, `thread` reports only `status: "running"`, `pendingRequestCount`, and `pendingQuestionRequestIds`. Neither the question text, the choices, the multi-select flag, nor the number of sub-questions appears in `thread` or in `messages`.
- **No CLI answer for 2+ questions in one tool request.** Even when a single tool call contains two questions, `t3 thread show --json` reports `pendingRequestCount: 1` and a 1-element `pendingQuestionRequestIds` array. Calling `t3 thread send` rejects any text with `Thread <thread-id> is waiting on 2 questions. Answer them in T3 Code.`, so neither `ASK_TOOL` nor a combined text answer can be delivered through the CLI. `src/ask-run.ts` catches that refusal and records `kind: "unread"` (`Try again`).
- **No CLI permission approval.** Permission requests cannot be answered with `t3 thread send`; `handleToolAsk()` records `kind: "approval"` (`Try again`) without calling `t3.send`.
- **No CLI settle/cancel on a waiting thread.** `t3 thread settle` rejects a waiting thread with `Thread <thread-id> is waiting on an approval or question. Answer it before settling.`

Real `t3` behavior matched what `src/ask-run.ts` expects across all four cases, so no change to `src/ask-run.ts` was required.

## Real probe output (`deploy/ask-real.ts`)

Run manually in an isolated `/tmp` `ICHOR_HOME`, `HOME`, and throwaway Git repository (`bun deploy/ask-real.ts` with `claudeAgent/claude-haiku-5-5:low`). Thread IDs and provider request IDs are shortened to `<thread-id>` / `<request-id>`.

### Case 1: Question tool with two choices, `t3 thread show --json`, and `ASK_TOOL` redirect

```text
Model: claudeAgent/claude-haiku-5-5:low

t3.look() while waiting: {
  "state": "asks",
  "runCount": 1,
  "pendingRequestCount": 1,
  "pendingQuestionRequestIds": ["<request-id>"],
  "why": "The agent waits for an answer that Ichor cannot read.",
  "text": ""
}
t3 thread show --json summary: {
  "topLevelKeys": ["thread", "messages", "error"],
  "status": "running",
  "runCount": 1,
  "pendingRequestCount": 1,
  "pendingQuestionRequestIds": ["<request-id>"],
  "messageCount": 1,
  "messages": [{ "role": "user", "text": "<initial prompt>" }]
}
Question text in thread/assistant JSON (excluding user prompt)? false
Choices ('Aloha'/'Howdy') in thread/assistant JSON (excluding user prompt)? false

Sending prompts.ASK_TOOL with { answers: true }...
t3.look() after ASK_TOOL: {
  "state": "done",
  "runCount": 1,
  "text": "```json\n{\"ask\":[{\"question\":\"Which greeting word should be used?\",\"choices\":[\"Aloha\",\"Howdy\"],\"multi\":false}],\"about\":\"other\"}\n```"
}
parseAsk() result: {
  "parts": [
    {
      "text": "Which greeting word should be used?",
      "choices": ["Aloha", "Howdy"]
    }
  ],
  "about": "other"
}
Case 1: PROVEN.
```

### Case 2: Parsed JSON question answered in the same agent thread

```text
Sending parsed answer to the same agent: "Aloha. Now reply with a short sentence containing the exact chosen greeting word and nothing else."
t3.look() after sending answer: {
  "state": "done",
  "runCount": 2,
  "text": "Aloha, and welcome to the check."
}
Case 2: PROVEN.
```

### Case 3: One tool request with two questions when one text is sent

```text
t3.look() while waiting: {
  "state": "asks",
  "runCount": 1,
  "pendingRequestCount": 1,
  "pendingQuestionRequestIds": ["<request-id>"],
  "why": "The agent waits for an answer that Ichor cannot read."
}
Sending ONE text via t3.send(..., "1. Cobalt\n2. Falcon", { answers: true })...
t3.send threw an error: T3 Code on local did not take the message: Thread <thread-id> is waiting on 2 questions. Answer them in T3 Code.
t3 thread show --json after error: {
  "status": "running",
  "runCount": 1,
  "pendingRequestCount": 1,
  "pendingQuestionRequestIds": ["<request-id>"],
  "messageCount": 1
}
```

Nothing arrives in the agent; the thread stays waiting with the same `pendingRequestCount: 1` and `pendingQuestionRequestIds`.

### Case 4: `t3.send` without `answers: true` to a waiting agent

```text
Before t3.send (without answers:true): {
  "status": "running",
  "runCount": 1,
  "pendingRequestCount": 1,
  "pendingQuestionRequestIds": ["<request-id>"]
}
Caught error: {
  "name": "Asking",
  "message": "The thread waits for an answer to a question.",
  "pendingRequestCount": 1,
  "pendingQuestionRequestIds": ["<request-id>"]
}
After t3.send (without answers:true): {
  "status": "running",
  "runCount": 1,
  "pendingRequestCount": 1,
  "pendingQuestionRequestIds": ["<request-id>"]
}
Case 4: PROVEN.
```

### Multi-provider question-tool check (`bun deploy/ask-real.ts --cases 4 --providers`)

| Provider / model | Question tool detected (`state: "asks"`) | `ASK_TOOL` -> JSON `parseAsk()` | Same-thread answer used (`runCount: 2`) | Result |
| --- | --- | --- | --- | --- |
| `claudeAgent/claude-haiku-5-5:low` | Yes (`pendingRequestCount: 1`) | Yes | Yes (`Aloha, and welcome to the check.`) | Proven |
| `antigravity/gemini-helium` | Yes (`pendingRequestCount: 1`) | Yes | Yes (`Aloha, welcome!`) | Proven |
| `opencode/opencode-go/glm-5.3-fast` | Yes (`pendingRequestCount: 1`) | Yes | Yes (`Aloha to you, my friend!`) | Proven |
| `codex/gpt-6.2-sol` | Not started | — | — | Not proven (`t3 thread start` failed on this host) |
