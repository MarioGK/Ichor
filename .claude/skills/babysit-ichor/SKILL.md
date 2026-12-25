---
name: babysit-ichor
description: Change Ichor through Ichor itself, and stay until the change is live. Use when somebody asks for a change, a fix or a feature of Ichor (ichor.mariogk.com, the repository MarioGK/Ichor), or says "babysit ichor". The wish goes to Ichor's own God, and this thread watches the quest, answers questions, repairs what gets stuck and checks the result on beta.
---

# Babysit Ichor

Ichor edits itself: its God takes the wish, a Leader plans, a Party builds, an Angel tests, and the commit goes to `main` and live on `beta`. You do not edit its files. You write the wish, watch, help, and check the end.

Commands: `bun ~/Projects/Ichor/deploy/ichor.ts` (below: `ichor`). It needs `~/.config/ichor-app/key`. `ichor help` lists everything.

## 1. Send the wish

1. `ichor state` shows whether Ichor answers and which quests of the workspace `Ichor` already run. When one is about the same thing, use `ichor add Q "..."` instead of a new wish.
2. Write the user's own words first, then what you know that helps: where it shows, how to see that it works. Do not write a solution unless the user asked for one.
   `ichor say Ichor - <<'EOF' ... EOF` prints the quest that it became.

When Ichor itself is down, it cannot repair itself. Then, and only then, edit the repository in this thread, run `bun run check`, and use `bun run ship "what changed"`.

## 2. Watch until it is delivered

`ichor watch Q` prints every change in plain words (add `--details` to include raw reasons). Run it in the background when it takes long. It ends with 0 when the quest is delivered and with 3 when it waits for somebody:

| State | What to do |
|---|---|
| `asking` | Compare the plan with what the user wanted. It fits: `ichor go Q`. Something is wrong: `ichor change Q "..."`. A decision about the product, money or deleting data that the user did not make: ask the user |
| `push?` | Only when the workspace is set to ask first. A quest of Ichor goes live by itself after the Angel. Read the evidence in `ichor quest Q`. It proves the wish: `ichor push Q`. Else `ichor add Q "what is missing"` |
| `stuck` | Read `why`, the tasks and the links to their threads in `ichor quest Q`, and look at the thread that failed. Then `ichor add Q "what to do differently"` and `ichor again Q`. After two tries with the same reason tell the user what is wrong |
| `paused`, `stopped` | Somebody did that on purpose. Ask before you go on |

Then watch again.

## 3. Check it live

1. `ichor live COMMIT` waits until the delivered commit runs on beta. A version that does not start is taken back by itself: look at `ssh beta /usr/local/bin/container logs ichor-app`, and send the reason to the God as a new wish.
2. Try what was asked, on `https://ichor.mariogk.com` or with the API, the way the user would. "The tests passed" is not enough.
3. It does not work: a new wish with exactly what you did and saw. Back to step 2. When something important broke for everybody, first `git revert` the commit and ship that.

You are finished only when the quest is delivered, its commit is live, and you saw the change work. Tell the user in two or three lines what is different now, with the commit.
