# Routines, memory, files and skills

[Handbook](README.md) · [Access](access.md)

## Schedule a wish

Open **Schedules** as the owner or follow **Routines and care** from a workspace. Select **New routine** to open the dialog. Choose the God, enter the recurring wish, set local time and time zone, then check the next run. For example, schedule “Tell me which quests have waited overnight” for the start of your day. The wish reaches that God through the usual conversation path.

Check the last run, next run and skipped or waiting reason before using **Run now**. Turning off a routine prevents future dispatch. Review **Take back** for earlier work. A scheduled occurrence has a stable message ID so a restart can recognize a sent wish. The catch-up window is one hour. Check for skipped occurrences after longer interruptions.

## Follow up on a quest

In the owner’s [to-do list](conversation.md#picking-up-to-dos), **After a quest** wakes the God when the selected quest goes live. An item tracking work on that quest closes on delivery. Stopping the quest or losing its record prompts a follow-up. Repeated scans and restarts reuse the same wake.

Only the linked quest in this workspace counts, even when another workspace also has Q1. A link to another workspace or an outdated delivery or stop record cannot trigger a wake. If an item stays open with a broken link, edit it and select the intended quest in this workspace or set a time. See [wake handling](../../src/todos.ts) and [workspace and restart checks](../../deploy/tests/project-todo-wakes.ts).

## Built-in work

| Schedule | Purpose |
| --- | --- |
| Tighten the memory | Nightly maintenance keeps useful context compact. Inspect saved memory in workspace settings. |
| Learn | Nightly review considers corrections, recurring requests, failed checks, reversals and Angel findings. Inspect proposals before accepting changes. |
| Clear away threads | Every six hours by default, settle finished Ichor work after it has been quiet for 30 minutes, and remove work folders only when their work is safely on origin. [Cleanup](../../src/threads.ts) and its [safety rules](../../src/thread-safety.ts) protect parked work, pending worker starts and personal threads. |

**Clear away threads** is the existing built-in cleanup schedule. Its six-hour interval is only the factory default: the owner can enable, pause or set a saved interval such as every 30 minutes. A saved interval and enabled or paused state survive initialization, updates and restarts without creating a second routine or dispatching before the saved next run. Each pass rechecks eligibility immediately before acting, and repeated passes count a settled thread once instead of clearing it twice. It settles ended Ichor threads after they have been created and unchanged for at least 30 minutes, including completed, saved task threads of an open quest when no active task or agent still needs them. It leaves alone pending worker starts, uncertain launches, active agents, parked tasks, unsaved or unpushed work, recoverable work, unfinished quest cleanup, the God’s present thread, threads protected by **Take back**, and personal threads. An unavailable worker or unreadable branch leaves its threads untouched and is reconsidered on a later pass.

Settling moves a finished thread out of the way in T3 Code; its work folder and saved work stay. Ichor writes down each thread before asking the server to settle it, so an interrupted run or an unanswered server is confirmed and counted once later; if the answer remains unknown, it stays pending and **Take back** asks to try again later. **Take back** brings settled threads back and keeps them protected from later passes. Removing a work folder happens only when its work is safely saved on origin; **Take back** cannot restore a removed folder. Automatic cleanup is separate from the owner’s explicit controls: **Run now** works while the schedule is paused, **Settle them too** and its days threshold optionally settle quiet personal threads on that server without touching their folders, and **Take back** reverses settled threads per run, except removed folders. See the [recovery](../../deploy/tests/thread-recovery.ts) and [restart](../../deploy/tests/thread-restart.ts) checks.

Missing built-ins start paused. Saved schedules keep their current settings. **Run now** works while paused. [Chat requests](../../src/god/schedule-request.ts) must indicate the relevant action. If chat leaves the schedule unchanged, edit it directly on this page. See [schedule tests](../../deploy/tests/schedules.ts). In [Schedules](../../src/web/schedules.tsx), **All** puts open care proposals before built-in schedules so you can review them before commissioning the same maintenance manually. The global [automation pause](operations.md) also affects schedules.

## Save a model for a routine

Only the owner can save, change or clear a model for a recurring wish, **Tighten the memory** or **Learn**. The choice belongs to that routine and is independent of the God’s chat model, other role models and workspace fallback lists; changing chat defaults does not change it. Clearing the choice returns later runs to the routine’s ordinary default behavior, and editing another setting keeps a saved choice. **Clear away threads** is deterministic, uses no model and accepts no model choice.

The saved choice is the exact provider route and optional thinking effort, not just a model name. For OpenCode DeepSeek V4.1 Flash, `opencode/cliproxy/opencode-go/deepseek-v4.1-flash`, `opencode/opencode-go/deepseek-v4.1-flash` and `opencode/cliproxyapi/opencode-go/deepseek-v4.1-flash` are separate accounts and choices; a saved `:high` effort stays `:high`. Saving requires a supported route and effort, currently listed on a server; DeepSeek is supported only as Flash. **Tighten the memory** and **Learn** still run only on an own, non-rented server allowed for the workspace. Editing another setting keeps a saved choice even while its provider is temporarily unavailable.

Choosing a model grants no additional permissions and does not bypass safety restrictions or protected approvals. Routine turns keep their existing limits: they do not become owner notes, cannot save files, change schedules or approve protected actions. At each run Ichor rechecks the chosen route, server permissions and capacity. If the route is unlisted, unavailable, busy, over its limit or no longer permitted, the routine waits with that reason and retries the same route; it is never silently upgraded, substituted or sent to workspace fallback. A routine without a saved choice keeps its existing behavior.

A dispatch records a snapshot of the chosen route. **Run now** uses the routine’s saved choice, while retries and recovery reuse the recorded snapshot even if chat defaults or the routine’s choice change or are cleared. Ichor records an unconfirmed launch before submission and later looks up that exact server, thread, model and effort instead of starting again; overlapping scans, concurrent dispatch, retries and restarts keep one execution per due slot. A late observation cannot replace a finished result. When delivery or the server’s answer is unknown, the routine stays waiting until it can be confirmed.

For example, an intended setup is a nightly Ichor God routine with `opencode/cliproxy/opencode-go/deepseek-v4.1-flash` saved to tidy the God’s outdated planning and to-do notes. The housekeeping instructions are ordinary owner-authored routine text, not a built-in routine, and are not turned on automatically. They should preserve active tasks, owner-authored text, history and approvals. Routine notes are not historical quest plan files, and this example leaves those files untouched.

See the [saved routine model](../../src/schedule-model.ts), [model picker and invocation details](../../src/web/routine-model.tsx), [wishes](../../src/habits.ts), [schedules](../../src/schedules.ts), [God dispatch](../../src/god/start.ts), [care runs](../../src/care.ts), and the [provider and effort checks](../../deploy/tests/schedule-model.ts), [habit model checks](../../deploy/tests/habit-model.ts), [care model checks](../../deploy/tests/care-schedule-model.ts) and [routine form checks](../../deploy/tests/routine-form-save.ts).

In **Schedules**, **New routine**, routine editing, and **Change time** for **Tighten the memory** and **Learn** expose the shared model picker with **Ordinary default** shown explicitly. Distinct OpenCode Go Flash account routes and listed optional efforts stay separate. Changing a choice sends the exact route string; clearing sends `null`; unchanged or unrelated saves omit it. Saved choices appear separately from each invocation’s requested snapshot and confirmed model (`routineUsedModel` for habit notes and `run.model` for care runs), while pending runs say **Pending confirmation** and older runs without evidence say **Not recorded**. Habit rows group recent runs per workspace and routine with **Manual** markers, outcome links and any active wait notice matched through `godWait.notes` and `godWait.notice`. Refused saves keep the draft and show recovery guidance without encouraging duplicate submissions. **Clear away threads** stays free of model controls and model labels.

## Which instructions apply

The owner’s **God’s folder** keeps shared instructions, skills and saved plans in Git. **Local files** opens a separate private Git repository under `$ICHOR_HOME/gods/<project-id>`. A local `INSTRUCTIONS.md` overrides shared workspace instructions on owner turns. Member turns have a separate context. This folder is distinct from the project checkout where builders change product code.

Open a file, inspect history and save against its current revision. If another editor saved first, reload and reconcile both edits before saving. Keep credentials out of these files. Review proposed skills in **Skills**. A proposed change under `skills/` waits for owner acceptance. Saving a matching `SKILL.md` yourself accepts that revision when all accompanying files still match the previous acceptance or there are none. A waiting edit leaves the last accepted version in use. See [owner saves](../../src/orders/home.ts) and [sync tests](../../deploy/tests/skills.ts).

### Skills on every worker

Every accepted shared skill syncs to all owned servers and Agent 37 workers. Earlier **Own servers only** choices no longer limit distribution. No new acceptance is needed. **Take into the library** also accepts the selected copy for all workers. Review skills for private details before accepting or saving them. [Local files](../../src/home/local.ts), workspace instructions and detected secrets stay out of skill delivery. Workspace membership and [worker placement](fleet.md#rented-machines) are unchanged.

Removing a skill from the shared library withdraws intact managed copies. Local edits, foreign copies and externally locked skills stay in place. Inspect the server dot for a difference or maintainer.

[Acceptance queues delivery](../../src/skill-dispatch.ts) even during another check. New and waking workers reconcile during setup. After restart Ichor checks awake workers once they report online and the library is ready. If a skill changes or is withdrawn before a retry or transport fallback, Ichor stops the stale delivery. [Reconnect](../../deploy/tests/skill-reconnect.ts) retries the latest accepted version automatically. The [receiver](../../src/skill-bring.ts) checks interrupted installs before replacing files. See [interruption checks](../../deploy/tests/skill-interruption.ts).

Check the server dot in **Skills** for the verified disk copy. Codex and OpenCode can discover `~/.agents/skills` when they start. Claude and Gemini have links to that same copy. The [rental regression](../../deploy/tests/skill-rental-sync.ts) checks [delivery](../../src/skills.ts) and runs the [client probe](../../deploy/skill-discovery.ts) against the delivered files. Run `bun deploy/skill-discovery.ts` on an already awake worker for an isolated discovery check without a model call. An unavailable client remains unverified.

In [Skills](../../src/web/skills.tsx), the dots follow the same server order for every skill. [Hover, focus or tap a dot](../../deploy/tests/skills-page.ts) for the server name, skill status and any reason or maintainer. A sleeping, starting, off or offline server stays quiet. [Scan errors](../../deploy/tests/skills-away.ts) still appear above the list. If an unavailable server leaves some copies unchecked, the group with no reported problems reads **No known differences**. Fully checked matches read **Same everywhere**.

See [routine dispatch](../../src/habits.ts), [schedules](../../src/schedules.ts), [learning inputs](../../src/lessons.ts), [local Git](../../src/home/local.ts), [skill distribution](../../src/skills.ts) and [routine tests](../../deploy/tests/habits.ts).
