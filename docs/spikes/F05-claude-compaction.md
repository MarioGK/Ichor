# F05 — Claude CLI compaction equivalence

- **Packet:** F05 (gates K03, plan §14.2 "Claude compaction bridge")
- **Date:** 2026-12-18
- **Inputs:** plan §12 and §14; `t3code/apps/server/src/orchestration-v2/Adapters/claudePreparedCompaction.ts` and its caller in `ClaudeAdapter.ts` (prepare ≈ L17020–17075, apply ≈ L17120–17200); `CodeAlta/src/CodeAlta.Agent.Claude/` (launcher, session, transcript reader).
- **Method:** the local CLI was inspected with `--version`, `--help` and a string scan of its binary. No model was called and no Claude config was changed. The reader functions of `claudePreparedCompaction.ts` were ported to a throwaway Python script that computed every expected value in the seed fixtures. The script is not committed.

## 1. Verdict

**Feasible, conditionally.** The reader-side logic can be ported as-is: cut point, unused-copy check, detach, parallel splice, settled cursor and UUID re-chain are pure functions over the transcript. The seed fixtures pin their behaviour. Two parts are **not yet proven** because doing so needs a paid run:

1. That the CLI fork path (`--resume … --fork-session --resume-session-at`) writes the same copy as the SDK's `forkSession({ upToMessageId, title })`, which is what t3code uses.
2. The real shape of rows written on resume (task notification, synthetic stop, `custom-title`) for the pinned CLI version.

Until one live capture per listed CLI version passes the replay suite, the supported-version matrix (R0) stays **empty**. Every version therefore takes the blocking native `/compact`, which is the safe default of plan §14.2 item 8.

**Recommended K03 path (Option A, §4):** Noe writes the fork itself as a zero-LLM file operation, with `backgroundTaskId` stripped in the same write. It then runs `claude -p --resume=<copy> --input-format stream-json --output-format stream-json` and sends `/compact`. This path does not depend on the undocumented `--resume-session-at`, and it keeps t3code's order: detach first, compact after.

## 2. CLI inspection (no LLM calls)

| Item | Finding |
|---|---|
| `claude --version` | `2.1.352 (Claude Code)`. A Nix wrapper resolves through mise to `~/.local/share/mise/installs/claude/2.1.352/claude`, a 320 MB single binary. |
| CodeAlta pin | `ClaudeCodePinnedCli.Version = "2.1.347"`: **≠ installed**. CodeAlta warns about the mismatch and does not block on it. Noe must block. |
| `--resume [value]` / `-r` | Documented. Resumes by session ID or name. |
| `--fork-session` | Documented: "When resuming, create a new session ID instead of reusing the original (use with --resume or --continue)". |
| `--resume-session-at <message id>` | **Hidden.** It is not in `--help` but is present in the binary, with the errors `--resume-session-at requires --resume` and `--resume-drops-turn requires --resume-session-at`. Two related hidden flags are also present: `--resume-drops-turn` and `--rewind-files <user-message-id>`. CodeAlta passes it as "the one the Agent SDK gives for its resumeSessionAt". |
| `--input-format stream-json` | Documented. Only works with `--print`. |
| `--output-format stream-json` | Documented. `--include-partial-messages`, `--replay-user-messages` and `--include-hook-events` require it. CodeAlta also passes `--verbose` and `--permission-prompt-tool stdio`. |
| `--system-prompt-snapshot <on\|off>` | New. By default the system prompt is recorded once and reused on resume "until the conversation is compacted". A compacted copy therefore re-renders the prompt on its first turn. K03 should expect a one-off cache miss on adoption. |
| `-n/--name` | "Set a display name for this session". It may write the `custom-title` row that the unused-copy check keys on. **Unverified.** |

Transcript-schema strings found in the 2.1.352 binary (occurrence counts) confirm that the fields t3code keys on still exist: `forkedFrom` 1, `compact_boundary` 11, `isCompactSummary` 3, `preservedMessages` 2, `allUuids` 1, `preservedSegment` 2, `logicalParentUuid` 2, `custom-title` 5, `last-prompt` 2, `queue-operation` 1, `sourceToolAssistantUUID` 2, `backgroundTaskId` 2, `task-notification` 34, `queueTranscriptOnly` 1, `promptSource` 3, `rowSource` 3, `"No response requested."` 1. The scan shows only that the strings are present. It does not show that their semantics are unchanged.

## 3. How t3code does it

1. **Prepare.** `claudeCompactionCutPoint(source)` → SDK `forkSession({ sessionId, upToMessageId: cut, title: "T3 Code (background compaction)" })`. This runs in a history worker process and is a file operation with no model call. If the source contains `"backgroundTaskId"`, `detachClaudeCompactionTasks(copy)` runs and the copy is rewritten. Then `/compact` runs on the copy (paid), with a timeout, and the process waits up to **10 s** for the CLI to exit. The copy must report `afterTokenCount` and `tokensAtCut`.
2. **Apply.** If the source is busy (wake buffers, owed wake tasks, background work), apply skips. Otherwise:
   1. `parseUnusedClaudeCompaction(copy)`.
   2. Dry-run `claudePreparedCompactionTail` on the live source (`sourceLive=true`, which tolerates a half-written last line).
   3. Close the source query and wait up to **10 s** for it to exit, or skip.
   4. Re-read the source and plan with `settledCursor`.
   5. Generate fresh v4 UUIDs.
   6. **Re-read the copy and skip if its bytes changed.**
   7. **Append** the lines with flag `a`.
   8. Return the provider thread with `nativeThreadRef` → copy. The pointer update is persisted by the orchestrator afterwards.
3. **Cleanup.** `discardPreparedCompaction` deletes the copy only when `isUnusedClaudeCompaction(copy, prepared.cutPoint)` holds.

## 4. CLI path options for Noe

| | **Option A: Noe-native fork (recommended)** | **Option B: CLI fork** |
|---|---|---|
| Fork step | Noe copies the active chain up to the cut, plus sibling parallel rows, re-identifies the rows, sets `forkedFrom`, writes `custom-title`, and drops `toolUseResult.backgroundTaskId`, all in one temp-and-rename write | `claude -p --resume=<src> --fork-session --resume-session-at <cut> --input-format stream-json --output-format stream-json --verbose` with `/compact` as the first stdin message. The copy ID comes from the `system/init` frame |
| Compact step | `claude -p --resume=<copy> … stream-json`, then send `/compact` | Same process as the fork |
| Detach before Claude reads the copy | **Yes**. The copy is written already detached | **No**. CodeAlta notes that the CLI writes the fork only once a prompt is sent, so no file exists to detach before resume. Inherited tasks queue a `<task-notification>` in the copy, which then fails the apply-time unused check |
| Background tasks in source | Supported | **Must fall back** whenever the source contains `backgroundTaskId` |
| Hidden flag dependence | None | `--resume-session-at` (undocumented; it may change without notice) |
| What must be proven live | Option A's fork output matches what the SDK's `forkSession` (^0.3.321) writes for the same cut. Diff it against one SDK-produced fork | That the CLI fork equals the SDK fork |
| Cost | One paid `/compact` per prepare | Same |

Both options keep t3code's reader functions unchanged.

## 5. The eight requirements, compared

R0 is the version gate from plan §14.2 item 1. R1–R8 are the eight points of the F05 brief.

| # | Requirement | t3code behaviour | CLI/CodeAlta status | Noe K03 action | Fixture |
|---|---|---|---|---|---|
| R0 | Supported CLI + transcript-format matrix | **None**: it trusts the SDK version | CodeAlta pins 2.1.347 and only warns | Exact-version allowlist, checked against `version` on **every** transcript row and the `--version` output. An unlisted version → native `/compact`. Start with an empty list | `unknown_schema_fail_closed` › `unlisted_cli_version` |
| R1 | Cut point = newest completed entry on the active branch, with all earlier calls answered (sibling-branch results count), excluding a parallel call's result, with no compaction after it | `claudeCompactionCutPoint` | No CLI equivalent. Reader logic only | Port verbatim | `valid_splice`, `parallel_tools` (cut by prefix length), `open_tool_use_no_cut` |
| R2 | `backgroundTaskId` detach | Deletes `toolUseResult.backgroundTaskId` only from `user` rows whose `forkedFrom.sessionId` is the source, and only on an unused copy | Option A: part of the fork write. Option B: impossible, so fall back | Option A | `background_task_detach` |
| R3 | Untouched-copy check | Title must equal the constant. Every non-copied row must be compact-command plumbing, a `/compact` enqueue, the summary, `local-command-*`, or the synthetic stop that precedes the boundary. A `queued_command` rejects. Bytes are re-read before the append | Same reader | Port, and add a `copyDigest` check before rename | `used_copy_reject`, `background_task_detach` › cleanup |
| R4 | Parallel `tool_use`/`tool_result` splicing | `tailWithParallelCalls`: sibling calls go after their message's last chain row (by timestamp), then direct results (in call order), then linked results while their call is unanswered. Then a 1:1 call/result check, with no duplicate UUIDs or tool IDs | CodeAlta `ReattachSiblings` does the same for display, but leniently | Port t3code's version. It is strict | `parallel_tools` (+ `sibling_result_missing`, `duplicate_sibling_result`) |
| R5 | `settledCursor` | The settled cursor must lie on the source chain or in the tail, else skip. A live dry-run passes `null` | n/a | Port. The cursor comes from Noe's turn ledger | `valid_splice` › `settled_cursor_unknown` |
| R6 | UUID re-chain | Each tail row gets a fresh UUID. `parentUuid` = the previous new UUID, starting at the copy head. `sessionId` = copy. `forkedFrom` = {source, old UUID}. `logicalParentUuid` is dropped. `sourceToolAssistantUUID` is remapped, or dropped if its target is not in the tail. A trailing `last-prompt` is added when the copy has one | n/a | Port, with injected UUID generator | `valid_splice` (`renderedLines`), `parallel_tools` |
| R7 | Fail closed on unknown schema | Rejects non-JSON lines (except a live last line), scalar lines, dangling or non-string `parentUuid`, cycles, unplaceable off-chain rows, `queued_command` off-chain, foreign `sessionId` in the tail. **Accepts** JSON-array lines, unknown row `type`s and unknown content blocks | CodeAlta's reader is **lenient by design** ("whatever is not understood … is skipped") | Add a strict mode for the compaction path only: reject non-object lines, unlisted `type`, unlisted content-block `type`, and unlisted version | `unknown_schema_fail_closed` (4 GAP cases where t3code would still cut) |
| R8 | Crash between swap and pointer update; cleanup | **No persisted intent.** The append is in place, so a crash mid-append leaves a torn line. Spliced rows carry `forkedFrom`, so a spliced but unadopted copy still counts as "unused" and cleanup would delete it, which is safe only because the pointer never moved | n/a | Adoption intent row (§14.2) with `sourceDigest`/`copyDigest`. Stage the new copy as `copy.tmp` in the same directory, fsync, rename, then commit the pointer. Scavenge only when there is no intent row, the copy is unused, and a Noe-created ledger row exists. On recovery use the decision table in `expected.json › _recovery` | `expected.json › _recovery`; `used_copy_reject` › cleanup |

Writer exit (plan §14.2 item 4): t3code bounds both the copy's `/compact` process and the source process at 10 s, and skips if either has not exited. CodeAlta owns the process lifecycle, so K03 should reuse its exit wait and keep the 10 s bound.

## 6. Gaps found (t3code → Noe deltas)

1. **G1. Array lines accepted.** The `typeof === "object"` check passes `[…]` lines. Fix: Noe rejects every line that is not an object.
2. **G2. No version gate.** Fix: R0 allowlist. Also note that CodeAlta's pin (2.1.347) does not match the installed CLI (2.1.352).
3. **G3. Unknown row types and content blocks are ignored.** An unknown block type could hide a call/result pair. Fix: strict mode.
4. **G4. Non-atomic append.** Fix: temp file plus rename, together with the adoption intent.
5. **G5. A spliced but unadopted copy passes `isUnused`.** Cleanup is correct only while the pointer is at the source. Fix: always consult the intent row before scavenging.
6. **G6. Option B cannot detach before resume.** Fix: Option A, or fall back when the source contains `backgroundTaskId`.
7. **G7. `--resume-session-at` is undocumented.** If Option B is ever used, probe for it in an isolated `CLAUDE_CONFIG_DIR`: `claude -p --resume-session-at x` must print `requires --resume`.
8. **G8. Task-notification rows without a UUID.** For the cancelled-`/compact` cleanup case to pass t3code's checks, the `queueTranscriptOnly` user row must be off-chain: it has no UUID, or it comes before the copied cut. The fixture models it without a UUID. Confirm against a live capture (open question Q3).

## 7. Seed fixtures

Location: `tests/Noe.ReplayTests/Fixtures/Claude/`. Every line is valid JSON, and every UUID matches the hex v4 shape.

Format `noe.replay.claude-transcript/v1`:
- Line 1 is `{"kind":"header", fixture, provenance, cliVersion, sourceSessionId, copySessionId, description}`.
- Every other line is `{"kind":"entry","stream":<name>,"entry":<raw transcript row>}`.

The harness materializes each stream as a transcript file, one compact JSON value per line. `expected.json` is keyed by fixture file. Compare `renderedLines` structurally, because key order is not significant.

| File | Streams | What it pins |
|---|---|---|
| `valid_splice.jsonl` | `source`, `copy` | Cut at prefix 4. Tail of 4 rows. Exact `renderedLines` for a fixed UUID sequence, including the `sourceToolAssistantUUID` remap and the trailing `last-prompt`. Variants: unknown settled cursor → skip. A torn last line is tolerated only when `sourceLive`. A source compacted after the cut → skip (`cut-not-on-active-chain`, because the boundary becomes the new head) |
| `parallel_tools.jsonl` | `source`, `copy` | Two parallel calls, with the chain running through the first call's result. Cut by source prefix length. Spliced order: `u2, call A, call B (sibling), result B (sibling), result A, final`. Variants: sibling result missing → `unanswered-tool-use-in-tail`. Duplicate sibling result → `tool-result-without-call` |
| `open_tool_use_no_cut.jsonl` | `source` | A call cut off by a Stop is never answered, so no prefix yields a cut → `no-cut`, and fork is never called. Control variant: the answered call cuts |
| `background_task_detach.jsonl` | `source`, `copy_forked`, `copy_cancelled` | Detach rewrites exactly one row and leaves a sidechain row that mentions the key unchanged. The cancelled-`/compact` copy is unused for cleanup (`interruptedCut`) but not for apply. Variant: the notification was not written back → keep |
| `unknown_schema_fail_closed.jsonl` | `case_*` ×8, `source_tail_*` ×2, `copy` | Each case gives both t3code's cut and Noe's outcome. Every case's Noe outcome is `fallback_native_compact`. Four cases are marked **GAP** (t3code would cut). Tail cases: foreign session, unplaceable branch with `queued_command` |
| `used_copy_reject.jsonl` | `source`, `copy_ok`, `copy_used`, `copy_foreign_title`, `copy_queued_command`, `copy_retitled_after` | Only `copy_ok` is applied or deletable. The others → skip, and keep |
| `expected.json` | | All of the above, plus `_recovery` (the adoption-intent decision table) and `_meta` |

**Provenance:** the fixtures are synthetic. They are shaped by t3code's reader predicates and by the field names present in the 2.1.352 binary. None was captured from a live run.

## 8. Open questions for K03 (each resolvable with one paid, isolated run)

1. **Q1.** Byte-level diff between the SDK `forkSession` output (^0.3.321) and Option A's writer, for `valid_splice` and `parallel_tools` replayed as a real session.
2. **Q2.** Does `-n/--name` (or Option A's own `custom-title` row) survive `/compact` as the newest `custom-title`?
3. **Q3.** The live shape of the resume-time `<task-notification>` rows (UUID present? `parentUuid`?) and of the synthetic stop.
4. **Q4.** Does `compactMetadata.preservedMessages.allUuids` appear on 2.1.352 manual `/compact`? It changes `retained` and the attachment budget.
5. **Q5.** Are `afterTokenCount`/`tokensAtCut` available from the CLI stream-json `compact_boundary` frame, as they are via the SDK? If not, the fit check cannot run and must fall back.

Run each in a throwaway `CLAUDE_CONFIG_DIR` and add the captures under `Fixtures/Claude/live/<version>/`. Listing a version in R0 then requires the whole replay suite to pass against that version's captures.
