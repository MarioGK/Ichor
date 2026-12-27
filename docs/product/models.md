# Models and quota

[Handbook](README.md) · [Server eligibility](fleet.md)

## Choose a model

Open the workspace’s **Models** settings. The God handles conversation, a Leader plans, the party executes tasks, helpers assist with checks and an Angel reviews. Start with a preset or pick individual role models. The [preset definitions](../../src/model-sets.ts) contain the current provider routes and thinking levels. A provider route matters even when two accounts offer the same model name.

The Angel defaults to **DeepSeek V4.1 Flash** through OpenCode Go on beta. Choose another reviewer under **Models → Angel** or override it for one quest. Changes apply to the next review. A [restart](../../src/angel-model.ts) or preset keeps your saved reviewer. With **Go on with another** enabled, a model limit or overload can switch the review to an allowed Angel alternative. Reviews stay on beta and wait if it is full or lacks provider access. Verify [model selection](../../deploy/tests/flash-angel.ts), [dispatch](../../deploy/tests/flash-angel-dispatch.ts) and [review recovery](../../deploy/trials/flash-angel-recovery.ts).

[OpenCode](../../deploy/tests/opencode-routes.ts) offers **DeepSeek V4.1 Flash** through OpenCode Go and **GLM 5.4** through Z.ai Coding Plan. The picker shows Flash once, preferring CLI Proxy when available. Existing direct and API proxy selections keep their original accounts. You can assign OpenCode Go DeepSeek V4.1 Flash directly to any workspace role or quest override when a current server lists it, while automatic limit fallback on non-DeepSeek roles still skips DeepSeek. The [Angel picker](../../deploy/tests/angel-picker.ts) shows models available on beta.

Search across providers or use favorites. The [maker logos](../../src/web/brand/provider-logo.tsx) follow the model from the picker to chat. When a model uses another provider, look for the route beside **via**. Use [Another one](../../deploy/tests/model-picker-fit.ts) beside search to type a model directly. Select a supported thinking level when available. On a phone, check the saved selection after the picker closes. A visible unavailable model may need setup. See [picker behavior](../model-picker.md).

The owner can use **Teach models** globally or per workspace to express which work should use which models, try the rules and control allowed choices. The workspace selection, allowed alternatives, quest-specific choices and actual provider availability all matter. Check the model recorded on the task when diagnosing an unexpected choice.

## Choose how a model receives voice

Open the workspace’s **Settings → Models** and search for **Voice delivery** under **Voice messages**. Members with workspace access can change it, and each workspace keeps its own choices. **Automatic** is the default when no entry is saved and follows the existing hearing and transport rules. **Transcript only** sends words instead of the recording: Ichor uses a completed transcript or the owner’s speech-to-text proxy, keeps the original recording in Ichor for playback and never copies, uploads or attaches the recording bytes to the receiving model, even when hearing is confirmed. Typed text and dictation stay as they are.

Choices belong to the model route including its provider, so two providers offering the same model name are separate while thinking levels of one route share the choice. For example, set Claude Opus 5.6 to **Transcript only** and leave another route on **Automatic**. The route that actually receives the message decides, including a retry that uses another allowed model or a quest whose model changes. A completed transcript is reused without another proxy request. **Reset to Automatic** removes only that route’s entry. Other routes, role selections, presets, allowed alternatives, hearing checks and the fixed Angel stay unchanged. A saved route stays listed for reset when the current model list no longer offers it. Saving shows progress, success or the failure reason with **Try again**; reload to confirm persistence. If transcription is unavailable, Ichor reports it, sends no recording and keeps the message and original recording; check the speech proxy and retry, with the message kept for recovery. See [voice delivery](../../src/voice-delivery.ts), [project orders](../../src/orders/project.ts), [Models controls](../../src/web/voice-delivery-settings.tsx), [preference tests](../../deploy/tests/voice-delivery-settings.ts), [control tests](../../deploy/tests/voice-delivery-controls.ts) and [routing tests](../../deploy/tests/voice-delivery-routing.ts).

## Worker choices in Ichor and Bryta

In Ichor’s workspace, open **Settings → Teach models** for [38 examples](../../src/worker-rules.ts). Use **Try it** to see the proposed assignments before opening a quest. It asks the Leader once and makes no edits.

| Model | When to choose it | Examples |
| --- | --- | --- |
| Opus 5.6 | God and Leader | Turn a request into one scoped quest, define shared interfaces, assign independent files, resolve conflicting changes |
| DeepSeek V4.1 Flash | Scoped research, focused edits and tests | Trace a formatter’s callers, handle zero seconds, add regression fixtures |
| Helium | Interface implementation | Restore dialog focus, simplify the proof page, fix mobile clipping, respect reduced motion |
| Neon | Benchmarks | Measure startup, compare token use for identical reviews, track frame times, report median delivery time |
| Astra | Difficult or sensitive changes | Recover a partial deployment, fix a cross-server lock, protect owner-only answers, preserve drafts on reconnect |
| DeepSeek V4.1 Flash | Angel | Check the combined change and its proof in a separate review thread |

For a History redesign, Opus can define the data contract once. Flash writes formatting helpers, Helium owns the layout and Astra handles reconnect logic. Add a Neon benchmark when measuring performance is part of the request.

In both workspaces, the [Leader](../../src/prompts.ts) prefers OpenCode DeepSeek V4.1 Flash for [safe routine tasks](../../src/flash-work.ts) within normal multi-task quests. A scout can research a specific question. A builder names the exact files for a focused change or test. CLI Proxy Flash accepts text-only tool outputs. Give screenshot inspection and other media work to a capable authorized worker. Keep [sensitive paths](../../src/small.ts) and difficult changes with specialists.

Use a matching saved card when available. No reset, new card or Party model change is needed. **Try it** uses the role, title, brief, completion criteria and files to [preview each assignment](../../deploy/tests/teach-routing.ts). The everyday card is reserved for safe, God-marked small quests. A raw model name or family suggestion in a plan cannot select a worker.

At [dispatch](../../src/engine/threads.ts), the [worker selector](../../src/task-routing.ts) checks current workspace choices, permissions and server listings. An eligible quest override comes first, followed by an authorized Teach card that fits the task. For supported work, a saved Flash **Party** default keeps its exact account route and thinking level, even when another Flash route and a costlier worker are available. This also applies if the Leader’s card has since disappeared or lost permission. Each Flash route needs its own current listing on an approved worker.

Queued tasks use the choices in effect when each worker starts. Running and completed tasks keep their assignments. For unsupported work, Ichor looks for a suitable authorized worker. A genuine provider limit or overload follows the workspace’s [switching policy](#why-work-waits). If no permitted choice can run, work waits. A stand-in leaves the saved Party choice intact. Both workspaces still require a separate DeepSeek Flash Angel review.

See the [dispatch regression](../../deploy/tests/quest-task-routing.ts), [Bryta saved Flash queued dispatch](../../deploy/trials/deepseek-routing.ts), [mixed routing trial](../../deploy/trials/routine-flash.ts) and [six-task trial](../../deploy/trials/large-wish-to-live.ts).

On Agent 37, [coding model checks](../../src/rent-answers.ts) ask for a specific tool call through CLIProxy. Up to eight models are checked at once so active threads can still use the relay. A passing check confirms that route can return a tool call. Longer tasks can still run into quota or capacity limits. See [routing and tool checks](../../deploy/tests/agent-model.ts).

## Models for routines

The owner can save one model choice for a recurring wish, **Tighten the memory** or **Learn**. **Clear away threads** stays deterministic and accepts no model. The choice is owner-only and belongs to that routine, not to the workspace’s chat or role defaults: changing the God’s chat model or other settings does not move it, and clearing the choice returns later runs to the routine’s existing behavior. Editing another setting keeps the saved choice.

The saved choice is the exact provider route and optional thinking effort, not just a model name. For OpenCode DeepSeek V4.1 Flash, `opencode/cliproxy/opencode-go/deepseek-v4.1-flash`, `opencode/opencode-go/deepseek-v4.1-flash` and `opencode/cliproxyapi/opencode-go/deepseek-v4.1-flash` are separate choices, and `:high` or another listed effort stays part of the choice. Saving requires a supported route and effort, currently listed on a server; DeepSeek is supported only as Flash. At each run Ichor rechecks the route on an eligible server for that routine; **Tighten the memory** and **Learn** still use only an own, non-rented server allowed for the workspace.

Choosing a model grants no extra permissions and does not bypass safety restrictions or protected approvals. Routine turns do not become owner notes, cannot save files, change schedules or approve protected actions. When the saved route is unlisted, unavailable, at capacity, over its limit or not permitted, the routine waits with that reason and retries the same route; it is never silently upgraded or replaced by another model or workspace fallback. Without a saved choice, routines keep their existing model selection and fallback.

A dispatched run records a snapshot of its model, route and effort. **Run now** uses the routine’s saved choice, while retries and recovery keep the recorded snapshot even if chat defaults or the routine’s choice change or are cleared. A launch is written down before submission; if acceptance is unknown, Ichor looks up that exact server and thread rather than submitting again. Overlapping scans, concurrent dispatch, retries and restarts keep one execution per due slot, and a late observation cannot replace a finished result.

For example, an intended setup is a nightly Ichor God routine with `opencode/cliproxy/opencode-go/deepseek-v4.1-flash` saved to tidy the God’s outdated planning and to-do notes while preserving active tasks, owner-authored text, history and approvals. It is owner-authored routine text, not a built-in or automatic housekeeping feature. Routine notes are not historical quest plan files, which this example leaves untouched.

See [routine model selection](../../src/schedule-model.ts), [wishes](../../src/habits.ts), [schedules](../../src/schedules.ts), [God dispatch](../../src/god/start.ts), [care runs](../../src/care.ts), and the [provider and effort checks](../../deploy/tests/schedule-model.ts), [habit model checks](../../deploy/tests/habit-model.ts) and [care model checks](../../deploy/tests/care-schedule-model.ts).

## Why work waits

1. Check which server can perform the role. A successful worker probe does not prove that the dedicated review environment can use the same provider.
2. Check provider access for that project. When a provider reports overload, Ichor skips that model for [one minute](../../src/model-capacity.ts). Disabled access and project setup errors still require attention.
3. Check the quota page. Owners can inspect account details. Members receive a filtered summary. A usage limit lasts until its reset. All thinking levels of one model share that limit.
4. For a model that appears unavailable, the owner can run a hearing check. Probes are worker jobs. Verify the actual role’s next attempt as well.

New workspaces start with **Go on with another**. A usage limit or overload sends work to the next eligible model. A [God keeps the request and a builder keeps unfinished work](../../deploy/trials/model-capacity.ts). If every option is busy, Ichor waits and retries. **Ask me** keeps the selected model until you choose another or it becomes available again. **Only with a rule** switches when a rule fits and keeps explicit owner choices.

[Automatic selection](../../deploy/tests/model-capacity.ts) respects explicit alternatives and server permissions. If you leave the alternatives empty or add only different thinking levels of the same model, Ichor can use a model from another workspace role. Listing only the exact primary keeps that role on it. An Angel uses only its own choices.

Open **Details** in the model picker. **Hears sound** requires current evidence from every eligible server shown. Opening the list reads saved evidence. Only the owner can press **Try again** to request a fresh check, which can use provider quota. A refusal shows the reason and leaves the button available. See [hearing checks](../../src/hearing.ts) and [server evidence tests](../../deploy/tests/model-hearing.ts).

See [selection and limits](../../src/models.ts), [quota privacy](../quota.md), [fallback tests](../../deploy/tests/model-fallback.ts) and [Angel provider tests](../../deploy/tests/angel-project-dispatch.ts).
