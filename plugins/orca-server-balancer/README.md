# Server Balancer, a plugin for Orca

A page inside [Orca](https://github.com/stablyai/orca) that shows how busy your servers are and how much agent quota is
left. It also starts new threads on the server with the most room. What comes next is in [PLAN.md](PLAN.md).

- **Servers:** free memory, CPU load, running agents and how many more threads fit, for every paired Orca server.
- **Quota:** what Orca knows about your accounts, with the reset time and whether you use it faster or slower than evenly.
- **New thread:** picks the server with the most room that has the project and the agent. You can also choose the server.

Open it from the status bar at the bottom of Orca, or with "Open servers and quota" in the command palette. The same page is
in the right sidebar, under the gauge icon.

## Install

You need the Orca desktop app 1.4.300 or later. It is tested on Linux with 1.4.319, and not yet on macOS.

Pair each server first, in Settings under Remote Orca Servers. A project shows up when it is added to at least one server. The
same project on several servers is recognized by its Git remote. A project whose folder no longer exists on a server is left out
there, and the page says so.

```sh
git clone https://github.com/MarioGK/Ichor
orca-ide plugin system on
orca-ide plugin dev load Ichor/plugins/orca-server-balancer
```

The last command lists what the plugin may do and prints the same command with `--approve` to run it. The plugin runs with
your user account, because it calls the `orca-ide` command to reach your servers. To update, run `git pull`: Orca reloads the
plugin by itself.

## How it picks a server

Room is the smaller of these two, rounded down:

- free memory, minus 4 GB to keep free, divided by 2 GB per thread
- processor cores that are not busy

Both memory numbers are in the plugin's settings, with a list of servers to skip. A thread that just started counts for three
minutes, because the server's numbers do not show it yet. "Most quota" picks Claude or Codex, whichever has more left in its
tightest limit.

## Limits

- Orca's own New Workspace window is not balanced. Plugins cannot change which server it uses.
- A thread stays on the server where it started.
- It works while the Orca desktop app is open. Threads keep running on their servers after you close it.
- Quota is for the accounts on the computer that shows the page. Orca does not give a server's quota to other computers.
