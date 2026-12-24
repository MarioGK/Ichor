# Ichor for other programs

Three doors lead to the same operations (`brain/api.blood`). Each call goes through `World.refusal`, as every change of a page does.

| Door | For | Signs in with |
|---|---|---|
| `/mcp` | Claude Code, Codex, ChatGPT and every other MCP client | OAuth. A page asks which level the app gets |
| `/api/<operation>` | Scripts | A token from Settings, Devices |
| `ichor` | People and scripts on any computer | `ichor login <address>`, approved in a browser |

## Apps over MCP

Settings, Other apps shows the address and the steps for each app. A sign-in lasts 30 days and can be ended there.

| Level | What it means |
|---|---|
| Read only | Reads projects, threads and models |
| Own threads | Also starts threads and goes on with them. It cannot write to threads that it did not start |
| Full access | Also writes to other threads, talks to Gods and manages projects, routines and Quests |

An app below full access changes things through the named operations. `/mcp?tools=short` offers `search_tool`, `explain_tool` and `execute_tool`. Each search page contains up to 15 tools.

**Events** use the extension `io.modelcontextprotocol/events`: `events/list`, `events/poll`, `events/stream` and `events/subscribe`. A webhook needs a public address with HTTPS, receives signed messages (Standard Webhooks), and has a lease of at most one hour. The last 1,000 events are kept in memory. Features publish these events with `World.outside_milestone`.

## JSON

- `GET /api` lists the operations with their arguments and rights.
- `POST /api/<operation>` does one. The body is JSON or a form. What only reads also answers to `GET`.
- `POST /api/do/<address>` makes any change that a page can make, such as `/api/do/settings/secrets/save`.
- On ordinary form changes, `Idempotency-Key: <id>` reuses the reply to the same request by the same session. The brain remembers the last 1,000 replies in memory. After a restart, check the outcome before retrying. For workflows, use `--key` on start and `--id` on signal to keep retry identifiers across restarts.
- Errors are `{"error": "...", "code": "refused|missing|wrong"}` with the status 403, 404 or 422.

A new operation is a struct with `@kit.Args`, a function that returns `Told`, a line in the list of its file and an arm in its match.

## The command line

With a local installation of the brain and its web files, `ichor up --demo` prints a loopback address for the read-only Harbor lights example. It uses no sign-in, database, agents or external services. The same example is available in a signed-in browser at `/p/demo/showcase`.

In an empty browser panel, **Prepare browser** checks Chromium on the worker. `ichor browser setup --thread ID` waits for the same check. On Linux the worker can unpack missing fonts and libraries from the Debian package index into its own data directory. It uses the host’s sandbox policy. `ichor browser open URL --thread ID` opens the address there. A terminal in the thread sets `BROWSER` unless the user already chose one.

In **Settings → Devices**, the installation owner can sign out everywhere and cancel unused device and app codes. Password changes belong to TerraScale. Make sure you can sign back in before ending all sessions.

The Linux and Apple silicon Mac releases include `ichor` and `install/ichor.sh`. The client uses `curl` to contact the brain. Scripts can request `--json` on data commands. Exit status 0 means success, 1 means failure and 2 means a person has to act.

`ichor god list` finds the workspace God. `ichor quest list` shows Quests, newest first. Existing scripts can still use `ichor bot` and `ichor mission`. JSON fields and MCP operation names stay the same.

```sh
ichor login https://ichor.example.com
id=$(ichor thread start my-project "Find why the tests are slow")
ichor thread send "$id" "Now fix it" --wait
printf %s "$TOKEN" | ichor secret set GITHUB_TOKEN
```

`ICHOR_URL` and `ICHOR_API_TOKEN` go before the file with the sign-in. Shells and turns of a thread have `ICHOR_THREAD` and `ICHOR_FOLDER`.

Settings, Installation checks and `ichor doctor` show expired records and offer cleanup. `ichor ledger quarantined` lists interrupted operations. After checking an outcome, `ichor ledger resolve <id> --outcome succeeded --reason "..."` proposes the result and exits with status 2. Confirm it in Settings, Installation checks. The operation stays unconfirmed until then. Recording the result never repeats the operation.

The optional speech proxy check uses the workspace secrets `ICHOR_STT_PROXY_URL` (an HTTP or HTTPS origin) and `ICHOR_STT_PROXY_TOKEN`. Settings, Installation checks and `ichor voice test-proxy --json` ask an available worker to read `/health`. The check sends no audio or key. It reports reachability, not transcription quality.

The workspace default theme is in Settings, Appearance. `ichor theme set` accepts the id of a theme of Ichor, such as `ocean`. `ichor theme clear` removes the default. Projects can link related repositories in Edit project or with `ichor repo attach`. Detaching keeps the related project and its threads.

`ichor share create --thread <id>` prints a URL that anyone can read until it expires. `ichor share list` omits the secret URL. Revoking the share in Settings, Shared links or with `ichor share revoke <id>` ends access.

## Reports about Ichor

An agent can file a report about Ichor itself with `report_problem`. The card previews the report and optionally the redacted conversation. The default is the current turn; `turns` may request up to 80. Messages arriving after the card appeared are excluded. Conversation text is capped at 16 KB. Automatic reports contain only the category, subject and model. Reports stay in Ichor, under Settings, Reports, for the owner.
