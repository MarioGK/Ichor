# Models and quota

[Handbook](README.md) · [Server eligibility](fleet.md)

Compare the [model and quota controls](capabilities.md#workspace) with the quest override before interpreting a workspace default. An old quota reading cannot confirm that a model is available.

## When Party runs out of quota

To change fallback now, [ask God](conversation.md#manage-a-setting-in-god-chat) and confirm the preview. For a future limit, the global owner can authorize [Party replacement or Ask me fallback](automation.md#standing-policies). Replacement requires fresh capacity on a compatible online server for the exact allowed account route and effort. Ask me affects workspace fallback across roles and can make work wait without changing any saved model. Neither changes the Angel or overrides a quest’s own Party choice. See [availability checks](../../src/policies/evidence.ts) and [execution tests](../../deploy/tests/policy-execution.ts).

## Choose a model

Open the workspace’s **Models** settings. The God handles conversation, a Leader plans, the party executes tasks, helpers assist with checks and an Angel reviews. Start with a preset or pick individual role models. The [preset definitions](../../src/model-sets.ts) contain the current provider routes and thinking levels. A provider route matters even when two accounts offer the same model name.

The Angel defaults to **DeepSeek V4.1 Flash** through OpenCode Go on beta. Choose another reviewer under **Models → Angel** or override it for one quest. Changes apply to the next review. A [restart](../../src/angel-model.ts) and the **Balanced** and **Best** presets keep your saved reviewer. With **Go on with another** enabled, a model limit or overload can switch the review to an allowed Angel alternative. Reviews stay on beta and wait if it is full or lacks provider access. Verify [model selection](../../deploy/tests/flash-angel.ts), [dispatch](../../deploy/tests/flash-angel-dispatch.ts) and [review recovery](../../deploy/trials/flash-angel-recovery.ts).

[OpenCode](../../deploy/tests/opencode-routes.ts) offers **DeepSeek V4.1 Flash** and **GLM 5.3 Fast** through OpenCode Go and **GLM 5.4** through Z.ai Coding Plan. The picker shows Flash once, preferring CLI Proxy when available. Existing direct and API proxy selections keep their original accounts. You can assign OpenCode Go DeepSeek V4.1 Flash directly to any workspace role or quest override when a current server lists it, while automatic limit fallback from a non-DeepSeek model skips DeepSeek except for explicitly listed [Configured order alternatives](#choose-the-party-order). The [Angel picker](../../deploy/tests/angel-picker.ts) shows models available on beta.

Search across providers or use favorites. The [maker logos](../../src/web/brand/provider-logo.tsx) follow the model from the picker to chat. When a model uses another provider, look for the route beside **via**. Use [Another one](../../deploy/tests/model-picker-fit.ts) beside search to type a model directly. Select a supported thinking level when available. On a phone, check the saved selection after the picker closes. A visible unavailable model may need setup. See [picker behavior](../model-picker.md).

The owner can use **Teach models** globally or per workspace to express which work should use which models, try the rules and control allowed choices. The workspace selection, allowed alternatives, quest-specific choices and actual provider availability all matter. Check the model recorded on the task when diagnosing an unexpected choice.

## How Auto chooses

With **Go on with another** and at least one allowed alternative for the role, Ichor chooses the God’s model for each new turn, the Leader’s model for each start and the Party’s model for each task. It only uses models you allowed for that role that can run and are below their limit. A Party in **Configured order** turns this off for the God and Leader too.

- **God, Leader and demanding tasks:** Astra, Opus, Neon and Fable come first. A smaller saved model gives way to an allowed one of these. Among them your saved choice stays until evidence favors another.
- **Small independent tasks:** In Auto, Ichor fills available CLI Proxy Flash places on your own workers first. Additional independent edits and read-only scouts can start on Helium in the same wave. A scout combining earlier answers starts a new wave. A first repair can use Flash when the finding names its one or two exact text files. Repeated, sensitive and merge repairs stay out. Among equally scored light alternatives, DeepSeek V4.1 Flash leads, and a behind-pace alternative gives way to Flash while a full-quota saved choice stays put until outcomes or quota move it. If neither is available, the saved Party model does the work. A missing small model alone never moves a small task to a large one. If the saved Party model itself reaches a limit or is overloaded, a small task goes to a free allowed small model first, then on in your saved order without the accounts that a fresh reading shows as empty. A saved Flash account is never swapped for another Flash route.

Three things can move a choice:

- **Accepted work:** up to 40 results per model from the last 30 days, among your 60 most recent quests or the stored God turns. A builder’s result counts as a success only after the Angel passed the quest. If the Angel, the shared checks or the live page found a fault, a single result since the previous look counts as a failure. With several results nobody knows whose fault it was, so none counts. Work that was taken back, reopened or belongs to a stopped or stuck quest is never a success. Quota stops, overload, server trouble and owner stops count for nothing. Small and demanding tasks have separate records.
- **Quota:** Ichor reads it in the background, without anybody opening a page. A reading under 30 minutes old is compared with the time until reset. When every account of a provider is empty, Ichor skips it at once and uses the next allowed model. If all are empty, it keeps the saved choice. Proxy routes, whose account is unknown, and old readings change nothing.
- **Speed:** the median of accepted work, once both models have five results, or across suited alternatives when the saved model lacks five timed results.

The task, the quest’s Leader event or a line in God chat names the model and the reason. All steps of one God turn stay on the model that began it, unless its quota ends.

To keep one model, choose it for the quest, allow no alternative, or select **Ask me** or **Only with a rule**. Teach cards, saved Flash accounts, saved routine models, a route set to **Audio without transcription** and the lead Angel are never changed by these numbers. In Auto, [Seraphim](../../src/seraph-routing.ts) can take an allowed Flash review slot when it leaves space for the lead Angel and keeps review independent. Only room on your own workers attracts extra small tasks. Rentals keep their budget and permission rules.

See [scoring](../../src/adaptive-route.ts), [what counts as a success](../../src/adaptive-outcomes.ts), [evidence and quota](../../src/adaptive.ts), [Party choices](../../src/party-schedule.ts) and the [selection](../../deploy/tests/adaptive-route.ts), [Flash routine ranking](../../deploy/tests/adaptive-flash-ranking.ts), [evidence and quota](../../deploy/tests/adaptive-evidence.ts), [limit fallback](../../deploy/tests/adaptive-limits.ts) and [eight-builder](../../deploy/tests/parallel-party.ts) checks.

## Choose the Party order

As the global owner, open the project’s **Settings → Models → Party**. Choose how Ichor assigns workers in this project. An authorized [quest Party override](capabilities.md#order.quest.model.party) takes precedence in either mode. Changing the mode affects the next assignment, including queued work, retries and repairs. Running workers finish with their current assignment and completed attempts keep their history. Other roles keep their own settings.

- **Auto** is the default, including for projects with no saved mode. Ichor considers the task, eligible Teach cards and workspace choices. A focused C# request in Portuguese such as “Corrija a formatação em Relatorio.cs” can qualify for Flash. The language and `.cs` extension alone do not require a switch to Neon. Scope, sensitive paths and media still matter.
- **Configured order** uses the exact saved Party account, model and thinking effort unless the quest overrides them. Teach cards and automatic task matching cannot redirect the worker. DeepSeek V4.1 Flash can take compatible text work even outside Auto’s routine category.

A [receipt printing command](../../deploy/tests/party-order-csharp.ts) in a compiler or test log is text. In either mode, a worker can repair a call such as `transfer-print-` without asking you to remove an attachment. An actual screenshot, a request to inspect a print in Portuguese or another media requirement still needs a compatible model.

### Check a selection or recover a wait

Read the task’s [dispatch explanation](../../src/engine/part.ts) alongside the recorded model. Check the quest choice first, then the project mode and account. A stand-in’s reason identifies the limit or overload behind the switch. The saved primary stays in place.

Party order decides how Ichor assigns work. **Go on with another** decides what happens when a model hits a limit. A task marked “from Configured order” keeps that record when you switch to **Auto**. Ichor uses the new order on the next assignment.

In **Configured order**, only a real usage limit or provider overload can trigger fallback. **Go on with another** tries eligible [Party alternatives](capabilities.md#order.project.allowed.party) in saved order, including Flash even after a non-DeepSeek primary. **Ask me** waits for your choice or recovery. **Only with a rule** requires a matching authorization to switch automatically. A Teach card cannot grant an exception. Ichor never borrows another role’s model or adds an unlisted alternative. If none can run, wait for capacity or authorize a suitable choice.

An incompatible assignment waits with a reason. For example, a text-only Flash route cannot inspect a screenshot, even if a vision model is next in the list. Choose a capable authorized route for the quest or correct the project choice, then [retry](recovery.md). Check the exact account and effort on an eligible server. Permissions, sensitive-work approvals and media restrictions still apply. Select **Auto** to restore automatic matching.

A spoken wish can still be text work. In either mode, if every attachment is a [voice note with a complete transcript](../../src/task-routing-media.ts) in this workspace, Flash can use the words for an otherwise compatible task. The [worker receives the words](../../src/engine/threads.ts) once and the original recording stays in Ichor. In Portuguese, checking a version before saving a database change (“versão antes da gravação”) does not require hearing a recording.

Requests to inspect media, mixed attachments, incomplete transcripts and **Audio without transcription** still rule out this text-only route. In Configured order, check the saved choice and voice delivery preference before retrying. The [voice task regression](../../deploy/tests/flash-voice-task.ts) checks exact model selection, attachment privacy and delivery on a retry.

If a Flash worker is already running, Ichor [checks attachments](../../src/party-input.ts) before accepting an answer, correction or addition for that worker. If the worker cannot read a file, remove it and send the details as text. The original question or answer stays in place. The [reply and addition checks](../../deploy/tests/flash-party-input.ts) cover retries and paused work.

### Owner API

Only the global owner can read or write the mode through the [API](../../src/main.ts). Replace `<identifier>` with the project ID. Use `GET /api/party-order?project=<identifier>` to read `partyOrder`. Send `POST /api/party-order?project=<identifier>` with the JSON body `{"partyOrder":"configured"}` or `{"partyOrder":"auto"}`. Read the same project again to confirm the saved value.

See [Models controls](../../src/web/model-settings.tsx), [worker selection](../../src/task-routing.ts), [Flash eligibility](../../src/flash-work.ts) and [fallback](../../src/models.ts). Check [phone and desktop controls](../../deploy/tests/models-page.ts), [project API isolation](../../deploy/tests/quest-project-api.ts), [worker dispatch](../../deploy/tests/quest-task-routing.ts), [text-only limits](../../deploy/tests/flash-text-only.ts) and [capacity](../../deploy/tests/model-capacity.ts).

## Apply Saving

In **Settings → Models → Ready sets**, choose [Saving](../../src/saving-set.ts) to preview the available choices. **Use this set** replaces the primary and ordered alternatives for the four roles below, including any custom Angel. **Cancel** leaves the workspace untouched. Helpers, quest overrides and the workspace’s [switching policy](#why-work-waits) stay as they were.

| Role | First choice | Alternatives in order |
| --- | --- | --- |
| God | Astra 6.3 | Opus 5.6 |
| Leader | Astra 6.3 | Opus 5.6, GLM 5.4 |
| Party | DeepSeek V4.1 Flash | Astra 6.3, Opus 5.6 |
| Angel | DeepSeek V4.1 Flash | GLM 5.3 Fast |

Saving skips unavailable choices and keeps a role’s settings if none fit. The Angel requires Flash on beta before you can apply Saving. If beta lacks GLM 5.3 Fast, the preview shows no Angel backup. Reapply Saving when that model becomes available. With **Go on with another**, a limit or overload triggers the next eligible alternative. If both Angel models are busy, the review waits.

See the [preview and save controls](../../src/web/model-settings.tsx), [fallback checks](../../deploy/tests/saving-set.ts) and [touch and reload checks](../../deploy/tests/saving-page.ts).

## What the model can read

**Attach** accepts up to 500 MB (524288000 bytes, inclusive) per file for storage. The combined limit is 500 MB (524288000 bytes, inclusive) across up to 16 unfinished uploads per person. [Resume or cancel](media.md#resume-or-cancel-a-file) while you still have access. Unfinished uploads expire after 24 hours of inactivity. Only the owner can attach outside a workspace. The folder picker and installed share target still have a 50 MB limit per ZIP and per shared file respectively.

A successful download says nothing about how much the model received. Large files above the 50 MB processing limit can remain available for download without a readable copy. Check the message for missing content and attach a smaller excerpt or split the source. Even within that limit, a document may supply only an excerpt and a ZIP only a listing. [Agent preparation](../../src/files.ts) limits ZIP unpacking to 200 files and 20 MiB total. See [extraction](../../src/readable/worker.ts), [reading checks](../../deploy/tests/readable.ts) and [file delivery checks](../../deploy/tests/files-chat.ts).

## Choose how a model receives voice

Open the workspace’s **Settings → Models** and search for **Voice delivery** under **Voice messages**. Members with workspace access can change it, and each workspace keeps its own choices. Each route offers three choices: **Automatic**, **Transcript only** and **Audio without transcription**.

- **Automatic** is the default when no entry is saved and follows the existing hearing and transport rules: it sends the recording only when that model has a recent successful hearing test on that server and the attachment fits the transport limits; otherwise the recipient gets the available transcript.
- **Transcript only** sends words instead of the recording: Ichor uses a completed transcript or the owner’s speech-to-text proxy, keeps the original recording in Ichor for playback and never copies, uploads or attaches the recording bytes to the receiving model, even when hearing is confirmed.
- **Audio without transcription** preserves the accompanying typed text and sends the original recording directly only when fresh hearing evidence for the actual model and server and every transport format, byte, count and aggregate limit allow it. Ichor skips speech-to-text through capture, upload, resumable upload, browser-split large audio, background transcription, retry and fallback. When direct delivery is unsupported, unverified, too large, fails during transfer or is rejected by the transport, Ichor explains why, retains the recording and message for playback and retry or a deliberate model or preference change, never silently transcribes and never sends an incomplete message. Astra and Neon are examples of routes that may hear sound, never unconditional exceptions: each needs current evidence on the actual server and a route whose limits accept the file.

Typed text and generated transcript content stay separate: when you type or use explicit **Dictation**, your words are kept as editable typed text, and cached transcript words from an earlier transcription are never shown or sent as your typed text or as an audio-mode transcript. **Dictation** still converts speech to editable text as before regardless of the route’s choice. **Automatic** and **Transcript only** may use the transcript, while **Audio without transcription** never falls back to speech-to-text.

Choices belong to the model route including its provider, so two providers offering the same model name are separate while thinking levels of one route share the choice. For example, set Claude Opus 5.6 to **Transcript only** and leave another route on **Automatic**, or set one route to **Audio without transcription**. The actual provider route that receives the message decides, including a rented or proxied server’s mapped model, quest audio, voice messages, attached audio, God starts and continuations, quest steering, answers, retries, recovery and model changes. After a model or route change Ichor reevaluates the actual recipient without discarding the recording or duplicating delivery. A completed transcript is reused without another proxy request when words are used. **Reset to Automatic** removes only that route’s entry. Other routes, role selections, presets, allowed alternatives, hearing checks and the fixed Angel stay unchanged. A saved route stays listed for reset when the current model list no longer offers it. Saving shows progress, success or the failure reason with **Try again**; reload to confirm persistence.

### Direct audio limits

A message can carry up to 10 files. Direct audio allows at most 50 MB per file and at most 8 sound attachments in one message, rejects empty files, and requires fresh successful hearing evidence for the actual model on the actual server. Evidence is stale when it is more than 30 days old, belongs to another model or server, comes from a different T3 version, or is still unknown. Maker documentation and another server’s result do not prove hearing. The route limits are:

- **antigravity** routes accept AAC, FLAC, MP3, MP4/M4A, OGG, WAV and WebM; at most 20 MB per file and 30 MB total audio per message.
- **codex** routes accept `.aac`, `.flac`, `.mp3`, `.mp4`, `.m4a`, `.ogg`, `.wav` and `.webm` with an audio type; at most 50 MB total audio per message.
- **Other ACP routes** accept only WAV and M4A (`.wav` and `.m4a`); at most 10 MB total audio per message.

### Recovery

- **Unsupported or unverified recipient:** The delivery line explains why direct audio was not sent. The message and original recording stay in Ichor for playback. In **Settings → Models → Voice delivery**, choose a route/model that supports direct audio with fresh evidence, or deliberately switch that route to **Transcript only** (or **Reset to Automatic**) and retry. A model name alone never bypasses hearing or transport limits.
- **Owner-only hearing check:** Open the model’s **Details** in the model picker. **Hears sound** requires current evidence from every eligible server shown. Only the owner can press **Try again** to request a fresh check, which can use provider quota. A refusal shows the reason and leaves the button available. When it succeeds for the server that will receive the message, retry. Check the quota page if the model is at a limit.
- **Rejected or failed transfer, too large or wrong format:** Ichor leaves the message unsent and keeps the original recording for playback; it never substitutes a transcript in this mode and never sends an incomplete message. Read the delivery line, fix the cause (choose a route whose limits and formats accept the recording, make the recording smaller, fewer files, or switch the route’s preference), then press **Try again** on the failed message or where the quest stopped. If saving the preference failed, press **Try again** in the setting; changing a route’s choice leaves other routes and presets unchanged.
- **Uncertain delivery:** Ichor reconciles a lost or ambiguous response with the same request before retrying. If delivery is still unknown, the message is marked failed with **Sound delivery is unknown. Check the T3 thread before trying again.** Open the linked T3 thread and check whether the turn arrived before pressing **Try again**. If it arrived, do not resend; if it did not, retry or deliberately change the model or preference, then send again. This preserves uncertain-delivery reconciliation and avoids duplicate delivery.
- **Transcript unavailable:** In **Transcript only** or **Automatic**, if transcription is unavailable, Ichor reports it, sends no recording and keeps the message and original recording; check the speech proxy and retry, with the message kept for recovery.

See [voice delivery](../../src/voice-delivery.ts), [project contract](../../src/types.ts), [project orders](../../src/orders/project.ts), [Models controls](../../src/web/voice-delivery-settings.tsx), [delivery routing](../../src/files.ts), [direct-sound limits](../../src/sound.ts), [hearing evidence](../../src/hearing.ts), [thread delivery](../../src/engine/threads.ts), [attachment transport](../../src/t3.ts), [delivery line](../../src/web/voice-message.tsx), [preference tests](../../deploy/tests/voice-delivery-settings.ts), [control tests](../../deploy/tests/voice-delivery-controls.ts), [settings help checks](../../deploy/tests/settings.ts), [routing tests](../../deploy/tests/voice-delivery-routing.ts), [sound tests](../../deploy/tests/sound.ts), [continuation tests](../../deploy/tests/voice-send-parity.ts) and [server hearing tests](../../deploy/tests/model-hearing.ts).

## Worker choices in Ichor and Bryta

These examples describe **Auto**. In Ichor’s workspace, open **Settings → Teach models** for [38 examples](../../src/worker-rules.ts). Use **Try it** to see the proposed assignments before opening a quest. It asks the Leader once and makes no edits.

| Model | When to choose it | Examples |
| --- | --- | --- |
| Opus, Astra or Neon | God and Leader | Turn a request into one scoped quest, define shared interfaces, assign independent files, resolve conflicting changes |
| DeepSeek V4.1 Flash | Scoped research, focused edits and tests | Trace a formatter’s callers, handle zero seconds, add regression fixtures |
| Helium | Interface implementation | Restore dialog focus, simplify the proof page, fix mobile clipping, respect reduced motion |
| Neon | Benchmarks | Measure startup, compare token use for identical reviews, track frame times, report median delivery time |
| Astra | Difficult or sensitive changes | Recover a partial deployment, fix a cross-server lock, protect owner-only answers, preserve drafts on reconnect |
| DeepSeek V4.1 Flash | Angel | Check the combined change and its proof in a separate review thread |

For a History redesign, Opus can define the data contract once. Flash writes formatting helpers, Helium owns the layout and Astra handles reconnect logic. Add a Neon benchmark when measuring performance is part of the request.

In both workspaces, the [Leader](../../src/prompts.ts) prefers OpenCode DeepSeek V4.1 Flash for [safe routine tasks](../../src/flash-work.ts) within normal multi-task quests and partitions genuinely independent small edits, test or fixture writers, text-only evidence or doc updates, and scoped read-only inspections into parallel tasks with disjoint files and single integration and compile (avoiding artificial splits, unnecessary dependencies and concurrent same-file edits). A scout can research a specific question. A builder names the exact files for a focused change, test or text-only evidence update. CLI Proxy Flash accepts text-only tool outputs. Give screenshot inspection and other media work to a capable authorized worker. Keep [sensitive paths](../../src/small.ts) and difficult changes with specialists.

Use a matching saved card when available. No reset, new card or Party model change is needed. **Try it** uses the role, title, brief, completion criteria and files to [preview each assignment](../../deploy/tests/teach-routing.ts). The everyday card is reserved for safe, God-marked small quests. A raw model name or family suggestion in a plan cannot select a worker.

At [dispatch](../../src/engine/threads.ts), the [worker selector](../../src/task-routing.ts) checks current workspace choices, permissions and server listings. An eligible quest override comes first, followed by an authorized Teach card that fits the task. For supported work, a saved Flash **Party** default keeps its exact account route and thinking level, even when another Flash route and a costlier worker are available. This also applies if the Leader’s card has since disappeared or lost permission. Each Flash route needs its own current listing on an approved worker.

Queued tasks use the choices in effect when each worker starts. Running and completed tasks keep their assignments. For unsupported work, Ichor looks for a suitable authorized worker. A genuine provider limit or overload follows the workspace’s [switching policy](#why-work-waits). If no permitted choice can run, work waits. A stand-in leaves the saved Party choice intact. Both workspaces still require a separate DeepSeek Flash Angel review.

See the [dispatch regression](../../deploy/tests/quest-task-routing.ts), [Bryta saved Flash queued dispatch](../../deploy/trials/deepseek-routing.ts), [mixed routing trial](../../deploy/trials/routine-flash.ts) and [six-task trial](../../deploy/trials/large-wish-to-live.ts).

On Agent 37, [coding model checks](../../src/rent-answers.ts) ask for a specific tool call through CLIProxy. Up to eight models are checked at once so active threads can still use the relay. A passing check confirms that route can return a tool call. Longer tasks can still run into quota or capacity limits. When a model fails to answer, [the automatic retry delay survives a restart](../../deploy/tests/rent-answers.ts). Rentals check the same model route one at a time. A provider rate limit pauses automatic checks for that route across rentals, including newly added machines, for at least 10 minutes and until the provider’s retry time. Ichor accepts a delay in seconds or an HTTP date. A full local relay only delays that machine. See [routing and tool checks](../../deploy/tests/agent-model.ts).

## Models for routines

The owner approved “Use Flash first and keep the existing fallback” for new and existing recurring wishes, **Tighten the memory** and **Learn** without a saved model. Scheduled runs and **Run now** prefer DeepSeek V4.1 Flash through CLI Proxy (`opencode/cliproxy/opencode-go/deepseek-v4.1-flash`) when the route is listed, supported, permitted and has capacity. The [routine permission checks](../../src/schedule-model.ts) apply even when neither the God nor the helper has Flash as a primary or fallback model. If it is unavailable, limited, busy, unsupported or forbidden, Ichor returns to ordinary workspace selection for the God (wishes) or helper (memory and learning). The workspace’s [fallback policy and waits](#why-work-waits) still apply. Memory and learning require an allowed, owned, non-rented server throughout.

Only the owner can [save a routine model](automation.md#save-a-model-for-a-routine). Choose **Use Flash first** and save to clear it for future runs. Editing another setting keeps the saved choice. The preference never pins a model, migrates records or authorizes new spending. Ordinary chat, workspace roles and other manual actions are unchanged. **Clear away threads** uses no model.

The saved choice is the exact provider route and optional thinking effort, not just a model name. For OpenCode DeepSeek V4.1 Flash, `opencode/cliproxy/opencode-go/deepseek-v4.1-flash`, `opencode/opencode-go/deepseek-v4.1-flash` and `opencode/cliproxyapi/opencode-go/deepseek-v4.1-flash` are separate choices, and `:high` or another listed effort stays part of the choice. Saving requires a supported route and effort, currently listed on a server; DeepSeek is supported only as Flash. Ichor rechecks the exact account and effort on an eligible server at each run.

Choosing a model grants no extra permissions and does not bypass safety restrictions or protected approvals. Routine turns do not become owner notes, cannot save files, change schedules or approve protected actions. When the saved route is unlisted, unavailable, at capacity, over its limit or not permitted, the routine waits with that reason and retries the same route; it is never silently upgraded or replaced by another model or workspace fallback.

In [Schedules](../../src/web/schedules.tsx), the default or saved choice describes future runs. In [run history](../../src/web/routine-model.tsx), **Requested** shows what the run asked for. **Pending confirmation** means the result is still unknown. Only **Confirmed** identifies the model observed running. **Not recorded** means evidence is missing. Never infer an earlier model from today’s default.

Changing or clearing a choice preserves in-flight runs, recorded attempts and historical evidence. Retries preserve the saved account and effort captured at dispatch. Ichor records a launch before submission. If acceptance is unknown, recovery checks the recorded server and thread without submitting again. Overlapping scans, concurrent dispatch, retries and restarts keep one execution per due slot, and a late observation cannot replace a finished result.

For example, an intended setup is a nightly Ichor God routine with `opencode/cliproxy/opencode-go/deepseek-v4.1-flash` saved to tidy the God’s outdated planning and to-do notes while preserving active tasks, owner-authored text, history and approvals. It is owner-authored routine text, not a built-in or automatic housekeeping feature. Routine notes are not historical quest plan files, which this example leaves untouched.

See [routine model selection](../../src/schedule-model.ts), [wishes](../../src/habits.ts), [schedules](../../src/schedules.ts), [God dispatch](../../src/god/start.ts), [care runs](../../src/care.ts), and the [provider and effort checks](../../deploy/tests/schedule-model.ts), [habit model checks](../../deploy/tests/habit-model.ts), [care model checks](../../deploy/tests/care-schedule-model.ts), [restart checks](../../deploy/tests/schedule-restart.ts), [routine form checks](../../deploy/tests/routine-form-save.ts) and [Schedules page checks](../../deploy/tests/schedules-page.ts).

## Why work waits

When one owner request has several independent edits, the [planner](../../src/engine/plan-parallel.ts) counts slots that support each requested model. A specialist can cover its own task without supporting every other model. Within a quest, equally long dependency chains give [scarcer models](../../src/engine/scarcity.ts) first choice of a slot. The [mixed-worker check](../../deploy/tests/plan-specialists.ts) covers two rounds and quota exhaustion. Actual availability can change before dispatch.

1. Check which server can perform the role. A successful worker probe does not prove that the dedicated review environment can use the same provider.
2. Check provider access for that project. When a provider reports overload, Ichor skips that model for [one minute](../../src/model-capacity.ts). Disabled access and project setup errors still require attention.
3. Check the quota page. Owners can inspect account details. Members receive a filtered summary. A usage limit lasts until its reset. All thinking levels of one model share that limit. On a failed turn, [quota detection](../../src/models.ts) ignores [unrelated retry dates](../../deploy/tests/limits.ts) in the previous reply.
4. For a model that appears unavailable, the owner can run a hearing check. Probes are worker jobs. Putting a [rented machine](../../src/rent-answers.ts) to sleep stops pending retries. After wake, [fresh answers](../../deploy/tests/rent-answers.ts) are required even on the same machine. Verify the actual role’s next attempt as well.

New workspaces start with **Go on with another**. A usage limit or overload sends work to the next eligible model. A [God keeps the request and a builder keeps unfinished work](../../deploy/trials/model-capacity.ts). If every option is busy, Ichor waits and retries. **Ask me** keeps the selected model until you choose another or it becomes available again. **Only with a rule** switches when a rule fits and keeps explicit owner choices.

[Automatic selection](../../deploy/tests/model-capacity.ts) respects explicit alternatives and server permissions, and [skips a provider with nothing left](#how-auto-chooses). For Party in **Auto** and other non-Angel roles, if you leave the alternatives empty or add only different thinking levels of the same model, Ichor can use a model from another workspace role. Listing only the exact primary keeps that role on it. An Angel uses only its own choices.

Open **Details** in the model picker. **Hears sound** requires current evidence from every eligible server shown. Opening the list reads saved evidence. Only the owner can press **Try again** to request a fresh check, which can use provider quota. A refusal shows the reason and leaves the button available. See [hearing checks](../../src/hearing.ts) and [server evidence tests](../../deploy/tests/model-hearing.ts).

See [selection and limits](../../src/models.ts), [quota privacy](../quota.md), [fallback tests](../../deploy/tests/model-fallback.ts) and [Angel provider tests](../../deploy/tests/angel-project-dispatch.ts).
