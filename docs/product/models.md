# Models and quota

[Handbook](README.md) · [Server eligibility](fleet.md)

## Choose a model

Open the workspace’s **Models** settings. The God handles conversation, a Leader plans, the party executes tasks, helpers assist with checks and an Angel reviews. Start with a preset or pick individual role models. The [preset definitions](../../src/model-sets.ts) contain the current provider routes and thinking levels. A provider route matters even when two accounts offer the same model name.

The Angel is fixed to **DeepSeek V4.1 Flash** through OpenCode Go and CLI Proxy on beta. If access or capacity is unavailable, reviews wait. Presets, saved alternatives and old quest overrides cannot select another reviewer. [Startup](../../src/angel-model.ts) updates existing active workspaces. Verify [dispatch](../../deploy/tests/flash-angel-dispatch.ts) and [review recovery](../../deploy/trials/flash-angel-recovery.ts).

Search across providers or use favorites. The [maker logos](../../src/web/brand/provider-logo.tsx) follow the model from the picker to chat. When a model uses another provider, look for the route beside **via**. Use [Another one](../../deploy/tests/model-picker-fit.ts) beside search to type a model directly. Select a supported thinking level when available. On a phone, check the saved selection after the picker closes. A visible unavailable model may need setup. See [picker behavior](../model-picker.md).

The owner can use **Teach models** globally or per workspace to express which work should use which models, try the rules and control allowed choices. The workspace selection, allowed alternatives, quest-specific choices and actual provider availability all matter. Check the model recorded on the task when diagnosing an unexpected choice.

## Ichor’s model choices

In Ichor’s workspace, open **Settings → Teach models** for [38 examples](../../src/worker-rules.ts). Use **Try it** to see the proposed assignments before opening a quest. It asks the Leader once and makes no edits.

| Model | When to choose it | Examples |
| --- | --- | --- |
| Opus 5.6 | God and Leader | Turn a request into one scoped quest, define shared interfaces, assign independent files, resolve conflicting changes |
| DeepSeek V4.1 Flash | Routine code and focused tests | Format durations, count resolved findings, label map progress, add regression fixtures |
| Helium | Interface implementation | Restore dialog focus, simplify the proof page, fix mobile clipping, respect reduced motion |
| Neon | Benchmarks | Measure startup, compare token use for identical reviews, track frame times, report median delivery time |
| Astra | Difficult or sensitive changes | Recover a partial deployment, fix a cross-server lock, protect owner-only answers, preserve drafts on reconnect |
| DeepSeek V4.1 Flash | Angel | Check the combined change and its proof in a separate review thread |

For a History redesign, Opus can define the data contract once. Flash writes formatting helpers, Helium owns the layout and Astra handles reconnect logic. Add a Neon benchmark when measuring performance is part of the request.

The [Leader](../../src/prompts.ts) chooses a saved card for each builder. The [dispatcher](../../src/task-routing.ts) checks the card ID and current workspace permissions again. An explicit quest choice takes priority. Missing, removed or disallowed cards use the workspace builder. A raw model name in a plan cannot change it. Family suggestions alone do not select workers.

A planned Flash edit needs the approved CLI Proxy route, a current worker listing and named files outside the [sensitive paths](../../src/small.ts). It still goes through combined checks and Angel review. The separate everyday card applies only to safe, God-marked small quests. See the [routing checks](../../deploy/tests/quest-task-routing.ts) and [six-task trial](../../deploy/trials/large-wish-to-live.ts).

On Agent 37, [coding model checks](../../src/rent-answers.ts) ask for a specific tool call through CLIProxy. Up to eight models are checked at once so active threads can still use the relay. A passing check confirms that route can return a tool call. Longer tasks can still run into quota or capacity limits. See [routing and tool checks](../../deploy/tests/agent-model.ts).

## Why work waits

1. Check which server can perform the role. A successful worker probe does not prove that the dedicated review environment can use the same provider.
2. Check access to the provider for that project. Disabled access, an unprepared project and temporary capacity are distinct from a usage limit. Fix access or wait for capacity before changing quota settings.
3. Check the quota page. Owners can inspect account details. Members receive a filtered summary. A real usage limit can allow a permitted fallback when enabled. If no allowed choice remains, wait for reset or change the selection. The server rule still applies.
4. For a model that appears unavailable, the owner can run a hearing check. Probes are worker jobs. Verify the actual role’s next attempt as well.

Open **Details** in the model picker. **Hears sound** requires current evidence from every eligible server shown. Opening the list reads saved evidence. Only the owner can press **Try again** to request a fresh check, which can use provider quota. A refusal shows the reason and leaves the button available. See [hearing checks](../../src/hearing.ts) and [server evidence tests](../../deploy/tests/model-hearing.ts).

See [selection and limits](../../src/models.ts), [quota privacy](../quota.md), [fallback tests](../../deploy/tests/model-fallback.ts) and [Angel provider tests](../../deploy/tests/angel-project-dispatch.ts).
