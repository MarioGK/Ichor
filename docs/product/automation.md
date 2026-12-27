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
| Clear away threads | Every six hours by default, settle completed Ichor work and remove safe work folders. Unsaved work remains for inspection. [Cleanup](../../src/threads.ts) protects parked threads and pending worker launches even before a thread ID is known. See the [recovery test](../../deploy/tests/worker-recovery-outage.ts). |

Missing built-ins start paused. Saved schedules keep their current settings. **Run now** works while paused. [Chat requests](../../src/god/schedule-request.ts) must indicate the relevant action. If chat leaves the schedule unchanged, edit it directly on this page. See [schedule tests](../../deploy/tests/schedules.ts). In [Schedules](../../src/web/schedules.tsx), **All** puts open care proposals before built-in schedules so you can review them before commissioning the same maintenance manually. The global [automation pause](operations.md) also affects schedules.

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
