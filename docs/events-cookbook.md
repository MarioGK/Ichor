# `@noe/events` Cookbook

Noe reacts to real events (webhooks, verification rounds, custom emissions) using sandboxed TypeScript handlers running on a dedicated **Jint 4.18.2** runtime.

> **Core invariant — Zero recurring user cron.** Noe has **no recurring user-authored routines**: no cron expressions, no user schedules, and no forge polling loops. Every user-visible action starts from an explicit event. Infrastructure timers (authority renewals, SSE keepalives, retries/backoff, idle-sleep deadlines, lease expiry, retention jobs, 3-minute push escalation, and `events.waitFor` timeouts) are permitted only as persisted `queue_items` deadline rows managed by `DeadlineScheduler`.

---

## 1. How Event Flow Works

1. **Webhook ingress.** `POST /hooks/github` (public listener) streams the request body through constant-time incremental HMAC verification (`IncrementalHash`). Provider limits: **GitHub up to 25 MB**, Agent 37 **1 MiB**, generic **1 MiB**. Bodies spool to the attachment CAS. In one `synchronous=FULL` commit, Noe writes `inbox_receipts` and enqueues an `inbox` item **before returning `202`**.
2. **Dedupe & gap reconciliation.** `dedupe_receipts` are retained for **≥ 30 days** (longer than GitHub's 3-day redelivery window). Missing deliveries trigger **one-shot reconciliation** on startup, authority change, reconnect, uncertain effects, or detected gaps—never polling.
3. **Filtering & 3-way routing.** Up to 128 JSON-Pointer scalar filters per handler (zero code execution), routed as `react`, `context`, or `ignore`.
4. **Deadline-bounded coalescing.** Events bucket by `(project, PR, headSha, eventFamily)` with a persisted `max_flush_at_ms` (default `120 s`), so busy streams cannot defer flushes indefinitely. Terminal events (`pr.merged`, `pr.closed`, final `checks.completed`) bypass coalescing and flush immediately.
5. **Loop suppression & breakers.** Every Noe external effect carries a marker (`<!-- noe:effect:{id} -->`, `Noe-Effect: {id}` trailer, check-run `external_id`). Ingress maps recognized markers to `originEffectId` so `causationDepth` keeps counting across webhook round-trips. Defaults: `maxRunsPerHour = 60`, `maxRunsPerDay = 500`, auto-disable after `10` consecutive failures (raising `Needs you`).
6. **Untrusted payloads.** External comments cannot grant secrets, merge policies, or permissions. Remote answers to `askUser` require collaborator `admin`, `maintain`, or `write` permission (never issue openers).

## 2. Runtime & Facade Rules

Built on Jint 4.18.2, Acornima 1.9.4, and `Cocoar.JsEval.TypeScript` 5.0.1 (`TsTranspiler`):

- **Single import rewrite.** Each handler may contain **at most one** `import { ... } from "@noe/events"` with named specifiers only. Acornima rewrites it in place to `const { ... } = __noe_facade__;` (a frozen, capability-filtered facade). Any other import throws `SyntaxError`.
- **No `tools`, `alta`, `mcp`, or `workflow` globals.** Only the facade's capability-checked modules are exposed.
- **Side-effect-free registration.** Top-level code runs once to register `on(type, [options], callback)` handlers. Any host call during registration throws `RegistrationPhaseError`.
- **Fresh engine per callback.** Each run executes in a fresh Jint engine with deterministic `Date.now()`, `new Date()`, and `Math.random()` bound to the run's recorded clock and seed.
- **One plain-object argument per host call.** Every SDK call takes a single object argument and returns a `Promise`. Side-effecting calls require `stepKey` (and `itemKey` inside loops).
- **No merge credential in scripts.** Scripts call `merge.request(...)`, which queues a request to the deterministic C# merge executor (§17.4 of the v2 plan). The executor independently validates the authoritative `VerificationRound` and holds the merge credential.
- **Reserved event namespaces.** Scripts may only `emit` types under `custom.*`. System namespaces (`pr.*`, `proof_of_work.*`, `thread.*`, `sandbox.*`, etc.) are emitted only by trusted C#.
- **Type checking honesty.** Handlers are transpiled via `TsTranspiler`. Type validation is claimed only when a separate `tsc --noEmit` pass runs against the generated `noe-events.d.ts`; otherwise status shows `transpiled (not type-checked)`.

## 3. Durable Replay: `CallIdentity` vs `StoredValidation`

Every durable host call records two separate values before executing:

```text
CallIdentity     = sha256(handlerRunId ‖ stepKey ‖ (itemKey ?? ""))
StoredValidation = (operation, canonicalArgumentDigest, scriptDigest)
```

- **Same identity + same validation (`done`):** returns the recorded result without re-running the side effect.
- **Same identity + same validation (`started`, resumable):** re-attaches (`specialist.dispatch`, `events.waitFor`).
- **Same identity + different validation** (operation, arguments, or script changed): raises `ReplayMismatchError`, marks the run `interrupted`, and raises `Needs you`. **No second side effect executes.**
- **Duplicate live identity in one run:** raises `DuplicateStepKeyError` before any effect.
- **Non-resumable in-flight calls** (`merge.request`, `github.comment`, `http.fetch`): reconciled through the execution ledger; unknown outcomes stop visibly as `interrupted` + `Needs you`.
- **`events.waitFor`:** persists a `wait_subscriptions` row plus a deadline `queue_items` row, then **disposes the Jint engine**. On arrival or timeout, Noe replays the callback from recorded results.

### Aggregate Per-Run Limits

- ≤ **500** host calls
- ≤ **30 s** aggregate CPU (summed across slices)
- ≤ **10 min** wall time (excluding persisted waits)
- ≤ **16 MiB** total host-response bytes
- Per-slice Jint memory limit + aggregate allocation counter
- No process isolation yet: `untrusted_handlers_out_of_process` is a reserved flag that does not start an out-of-process worker (no `noe-events-worker` binary exists yet), so every handler, untrusted ones included, runs in the host process under the Jint resource limits above.

## 4. Capability Vocabulary & SSRF Rules

Declare required capabilities statically in `export const meta = { capabilities: [...] }`:

```text
dispatch:{pm|coding|qa|review|custom}   gates.run              merge.request
github.comment                          github.label           github.check
bot.postSummary                         bot.askUser            drive.propose
drive.write:{path-glob}                 emit:custom.{ns}.*     http:{allowlist-id}
secret.inject:{name}                    sandbox.wake           events.waitFor
notes.read
```

Outbound `http:{allowlist-id}` calls require an explicit entry in `.noe/policy.toml` (`outbound_allowlist`). Private, link-local, and metadata IP ranges are blocked after DNS resolution and on **every** redirect hop (max 3 redirects; secret headers never sent cross-origin). `secret.inject:{name}` performs header injection only—scripts never read raw secret values.

---

## 5. Recipes

All recipes below are valid TypeScript **and** valid ES2022, so they execute unchanged under the `@noe/events` facade.

### Recipe 1: Default PR Verification & Auto-Merge Flow

Matches `src/Noe.Events/Runtime/DefaultHandlers.cs` (`DefaultHandlers.DefaultPrFlow`). The trusted C# `VerificationRound` reducer joins gates, QA, Review, and external CI—this handler only dispatches and requests.

```ts
import { on, emit, bot, specialist, gates, merge } from "@noe/events";

export const meta = {
  name: "default-pr-flow",
  version: 3,
  capabilities: [
    "gates.run",
    "dispatch:qa",
    "dispatch:review",
    "dispatch:coding",
    "merge.request",
    "bot.postSummary",
    "bot.askUser",
    "emit:custom.release.*",
  ],
};

on("pr.created", { filter: { "/payload/draft": false } }, async (ctx) => {
  const { prNumber, headSha, baseSha } = ctx.event.payload;
  await Promise.all([
    gates.run({ prNumber, headSha, baseSha, stepKey: "gates" }),
    specialist.dispatch({ role: "qa", prNumber, headSha, stepKey: "qa" }),
    specialist.dispatch({
      role: "review",
      prNumber,
      headSha,
      angles: ["bugs", "security", "tests"],
      stepKey: "review",
    }),
  ]);
});

on("pr.checks_failed", { routing: "react" }, async (ctx) => {
  const { prNumber, headSha, failedChecks } = ctx.event.payload;
  await specialist.dispatch({
    role: "coding",
    prNumber,
    reason: "checks_failed",
    failedChecks,
    stepKey: `fix-${headSha}`,
  });
});

// Request only: the merge service re-validates the authoritative round and holds the credential.
on("proof_of_work.verified", async (ctx) => {
  const { prNumber, headSha, roundKey } = ctx.event.payload;
  await merge.request({
    prNumber,
    expectedHeadSha: headSha,
    roundKey,
    method: "squash",
    stepKey: `merge-${roundKey}`,
  });
});

on("pr.merged", { filter: { "/payload/baseRef": "main" } }, async (ctx) => {
  const { prNumber, mergeSha } = ctx.event.payload;
  await emit({
    type: "custom.release.candidate",
    payload: { prNumber, mergeSha },
    stepKey: "release-candidate",
  });
  await bot.postSummary({
    text: `Auto-merged PR #${prNumber} (\`${mergeSha.slice(0, 7)}\`).`,
    stepKey: "summary",
  });
});

on("branch.checks_failed", { filter: { "/payload/branch": "main" } }, async (ctx) => {
  const { headSha } = ctx.event.payload;
  await bot.askUser({
    title: `main CI failed on ${headSha.slice(0, 7)}`,
    options: ["Open revert PR", "Dispatch Coding to hotfix", "Ignore"],
    urgent: true,
    stepKey: `main-red-${headSha}`,
  });
});
```

### Recipe 2: React to a Custom Release Event

Only `custom.*` namespaces may be emitted from scripts. Chain follow-up work across handlers cleanly:

```ts
import { on, bot } from "@noe/events";

export const meta = {
  name: "release-candidate-notify",
  version: 1,
  capabilities: ["bot.postSummary"],
};

on("custom.release.candidate", async (ctx) => {
  const { prNumber, mergeSha } = ctx.event.payload;
  await bot.postSummary({
    text: `Release candidate queued from PR #${prNumber} at \`${mergeSha.slice(0, 7)}\`.`,
    stepKey: `rc-summary-${mergeSha}`,
  });
});
```

### Recipe 3: Durable Wait Without Holding an Engine (`events.waitFor`)

The engine is disposed immediately when `events.waitFor` persists its subscription and deadline. Avoid user polling—wait on an explicit event with a bounded timeout:

```ts
import { on, events, bot } from "@noe/events";

export const meta = {
  name: "release-gate-wait",
  version: 1,
  capabilities: ["events.waitFor", "bot.askUser", "bot.postSummary"],
};

on("custom.release.candidate", async (ctx) => {
  const { mergeSha } = ctx.event.payload;
  const result = await events.waitFor({
    type: "custom.release.approved",
    filter: { "/payload/mergeSha": mergeSha },
    timeoutSeconds: 3600,
    stepKey: `wait-approval-${mergeSha}`,
  });

  if (result.timedOut) {
    await bot.askUser({
      title: `Release ${mergeSha.slice(0, 7)} approval timed out`,
      options: ["Approve now", "Abort release"],
      stepKey: `timeout-${mergeSha}`,
    });
    return;
  }

  await bot.postSummary({
    text: `Release ${mergeSha.slice(0, 7)} approved.`,
    stepKey: `approved-${mergeSha}`,
  });
});
```

### Recipe 4: Loop-Safe Calls With `itemKey`

Inside loops, supply a stable `itemKey` alongside `stepKey` so each call produces a unique `CallIdentity` and replays deterministically:

```ts
import { on, github } from "@noe/events";

export const meta = {
  name: "label-by-area",
  version: 1,
  capabilities: ["github.label"],
};

on("pr.created", async (ctx) => {
  const { prNumber, labelsToAdd } = ctx.event.payload;
  for (const label of labelsToAdd) {
    await github.label({
      prNumber,
      label,
      stepKey: "apply-area-label",
      itemKey: label,
    });
  }
});
```

### Recipe 5: Context-Only Routing (No Turn Executed)

Use `routing: "context"` when an event should be recorded into the Project Bot's context without waking a turn or spending tokens:

```ts
import { on } from "@noe/events";

export const meta = {
  name: "track-doc-merges",
  version: 1,
  capabilities: [],
};

on(
  "pr.merged",
  {
    routing: "context",
    filter: { "/payload/baseRef": "main" },
  },
  async () => {
    // Recorded for context; no host calls needed.
  },
);
```

---

## 6. Sources, Activation Pipeline & Debugging

Handler sources:
- **Repository:** `.noe/events/*.ts` (effective **only from the trusted base revision**, never a PR head)
- **Drive:** `events/*.ts`
- **Bot-authored:** `handler_versions.source = bot`

**Activation pipeline (AUTH command, immutable `ScriptDigest` per version):**
1. Transpile (`TsTranspiler`).
2. Optional `tsc --noEmit` check against `noe-events.d.ts`.
3. Capability diff against the handler's current grant.
4. Dry run against a sample event.
5. Auto-activate if capabilities are a subset of the grant; otherwise raise an owner approval card.

**Debugging CLI:**

```bash
noe events handlers
noe events tail
noe events dry-run default-pr-flow sample-pr.json
noe events emit custom.release.candidate '{"prNumber":42,"mergeSha":"abc1234"}'
noe events replay <handlerRunId>
```
