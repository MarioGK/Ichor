# Agent Questions

## How a question goes from an agent to the owner and back

1. **Agent asks (`src/prompts.ts`, `src/ask-run.ts`).** Every Leader, builder, helper check, and Angel prompt carries `ASK_RULE`: check prior owner decisions, record safe assumptions and ask for missing approvals required by the repository or for costly or irreversible decisions by ending the turn with a JSON `{"ask":[...],"about":"delete|money|keys|live|other"}` block instead of calling a question tool.
2. **Tool-question redirect and recovery (`src/t3.ts`, `src/ask.ts`, `src/ask-run.ts`).** If an agent calls its interactive question tool anyway, `t3.look()` sees `pendingRequestCount > 0` and reports `state: "asks"`, forwarding `pendingRequests` whenever the provider exposes them. In `attend()`, `handleToolAsk()` first checks for permission approvals (`pendingRequestCount > pendingQuestionRequestIds.length` -> `kind: "approval"`). Next, if `pendingRequests` exposes the complete question set and choices (`parsePendingRequests()`), Ichor records the full `kind: "asked"` question directly (all parts and choices preserved). Otherwise, for opaque tool calls, `handleToolAsk()` saves the request IDs (`toolAsked`) and sends `prompts.ASK_TOOL` once with `{ answers: true }` so the agent repeats every question and choice as JSON inside the same turn (`runCount` stays unchanged). When complete recovery is impossible (e.g., `t3 thread send` rejects a 2+ question request, `pendingRequests` is absent or incomplete, or the agent calls the tool again with new IDs), Ichor explicitly surfaces `kind: "unread"` (stating how many questions could not be read when known) with a single `Try again` choice and no external links.
3. **Reaching the owner, system repairs and exact repeats.** Most questions go directly to the owner: `recordQuestion()` saves all parts without counting a try and immediately posts one `ask-<question.id>` message in the God's conversation. The waiting agent's timer pauses and other work continues. On restart the engine discards old holds and stops obsolete automatic runs without applying their output. The same message ID prevents duplicate publication. Earlier answers remain visible. `openQuestions()` lists open questions across workspaces and `waitsForOwner()` drives owner attention. Two narrow exceptions never impersonate an owner answer: a corroborated routine repair is handled as a **system repair** below, and only the exact closed `report-layout-v1` repeat described below may reuse an authenticated rule. Every other question, including ambiguous ones and protected approvals, still reaches the owner immediately.
   **Credentials.** The card and server share `secretQuestion()`. A credential request in any part or choice, an explicit secret flag, or a keys label restricts the entire request to the two Settings choices. Direct conversation replies are shielded before saving. Ordinary answer fields carry a visible warning.
4. **Answering and resuming (`src/ask.ts`, `src/ask-run.ts`).** The owner answers by button or in their own words in the Inbox (`#inbox`), the conversation or the quest page. A notification opens `#inbox/ENTRY`, where ENTRY is the question ID or the God’s message ID. All three views share the answer. `answerQuestion()` accepts only owner attribution and rejects empty, late, double, or secret-looking replies (`looksSecret`), takes only the fixed choices for secret and `Try again` questions, marks the question `answered`, and wakes the owning agent step. On its next turn, `deliverAnswer()` checks `runCount` so crashes never double-send, formats the exact answer (`formatAnswerForAgent()`), appends any unheard quest words (`unheard()`), and delivers them via `t3.send(..., { answers: true })` to the same agent thread. If `t3 thread send` permanently rejects delivery to a waiting multi-question tool request whose questions were recovered from `pendingRequests`, `deliverAnswer()` restarts only that agent immediately without counting a try so the fresh run receives `Questions already answered:` with every question and the owner's answer. Answering `Try again` on an `unread` or `approval` question starts a fresh agent without counting a try. Open questions close automatically when the quest stops, archives, the agent goes on by itself, or its thread disappears.

## Delegated routine repair questions (`src/repair-policy.ts`, `src/repair-ledger.ts`, `src/engine/repair-questions.ts`, `src/engine/repair-delivery.ts`, `src/stuck/repair.ts`)

The owner explicitly delegates only routine, clear technical recovery decisions to Ichor. A **system repair** is a continuation of the asking thread, not an owner answer. Ichor never fabricates an owner answer, marks a question answered by the owner, or creates an owner receipt.

- **Delegated scope.** Ichor reviews existing outstanding technical questions and stalled quests as well as new incidents. A missed or closed God investigation rechecks automatic recovery before falling back to an owner prompt. Available context and prior scoped answers can constrain this step but never authorize a new action or approval. `diagnoseRepair()` recognizes a corroborated, current transport failure (ECONNRESET, ETIMEDOUT, EAI_AGAIN, ENETUNREACH, ECONNREFUSED, an unavailable server or a lost agent) when the exact question asks to retry, continue or fix that same step, with only safe confirm or negative choices and no secret, multi-select, approval, unread tool request, unknown clause or contradiction. Anything else, including ambiguous questions, stays with the owner.
- **Investigation and preserved work.** The repair instructs the same thread to investigate the root cause and verify the evidence before retrying once, preserving saved work, branch, dependencies, held locks and existing model rules (including Flash mandatory for Angel reviews). The repair stays on the diagnosed step; anything beyond its scope returns to the owner. It never bypasses dependencies, mandatory approvals or independent proof: failed assertions and stale baselines are not retryable transport evidence, and the existing proof checks still decide whether the work passes. [Stuck repair](../src/stuck/repair.ts) records the investigation with its evidence before retrying.
- **System repair, not an owner answer.** [Repair questions](../src/engine/repair-questions.ts) keeps an eligible question as a pending system repair instead of posting an owner card. [Repair delivery](../src/engine/repair-delivery.ts) rechecks the live question, run, model, server, project and active replies immediately before sending a labelled "System repair instruction from Ichor. No owner answer or approval was given." to the same thread, without treating it as a tool answer. If delivery is uncertain it counts the attempt and returns the question to the owner rather than silently trying again. `diagnoseRepair()` and the labels live in [repair policy](../src/repair-policy.ts).
- **Active replies and concurrency.** Active replies, saved answer drafts, queued unsent answers and owner corrections take priority. An authenticated owner answer, a changed question revision or request, a tool call, a new run, a missing dependency or an archived project cancels the pending repair; the first valid owner answer always wins. The [active answer guard](../src/web/answer-session.ts) still protects the editor.
- **One shared budget across restarts.** Ichor allows one shared budget of at most three automatic attempts per incident, persisted across restarts in server-only private storage by [the repair ledger](../src/repair-ledger.ts). Every automatic recovery attempt, including the 15-second dropped-connection retry and system repair continuations, shares that budget; a repeated tick, duplicate wake or uncertain crash recovery cannot create a second attempt or duplicate send. The ledger introduces no public schema entry and stays out of member views.
- **One evidence-backed escalation and manual recovery.** When the three automatic attempts are exhausted, Ichor stops and asks the owner once, with the stored cause, evidence and attempt history, using one stable message ID that survives restarts. The owner keeps manual recovery: **Try again**, another answer, pausing, or manual-only mode. Paused and manual-only workspaces never schedule automatic recovery.
- **Mandatory human decisions.** Automatic repair never handles spending, deletion, credentials, access, releases or material scope changes, and never answers approvals, secret requests, unread or unclear questions, saved waits, unmet dependencies, pushes, broken or cancelled work or instructions not to retry. These remain owner decisions; credentials stay in Settings.

Focused fixtures: [repair policy](../deploy/tests/repair-policy.ts), [repair delivery](../deploy/tests/repair-delivery.ts), [stuck repair](../deploy/tests/repair-stuck.ts), [existing question checks](../deploy/tests/questions.ts), [answer delivery races](../deploy/tests/answer-delivery-races.ts) and the [guide regression](../deploy/tests/repair-guide.ts).

## Bounded automatic repeat answers (`src/answer-evidence.ts`, `src/owner-action.ts`, `src/answer-repeat.ts`, `src/answer-delivery.ts`)

Ichor allows an automatic answer repeat **only** for one closed, versioned, bounded, non-destructive decision:

- **Decision ID:** `report-layout-v1` (evidence version `1`)
- **Exact question:** `How should the progress report be laid out?` (single part, `kind: "asked"`, `about: "other"`, not secret, single-select `multi: false`)
- **Exact choices (in order):** `["List", "Table"]`
- **Allowed answers:** literal `"List"` or `"Table"` only
- **Bounded effect:** delivery uses a server-owned formatter limited to laying out an in-memory progress report. Deletion, spending, credentials, going live, extra parts, changed choice order, multi-select, free-form text, near matches, unknown effects, and unsupported questions always go straight to the owner.

### Verifiable authority and structured formats

Authority is issued **only** at the authenticated owner WebSocket dispatch and bearer API boundaries in `src/main.ts` and persisted in the server-only `private-store` receipt tables (`owner_receipts` and `owner_source_bindings` inside `private_kv`, excluded from `src/schema.ts`, WebSockets, `/api/state`, and member views). A bare `"owner"` string, supplied `Me`-like object, `message.from`, missing `by`, copied receipt, Git author, `memory.from`, quest prose, quote, or model output never creates authority.

Three applicable source kinds are checked on every evaluation:

1. **Same-quest authenticated owner answer:** an earlier non-automatic answer to the exact same `report-layout-v1` question backed by a valid owner receipt. Automatic repeats are never chained.
2. **Workspace memory rule:** exact single-line instruction added through the authenticated `memory.add` order:
   `ichor:answer-rule v1 decision=report-layout-v1 scope=project:<projectId>|quest:<questId> answer=List|Table`
3. **Folder instruction rule:** exact single-line instruction pushed through the authenticated `home.save` order and confirmed at the current synced commit (`god/INSTRUCTIONS.md` may also use `scope=global`; `god/<workspace>/INSTRUCTIONS.md` allows only `project:<projectId>` or `quest:<questId>`). Stale, pending, offline, or unloaded folder state fails closed.

Revocation uses `answer=ask` in the same exact format (or `memory.forget` / `home.takeBack` / removing or changing the file). Any conflict, malformed rule line, unverified source, revocation, or ambiguity immediately fails closed and falls back to the owner with no hold and no model turn.

### Storage, recovery, privacy, and owner correction

- **Atomic recording and no-hold fallback:** `recordQuestion()` evaluates `repeatEligible` (set by `src/ask-run.ts` only for lossless, exact inputs with stable `atRunCount`) and live evidence *before* committing. Accepted repeats are saved immediately as `state: "answered"` with `by: "god"`, `repeat`, `why`, `ended`, and `answerRevision` (no transient owner notification). Refusals save `state: "open"` and immediately post `ask-<question.id>`.
- **One deterministic chat line:** each accepted repeat posts one non-asking `settled-<question.id>` message with the exact answer, a room-safe reason, and how to reply to correct it. `ensureRepeatMessages()` repairs a missing message after restart without duplicating it or exposing private sources.
- **Revalidation and single-writer delivery:** `deliverAnswer()` re-reads the live slot, revision, authority, and evidence via `reconcileRepeat()` before sending and inside `SendOpts.guard` immediately before each `sendCli` dispatch (including retries). Invalid unsent repeats reopen immediately through the normal owner path.
- **Owner priority and correction:** an authenticated owner answer beats a pending unsent repeat and increments `answerRevision`. A direct authenticated owner reply to `settled-<question.id>` is handled deterministically before any model can redirect it (preserving the secret shield and avoiding double consumption). After the original repeat was sent, the correction is stored on `Question.correction`, delivered once via `tellRun` as a follow-up (never answering an unrelated pending tool request), recovered across crashes, and included in replacement prompts. Unverified automatic repeat history is never passed through `answeredQuestions()`.
- **Privacy:** `repeat`, `ownerAction`, `answerRevision`, `correction`, and `repeatEligible` stay server-side and are omitted from member/browser projections (`src/member.ts`).

## What T3 Code does not give

Observed against real `t3 v0.1.18-nightly` (`t3 thread` has only `list`, `start`, `send`, `show`, `configure`, `settle`, `unsettle`):

- **No question text or choices in `t3 thread show --json`.** While an agent waits on its question tool, `thread` reports only `status: "running"`, `pendingRequestCount`, and `pendingQuestionRequestIds`. Neither the question text, the choices, the multi-select flag, nor the number of sub-questions appears in `thread` or in `messages`.
- **No CLI answer for 2+ questions in one tool request.** Even when a single tool call contains two questions, `t3 thread show --json` reports `pendingRequestCount: 1` and a 1-element `pendingQuestionRequestIds` array. Calling `t3 thread send` rejects any text with `Thread <thread-id> is waiting on 2 questions. Answer them in T3 Code.`, so neither `ASK_TOOL` nor a combined text answer can be delivered through the CLI. When a provider exposes complete `pendingRequests`, `handleToolAsk()` recovers all questions and choices as `kind: "asked"` (and `deliverAnswer()` falls back to restarting only that agent without counting a try, passing `Questions already answered:`); when `pendingRequests` is absent or incomplete as on `t3 v0.1.18-nightly`, `handleToolAsk()` explicitly surfaces `kind: "unread"` (`waits for an answer to 2 questions that Ichor cannot read. You can try again.`).
- **No CLI permission approval.** Permission requests cannot be answered with `t3 thread send`; `handleToolAsk()` records `kind: "approval"` (`Try again`) without calling `t3.send`.
- **No CLI settle/cancel on a waiting thread.** `t3 thread settle` rejects a waiting thread with `Thread <thread-id> is waiting on an approval or question. Answer it before settling.`

When a provider exposes structured `pendingRequests`, `src/t3.ts`, `src/ask.ts`, and `src/ask-run.ts` recover the complete question set and choices without truncation; when T3 Code omits them (Case 3 on `t3 v0.1.18-nightly`), Ichor explicitly surfaces the unread multi-question request.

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
