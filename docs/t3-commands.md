# Adding a T3 thread operation

Use the [Ichor entry points](../src/t3.ts) for application work. They select the worker and enforce ownership, access, delivery and recovery rules. The [command adapter](../src/t3-commands.ts) handles the worker CLI. It receives Ichor’s existing transport and login-shell JSON reader. Its methods have fixed scripts, quoted variables, stdin for messages and individual deadlines.

| Ichor operation | Worker command | Evidence |
| --- | --- | --- |
| Inventory | `thread list` | All rows must decode. A failed read cannot prove an empty project. |
| Status and transcripts | `thread show` | Reject conflicting thread IDs and stale handoff copies. Writer checks still require exact IDs and fresh evidence. |
| Configuration | `thread configure` | Read back the actual provider, model and options after a change. |
| Launch and follow-up | `thread start`, `thread send` | Keep the distinction between a run, a queued message and an answer to a pending question. Retry checks queued message counts as well as run count to avoid duplicate sends on busy threads, and clears cached hear state after lost, invalid, unreadable or retryable send replies. A lost receipt cannot authorize a repair. |
| Hide and restore | `thread settle`, `thread unsettle` | Check the returned thread ID and target state together. Older workers can acknowledge by exit status or plain text. Unsupported commands on stdout are still recognized when stderr contains login-shell warnings (unless stdout carries JSON thread data). |

Check `t3 thread --help` and the individual command’s help before adding a method. The optional `threadCapabilities(server)` reports advertised commands on an enabled worker. Concurrent callers share one outstanding help request. Unknown support returns `undefined`. A listing grants no permission. Normal work skips help probes, and an unsupported command never triggers an automatic replay through another transport.

Add the command name to the typed list, a method with a fixed invocation and a decoder, then call it from the appropriate guarded Ichor entry point. Keep new data out of public views unless its access rules are explicit. Keep attachment uploads and exact-run interruption on their existing scoped MCP paths.

Exercise the new method with an isolated worker in [the regression](../deploy/tests/t3-commands.ts). Include both current and older replies, a conflicting identity, interrupted delivery and a missing command. Run `bun deploy/tests/t3-commands.ts` and [the relevant recovery checks](product/recovery.md#worker-launch-recovery). Only synchronous batches of identical routine status polls on an owned worker share a direct lookup. Fresh reads, capture windows and mutations stay independent.
