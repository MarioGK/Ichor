# One bot for each workspace, and quests

Decided by the owner on 2026-12-24, in answers to questions. Where another document says something else, this page counts.

## The idea

| Thing | What it is |
|---|---|
| Workspace | One project of the owner, such as Bryta or TerraScale. It has one or more repositories, and exactly one bot |
| Bot | The only entry point. The owner talks to it and to nobody else in the workspace |
| Quest | Something that the owner asked for. It is done when it is delivered: built, tested, checked and ready for production |
| Task | A part of a quest. The bot decides the tasks and what proves each of them |
| Agent | Works for the bot. A small lasting team with roles, and temporary ones when a task needs them. The bot decides |
| Thread | Where an agent does the work. Nobody has to look at it |

## What the owner sees

- **The menu** is a list of workspaces with their pictures, like the chats of a messenger. A dot says that work is running, amber that the bot
  asks something. Below it only search and Settings. There is no list of threads, bots or projects, and no button for a new thread or a new bot.
- **A click on a workspace** opens its one endless chat with the bot. There is only this one. The bot keeps topics apart and remembers what matters,
  and long conversations are made shorter by themselves without losing what counts.
- **Each quest is one live card in the chat**: the goal, how many tasks are done, which agents work right now, and at the end the result with its
  proof. A click opens the details: the tasks, the checks, the changes, and there, one step further, the threads. In a thread the owner only reads.
- **Repositories, team, memory, routines and files of the bot** are in the settings of the workspace.
- No workspace is special. The first one, "Main", goes away when it is empty.

## Rooms, for several people

The owner likes the rooms and wants them for working together with other people ("multiplayer, multi user").

- A room is a chat with several people and one or more bots, also bots of different workspaces. Rooms stand in the menu below the workspaces.
- The owner invites people with a link or by email address. Each one signs in, has an own name and picture, and sees only the rooms and workspaces that
  he or she was let into. A person in a room sees the room, not the workspace behind the bot.
- Everybody sees live who is there, who is typing and what the bots do. `@name` calls a person or a bot, and calls a person also by notification.
- What somebody asks a bot in a room becomes a quest in the workspace of that bot, with the name of who asked. Its card is in the room and in the chat
  of the workspace. Rules for pushing and the "go" for a plan belong to the owner of the workspace, not to guests.

## Quests

1. The owner writes to the bot. Several wishes in one message become several quests. A question or a small talk is no quest.
2. Normal work starts at once. For large work the bot shows a short plan in the card first and waits for "go". Large is what changes much, is hard
   to take back, costs a lot, or can be understood in different ways.
3. The bot cuts the quest into tasks, says for each one when it is done and how that is tested, and what has to wait for what. Everything that does
   not have to wait runs **at the same time**, each task in an own agent, thread and worktree, spread over the servers, up to what the servers and the
   limits of the accounts allow. Several quests run at the same time too. The bot goes on talking while they run.
4. The bot picks the model for each task, see "Models", and another provider when a limit is reached.
5. Each task gets a check by another agent that did not write the work, with evidence: tests that ran, output, pictures. What fails goes back with the
   reason. The bot tries another way before it asks the owner.
6. When the tasks are together, the whole is tested again on the newest main branch, against what the owner asked for and not only task by task.
7. Then the code goes to the main branch, by the rule of the repository: **push alone** or **ask me first**. A project that deploys itself is watched
   until the new version runs.
8. Only then the quest is **done**. "Done" always means: it does what was asked, its tests and checks passed on what is on the main branch, and it is
   ready for production. Until then it is running, waits for the owner, or failed with a reason. Nobody can set it to done by hand, a bot neither.
9. The owner can write to the bot about a running quest at any time, change it, pause it or stop it.

Rule for pushing at the start: `bryta`, `terrascale` and `ts-orchestrator` push alone. New repositories ask first.

## Models

The owner chooses only one model: that of the bot. For everything else there is one text in the settings of the workspace, "Which model for what", in own
words, for example: "Neon for benchmarks. Astra for code. Opus for orchestration." The bot follows it when it gives work to agents, and says in the card
which model works. The owner can also just tell the bot, and the bot changes the text itself and says what it changed. An empty text means the bot
decides. No other page, card, agent or task has a choice of a model.

## The bot takes care of itself

Skills, MCP servers and instructions live in Noe and nowhere else: for all workspaces or for one, with a history, and every agent on every server gets them.
No repository is needed for them. Two routines come with every bot, each with its time, a switch and "run now":

- **Tidy up**, like the one of Orca: every night the bot goes through its memory, joins what is double, drops what is old, corrects what is wrong, and
  keeps the index short.
- **Improve**: the bot looks at what happened since the last time: what the owner corrected, what a check sent back, what took several tries, what it did
  again and again. From that it makes or changes skills, instructions, its team and the text about models. It tries a new skill on a real past case
  before it keeps it. It never waits for a yes, but each change is a small entry in the chat of what and why, with a click to take it back.
- Neither runs when nothing happened, and neither sends a notification.

## More decisions

- **Bots write to each other** freely, across workspaces, with questions and with work. Both chats show it as one small line that opens. Work that
  another bot asked for becomes a quest there. Two bots never go on in circles: after a few rounds without a result they stop and say so.
- **Notifications**: a quest is done, something failed, or the bot asks. Nothing in between.
- **Pictures**: Noe finds logos and icons in the repositories of a workspace, takes the best one for the workspace and its bot, and shows the others to
  choose from. Without one it takes the picture of the GitHub organization, and then letters. Each repository shows its own.
- **Removed**: the list of threads with pins, snoozing, tags, groups, order by hand and bulk actions; split view; side chats; new threads and new bots
  by hand; the workspace Main. **Kept**: search in everything, history, rooms for several people, copies of a bot.
