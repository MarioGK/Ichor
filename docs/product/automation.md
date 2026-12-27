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

Open a file, inspect history and save against its current revision. If another editor saved first, reload and reconcile both edits before saving. Keep credentials out of these files. Review proposed skills in **Skills**. A change under `skills/` requires owner acceptance before distribution. Acceptance immediately queues distribution to eligible servers. A busy server keeps the request until its current operation finishes. Check which servers received it in Skills. See [dispatch](../../src/skill-dispatch.ts) and [sync tests](../../deploy/tests/skills.ts).

In [Skills](../../src/web/skills.tsx), the dots follow the same server order for every skill. [Hover, focus or tap a dot](../../deploy/tests/skills-page.ts) for the server name, skill status and any reason or maintainer. A sleeping, starting, off or offline server stays quiet. [Scan errors](../../deploy/tests/skills-away.ts) still appear above the list. If an unavailable server leaves some copies unchecked, the group with no reported problems reads **No known differences**. Fully checked matches read **Same everywhere**.

See [routine dispatch](../../src/habits.ts), [schedules](../../src/schedules.ts), [learning inputs](../../src/lessons.ts), [local Git](../../src/home/local.ts), [skill distribution](../../src/skills.ts) and [routine tests](../../deploy/tests/habits.ts).
