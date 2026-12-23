# Tools and skills

MCP servers are at Settings, Tools. Skills are at Settings, Skills. Both belong to a workspace, and nothing has to be set
up on a worker.

## Who gets what

Something is for everybody in the workspace, or for nobody, and exceptions name a bot, an agent or a project. The nearest
rule wins: agent, then bot, then project, then the default. A change counts from the next turn on.

## MCP servers: one way for all providers

Every turn already has one MCP server, the bridge `noe-agent tools`. The tools of all other servers join its list, so
Claude Code, Codex, Antigravity and OpenCode need no settings of their own.

| Kind | Who calls it | Why |
|---|---|---|
| An address | The brain | Its tokens never reach a worker, one sign-in serves everybody, and a worker needs no way to it |
| A command | The bridge, beside the turn on the worker | The brain never runs work, and such a program often needs the folder of the turn |

- **Speed.** The list of tools comes from the brain, which reads it when a server is added, on Test and once a day. So a
  turn starts without waiting for a server, and a program starts only when a model calls it. It ends with the turn.
- **Calls.** `POST /agent/tool` answers at once. For an address it gives a number, and the bridge asks for the result. For
  a command it gives the command and its values, and the bridge makes the call.
- **Names.** A model sees `server__tool`. Names of servers are unique and have no `_`, and tools of Noe have no `__`, so
  names never meet. A name that is too long or has other characters is cut and gets a mark.
- **Long results** are cut after 40 kB, with a note that says how much is missing.
- **HTTPS.** Blood's TLS is not audited, so the brain uses `curl`. Its settings, with tokens, go to its input and never on
  the command line. Addresses without HTTPS are only accepted on this machine, at home or inside Tailscale.
- **Older servers** with SSE are recognized by themselves. Each of their calls is a conversation of its own.

### Secrets

Write `${NAME}` in a header, a variable or an address to use a secret of the vault. When a value looks like a secret, Noe
puts it into the vault before anything is stored. It then belongs to that server only, and no turn gets it as a variable.
A setting such as `CITY=Lisbon` stays readable. Arguments of a command cannot hold secrets, because everybody on a machine
can read them.

A secret for everybody that a server names with `${NAME}` is still a variable in every turn, like all others.

A command gets its own variables and the usual ones of the worker, but not the token of the turn or other secrets.

### Signing in

When a server asks for it, the page shows Sign in. The brain finds the place to sign in, registers Noe as a client, uses
PKCE and gets the code at `/auth/tools`. Tokens are encrypted with the key of the vault and renewed by the brain. A server
that takes no new clients needs a client id from its own settings page, with `/auth/tools` as the address to return to.

## Skills

A skill is a folder with `SKILL.md` and up to 200 files or 2 MB. A worker fetches it from Git with its own access, and
the brain keeps the files. A worker fetches the files of each version once.

Before a turn, the agent copies its skills into `<data>/skills/threads/<thread>`. That is outside of every repository, so
nothing can be committed by mistake. After the turn the copy goes.

| Provider | How it finds them |
|---|---|
| Claude Code | `--add-dir` with that folder. It reads `.claude/skills` there |
| Codex | The request `skills/extraRoots/set` of its app server, before the conversation starts |
| OpenCode | `skills.paths` in the settings file that Noe writes for each turn |
| Antigravity | `additionalDirectories` of the session with `.agents/skills`, and a list in its instructions |

## Proposals

A bot can list servers and skills, and propose a server, a skill from Git or one of its own. The person gets a question
with a link to look at it first. Until they agree it does nothing. A bot has at most five open proposals.
