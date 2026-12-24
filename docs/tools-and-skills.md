# Tools and skills

**Settings → Instructions** holds the owner's library. Choose **This workspace** or **All workspaces** before editing
or importing. A worker reads a folder or an HTTPS Git repository for the preview. Import copies the selected files into
Ichor. The source can then disappear. A skill over 200 files or 2 MB is refused as a whole. MCP secrets belong in the
vault; use references in imported configuration. Restoring a server definition does not restore a deleted credential.

**History** lists changes and offers Undo when the entry still has that version. **Settings → Tools** and
**Settings → Skills** have the detailed workspace controls. The tool `agent_library` of the God can read and save Markdown,
skills and MCP definitions during an owner's unrestricted turn.

## Who gets what

Something is for everybody in the workspace, or for nobody, and exceptions name a bot, an agent or a project. The nearest
rule wins: agent, then bot, then project, then the default. A change counts from the next turn on.
Workspace definitions shadow shared names. Agents get the two sets of Markdown alongside repository guidance. Each
Markdown field holds up to 8 KiB. Improve keeps a separate list of up to eight distinct lessons of 180 bytes each and
leaves owner text intact. Longer procedures belong in skills, whose full text is read only when needed.

In **Settings → Tools**, choose **Defined in** to give a project its own server. It replaces the workspace server of
the same name in that project. In a conversation, **Tools and skills** shows the source, the saved setting and the
effective choice. **Reset** removes the choice for that thread.

Use **Find servers, skills and rules in your agents** to scan connected machines or a project's checkout. The worker
reads the provider files without starting their commands. **Disable** applies to Ichor sessions on that machine or in
that project. **Add** opens a draft; enter literal values and command arguments again. SSE entries cannot be imported.

## MCP servers: one way for all providers

Every turn already has one MCP server, the bridge `ichor-agent tools`. The tools of all other servers join its list, so
Claude Code, Codex, Antigravity and OpenCode need no settings of their own.

| Kind | Who calls it | Why |
|---|---|---|
| An address | The brain | Its tokens never reach a worker, one sign-in serves everybody, and a worker needs no way to it |
| A command | The bridge, beside the turn on the worker | The brain never runs work, and such a program often needs the folder of the turn |

- **Startup.** A command starts on the first call and ends with the turn. Select **Start with every session** to start
  it earlier. At session start Ichor refreshes a cached command list older than 15 minutes in the background. It waits
  for a new list after a change or after four hours. **Check again** requests a fresh list.
- **Search.** For large lists the model gets a few common tools and `t3_tool_search`. It can find a tool by name or
  purpose, read the schema and use `tool_call`. Ichor checks access again at the call.
- **Calls.** `POST /agent/tool` answers at once. For an address it gives a number, and the bridge asks for the result. For
  a command it gives the command and its values, and the bridge makes the call.
- **Names.** A model sees `server__tool`. Server names start with a lowercase letter and can contain lowercase letters,
  digits, dashes and underscores, up to 48 characters. `t3-code` is reserved. Ichor shortens long or ambiguous names
  and adds a suffix to the name the model sees.
- **Long results** are cut after 40 kB, with a note that says how much is missing.
- **HTTPS.** Blood's TLS is not audited, so the brain uses `curl`. Its settings, with tokens, go to its input and never on
  the command line. Addresses without HTTPS are only accepted on this machine, at home or inside Tailscale.
- **Older servers** with SSE are recognized by themselves. Each of their calls is a conversation of its own.

### Secrets

Write `${NAME}` or `${env:NAME}` in a header, a variable or an address to use a secret of the vault. `${NAME:-default}`
supplies a fallback. Mark private values **Secret**. When a value looks like a secret, Ichor
puts it into the vault before anything is stored. It then belongs to that server only, and no turn gets it as a variable.
A setting such as `CITY=Lisbon` stays readable. Arguments of a command cannot hold secrets, because everybody on a machine
can read them.

A secret for everybody that a server names with `${NAME}` is still a variable in every turn, like all others.

A command gets its own variables and the usual ones of the worker, but not the token of the turn or other secrets.

### Signing in

When a server asks for it, the page shows Sign in. The brain finds the place to sign in, registers Ichor as a client, uses
PKCE and gets the code at `/auth/tools`. Tokens are encrypted with the key of the vault and renewed by the brain. A server
that takes no new clients needs a client id from its own settings page, with `/auth/tools` as the address to return to.

You can also start from a sign-in card in a thread. If the browser cannot return to Ichor, paste the final address in
the dialog. **Don't ask again** hides the card. Signing out of one server leaves a shared grant in place for the
other definitions that use it.

### Interactive apps

An MCP tool may show an app below its call. The app runs in a sandbox with an opaque origin. Ichor sends it the tool
input and result over a channel tied to that document. The app can request resources and enabled app tools from its
own server. Ichor asks before a change, a message, an external link or a download (25 MB total per request).
The app can supply context for a message in the same thread and browser session. Closing the app or leaving its
page disconnects it. **Show app** starts a fresh view. Escape exits full screen.

## Skills

A skill is a folder with `SKILL.md` and up to 200 files or 2 MB. A worker fetches it from Git with its own access, and
the brain keeps the files. A worker fetches the files of each version once.

Type `$` in the composer to choose a skill for the selected provider. **Settings → Skills** also lets you include
skills in the `/` menu, alongside the provider's commands and Ichor's own commands.

Before a turn, the agent copies its skills into `<data>/skills/threads/<thread>`. That is outside of every repository, so
nothing can be committed by mistake. After the turn the copy goes.

| Provider | How it finds them |
|---|---|
| Claude Code | `--add-dir` with that folder. It reads `.claude/skills` there |
| Codex | The request `skills/extraRoots/set` of its app server, before the conversation starts |
| OpenCode | `skills.paths` in the settings file that Ichor writes for each turn |
| Antigravity | `additionalDirectories` of the session with `.agents/skills`, and a list in its instructions |

## Proposals

A bot can list servers and skills, and propose a server, a skill from Git or one of its own. The person gets a question
with a link to look at it first. Until they agree it does nothing. A bot has at most five open proposals.

## Worker tools

`run_command` runs Bash on a worker for a message from an owner. Its default wait is two minutes.
The command can keep running after that. `command_status` and `command_stop` use its id in the same thread. Ichor
keeps the output for three days after exit. Each call checks the person's current access.

A bot can give a worker an assignment of up to 8,000 characters. Workers in the same project receive recent messages
as background. `task_wait` waits for all workers or the first result for up to 30 minutes. A new message from a person
ends the wait. After an interruption, Ichor tells the model which actions have unknown results so it can check first.
