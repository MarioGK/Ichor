# Plan: balance Orca threads across servers

The goal is to find out whether an Orca plugin can replace building a separate app for running agents on several servers.

## 1. Servers, quota and balanced threads (done in 0.1.0)

- One page with every paired server and the quota Orca already collects.
- New threads go to the server with the most room, or to one you choose.
- Several starts in a row spread out.

Use it for real work before going further. These questions decide whether the next steps are worth it:

- Do you start threads from this page, or do you keep using Orca's own window?
- Is the room estimate right for your projects, or do servers slow down before they are "full"?
- Do you ever run out of room on your own servers? If not, step 2 adds nothing.

## 2. Test one Agent37 sandbox (needs approval, costs a few cents)

Run an Orca server in one sandbox, pair it, start two threads, put it to sleep and wake it.

- Both threads must continue after waking.
- The pairing must still work after waking.
- A sleeping sandbox must stay asleep while Orca tries to reconnect (`auto_wake: false`).

Stop here if any of these fails.

## 3. Sandboxes as overflow

- Order: your own servers, a running sandbox with room, a sleeping one, then a new one.
- Put a sandbox to sleep after 10 idle minutes. Delete it after 24 hours, only when all its work is pushed.
- Check a monthly budget before every start.
- Send a small command to busy sandboxes, because Agent37 does not count running work as activity.
- Show sandboxes and this month's cost on the page.

## 4. Keep scaling while the desktop app is closed

Plugins only run inside the desktop app. The scaling part is then a small program that runs on an always-on server, and the
plugin shows what it does. This is not needed if Orca starts running plugins on its servers first
([stablyai/orca#54680](https://github.com/stablyai/orca/pull/54680)).

## Waiting for Orca

- Showing extra accounts in Orca's own usage popover: [#48465](https://github.com/stablyai/orca/issues/48465).
- Putting a workspace to sleep from the command line: [#69140](https://github.com/stablyai/orca/pull/69140).
