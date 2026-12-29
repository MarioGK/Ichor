# God chat evidence

## Signed-in administration

The [chat guide](product/conversation.md#manage-a-setting-in-god-chat) and [access rules](product/access.md#who-can-change-a-control) apply under [option C](product/recovery.md#option-c). For an interrupted request, [check the original control](product/recovery.md#verify-an-administrative-change) before retrying.

### Owner reports

| Revision | Reported after reload in Chrome | What the owner observed |
| --- | --- | --- |
| `de60fcbc4` | 6/12 | Enter, text size, volume, mute, rename and model fallback persisted. |
| `c8ef1385d` | 10/12 | At 360 px, care stayed on after Confirm requested a fresh preview. Enter asked which setting and value despite the proposed value `line`. |

The [case table](../deploy/god-admin-cases.ts) labels each input. Keep “Turn off care at night” and “Set my Enter key to insert a new line” verbatim. Treat the branch, repository, live address, Party and Angel sentences assembled from supplied targets and values as reconstructed wording where the original transcript is unavailable. The private workspace, account, subscription and unspecified starting values are reconstructed fixtures. Preserve care on, Enter set to send, sound on with nonzero volume and both model routes starting at `codex/gpt-6.3-astra`. Change both roles to `claudeAgent/claude-opus-5-6`. Check zero volume before mute. The additional 23:10–06:30 quiet pair counts separately.

### Measured results

No historical replay or joined result is claimed here. Record each run on [Q185](https://ichor.mariogk.com/ichor/185) with full SHA, exact command, exit code, actual output, per-case source labels and saved values after reload. Keep reproduced totals separate from owner reports. An unavailable checkout, missing dependency or incomplete run leaves the comparison unverified.

### Historical replay

1. From the joined checkout, prepare two fresh, isolated local clones with matching dependencies and separate disposable data and screenshot directories. Use `git checkout --detach de60fcbc4` in one and `git checkout --detach c8ef1385d` in the other. Record `git rev-parse HEAD` in each. Keep production credentials and services out of both.
2. From each historical root, set `JOINED` to the absolute joined checkout path. Copy only the [Chrome journey](../deploy/god-admin-journey.ts), [browser driver](../deploy/god-admin-browser-cases.ts) and case table. Leave historical application code intact.
   ```sh
   cp "$JOINED/deploy/god-admin-journey.ts" "$JOINED/deploy/god-admin-browser-cases.ts" "$JOINED/deploy/god-admin-cases.ts" deploy/
   ```
3. Run `bun deploy/god-admin-journey.ts --owner-only --width=360` in each, then on the joined revision. Capture all twelve outcomes even on nonzero exit. Only the joined gate requires 12/12 and zero coding quests. Never count a reply or preview as persistence.

### Joined checks

Run each command separately. Compare any failure with the identical command on base first, classify pre-existing failures separately and limit automatic recovery to three attempts. Keep the seven campaign regressions independent.

```sh
bun deploy/tests/ichor-mcp-catalog.ts
bun deploy/tests/god-admin-discovery.ts
bun deploy/tests/admin-writers.ts
bun deploy/tests/admin-device.ts
bun deploy/tests/capability-audit.ts
bun deploy/tests/god-admin-intent.ts
bun deploy/tests/god-admin-journey.ts
```

Run the [case coverage check](../deploy/tests/god-admin-case-coverage.ts) against the inventory. Run the [multi-turn journey](../deploy/tests/god-admin-journey.ts) twice in fresh isolation, separately from Chrome. Check that repeated questions retain discovery hints and that the quota fallback search completes after Undo. Run the [full writer inventory](../deploy/tests/god-admin-all.ts) and Chrome journey twice in fresh isolation. Check each actual effect against the independent expectations, private reread and receipt, confirmation when required and Undo where offered. Include reconnect, concurrent edits, rejection across scopes, protected human handoffs, mixed wishes, schedules and to-dos. Check both quiet times together on the originating connection. Run the [policy journey](../deploy/tests/admin-policy-journey.ts) for Party and fallback without live grants.

```sh
bun deploy/tests/god-admin-case-coverage.ts
bun deploy/tests/god-admin-all.ts
bun deploy/god-admin-journey.ts
bun deploy/tests/admin-policy-journey.ts
bun deploy/tests/god-admin-handbook.ts
bun deploy/tests/product-docs.ts
bun run phone
```

Ichor reconciles links after joining and verifies the clean joined commit with `bun x tsc --noEmit` and `bun run starts`. Require independent wording review and independent visual review by a vision-capable reviewer of the 360, 390 and 1440 px screenshots and phone sheet. Give the Flash Angel text evidence including both reviews and any gaps. Existing release controls apply.

### Limits

Deterministic provider replies supply the intended tool arguments. They exercise the real God turn and MCP authorization without measuring live model selection or language accuracy. Loopback services cannot establish production network or provider availability. Simulated subscriptions exercise saved local times without proving push permission, delivery or OS scheduling. Chrome touch viewports and WebKit automation leave physical phone behavior and iPhone Safari unverified without separate device evidence.
