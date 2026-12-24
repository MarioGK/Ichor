# Machines at Agent 37

Ichor starts and deletes machines at [Agent 37](https://www.agent37.com/docs/llms-full.txt) by itself, only through their
API. Nothing has to be installed by hand. A person needs a key and one page: Settings, Agent 37.

1. Make a key in the dashboard of Agent 37 and save it on the page. It is encrypted like every secret.
2. Add machines: how many, how large, and what they may cost for a day and a month.
3. For private projects, name a secret of the first workspace with a token for GitHub that may read and push. Without it
   the work of a private project cannot be saved, and its machine stays asleep instead of being deleted.

The first time Agent 37 builds the image, which takes about five minutes.

## What happens

- Your own servers come first, up to the number of turns that you set. Then a turn that waits for two seconds wakes a
  sleeping machine or makes one, one step at a time.
- A machine without work saves the work of its threads and sleeps. It keeps its programs and folders and costs only its
  disk. It wakes when a thread on it goes on, or when somebody opens its files.
- Much later it is deleted, but only when all its work is somewhere else. Its threads then go on on any other server.
- "Stop everything" ends the turns and puts every machine to sleep, at the latest after a minute.

`brain/elastic.blood` decides, `brain/elastic_cloud.blood` talks to Agent 37 and `brain/elastic_page.blood` is the page.

## How work is saved

`agent/park.blood` makes one commit of everything that Git does not ignore, without touching the folder, and pushes it to
`refs/ichor/parked/<thread>` at the server of the project. That is no branch, so no check runs. The next machine starts
there and takes the commit back, so what was not committed is not committed there either. The machine stays, and the page
says why, when there is a key in a file, an ignored `.env`, a stash, another branch with commits that were not pushed, or
a folder without a project. It also stays while it has files that people attached, because those are outside of Git and
the brain keeps none. The model gets the conversation as text on the next machine, see `brain/memory.blood`. Sign-ins in
the browser of a thread stay behind.

Skills and tools with a command are fetched by own servers when there are any, so that machines can sleep. Checks of
routines never use a machine.

## The image

`web/worker/` has its two files. Agent 37 builds it as `ichor-worker` when these files change, once a day when Claude Code,
Codex or OpenCode have a new version, and once a month in any case. New machines use the old image until then, and go
back to it when machines with the new one do not connect. The first machine with an image is copied before it gets its
token, and the next ones start from that copy.

## What was measured on 2026-12-23

Machines of the type `default` with 2 CPU, 4 GB and 4 GB disk, in the United States:

| | |
|---|---|
| Create from their own image until it runs | 1.3 s, first command after another 1.1 s |
| Create from our image | 48 s for the first machine, 24 s for the second |
| Create from the copy of a machine | 2 s, once 11 s |
| From the start file until the agent is connected | 4 s |
| A command | 0.5 to 0.7 s from Brazil |
| Sleep, wake, stop, start | 1.5 s, 0.9 s, 1.3 s, 1.3 s |
| A command right after falling asleep | 11 s, because the sleep has to finish first |
| After a wake until the agent is connected | 5 s when Ichor asks for it, about 47 s by itself |
| Build of the image | 5 to 6 minutes |
| A stream with a sign of life every 15 seconds | not interrupted in 20 minutes |

- Sleep keeps running programs. Stop does not. Both keep all files. Connections are dead after a sleep.
- Their own images have Debian 12. Our agent needs glibc 2.38 or newer, so it only starts on our image with Debian 13.
- There is no systemd. `web/worker/boot.sh` runs the agent instead.
- Their automatic sleep only counts what comes in. A machine that works would fall asleep, so Ichor says every 8 minutes
  that it is needed. A brain that is gone for 30 minutes therefore costs only the disks.
- Chromium works, also with its own sandbox. Docker does not, it needs the type `vm` for 2.5 times the price.

## Prices

0.80 dollars for a CPU, 0.70 for a GB of memory and 0.08 for a GB of disk, for a month of 730 hours, counted by the
minute. A new image and its builds are free.

| Machine with 8 GB disk | Awake | Asleep |
|---|---|---|
| 2 CPU, 4 GB | 0.69 cents an hour, 5.04 dollars a month | 0.64 dollars a month |
| 4 CPU, 8 GB | 1.29 cents an hour, 9.44 dollars a month | 0.64 dollars a month |

Examples for a day with the smaller one: two hours of work cost 3 cents, two machines for eight hours 14 cents, and one
that is always awake 17 cents.

Machines that are awake may have 40 GB of memory together, which is ten small ones. This grows to 200 GB when 50 dollars
were paid in. To make a machine the balance must cover one day of it.

## What a machine is trusted with

It has its own token, which is worth nothing after it is deleted, and it gets the same secrets as every other worker.
Claude and Codex reach the accounts of the workspace through the brain with the token of the turn, so no sign-in is copied
to it. Antigravity gets its account for one turn, as on every other server. The key of Agent 37 stays in the brain.

The token for GitHub is on the disk of the machine, and every workspace that may use the machine can read it there. Give
workspaces that must not share it machines of their own.
