# From branch to delivery

[Handbook](README.md) · [Quest lifecycle](quests.md)

## Build and prove

1. Each task specifies a result and a way to demonstrate it. Ichor collects the branches against current main and resolves conflicts before review. Builders finishing together can [share a fresh fetch](../../src/engine/part-refs.ts). Each result still uses its [own commit and merge base](../../deploy/tests/part-refs.ts). A builder needing new upstream work can receive it earlier.
2. A [workshop](../../src/shop.ts) serializes heavy installs, builds, tests and browsers per server across workspaces, including after a restart. Release work takes priority. Up to six finished quests in a workspace can be [checked together](../../src/together.ts). When a batch fails, file names or smaller batches isolate the cause. The responsible agents get the failure in their own threads.
3. Ichor runs proof commands from fresh checkouts. For a repair, compare the failing old version with the passing new version. For new behavior, demonstrate the change. For speed claims, repeat the same measurement on both versions. Open **Proof** for the verdict and failures. Expand [details](../../deploy/tests/proof-overview.ts) for command output, exit codes and visual evidence. Use **Changes** to tie the result to the correct commit.
4. The [Angel](../../src/engine/judging.ts) checks the result against the wish and tries it independently. A [Flash review](../../src/angel-review.ts) starts from recorded proof and checks gaps. [Follow-up instructions](../../deploy/tests/flash-angel-dispatch.ts) go to the same review on beta. If Flash passes without proof or rejects without a finding, Ichor [asks once in the same review](../../src/engine/flash-verdict.ts) for a complete verdict before retrying. See the [missing proof](../../deploy/trials/flash-angel-recovery.ts) and [rejection](../../deploy/trials/flash-angel-review.ts) trials. Concrete failures, safety issues and missing requested behavior can block delivery. Optional feedback with valid evidence needs no extra review. See the [paired trial](../../deploy/trials/angel-cost-benchmark.ts). Optional improvements remain on the quest for the owner to select later.

When several small quests are ready for review, Ichor can [spread their short checks](../../src/engine/together.ts) across available workers. Each Angel can start as soon as its batch passes. With one eligible worker, the quests still share a batch. See the [two-worker trial](../../deploy/trials/small-proof-parallel.ts).

Previously failing checks run first. If more commands remain than the worker can run at once, [recent timings from this workspace](../../src/proof-order.ts) help start longer checks earlier. [Slow retries](../../src/proving.ts) can run alongside short retries within the same capacity. The [ordering](../../deploy/tests/proof-order.ts) and [retry](../../deploy/tests/proof-retry-overlap.ts) tests check the limits and result order.

## Release

In [Going live](../../src/web/settings/tabs/live.tsx), choose **Ask me first** to approve a release yourself or **Go live automatically** to publish after the Angel passes it. Set **Live version address** to verify deployment. The [Citadel](../../src/web/atlas/sheet.tsx) distinguishes automatic branch updates from verified deployments. A clean, passed quest can land immediately. When work conflicts, [release ordering](../../src/train.ts) coordinates the affected quests. Check the final combined commit, including any newer work that landed during review.

For a repository with `deploy/starts.ts` or `scripts/starts.sh`, the start check and relevant tests run before review. The exact release commit must start. The [full check](../../src/after.ts) follows delivery and failures go privately to the owner. A failed background check does not automatically create a repair quest. Without a start check the full check stays before release.

In [manual-only mode](operations.md), run the full check explicitly. [Delivery](../../src/engine/land.ts) skips new and queued background checks while this mode is active. Pre-release proof still runs. See [manual delivery tests](../../deploy/tests/manual-only.ts).

Without a configured live address, [**Update repository**](../../src/web/game/golive.tsx) approves pushing the reviewed work to the workspace’s repository. Open **Details** to check the [target branch](../../deploy/tests/golive-card.ts). A successful push completes delivery without checking a live site. With one, [live verification](../../src/engine/live.ts) looks for the pushed commit or a later main commit containing it. Quests in the same release share a request already in progress. In the first 30 seconds it can [check again after three seconds](../../deploy/tests/release-poll.ts) if the host reports an older version. After a failed request or the first 30 seconds it waits ten seconds between checks. A [restart](../../deploy/trials/restart-in-the-middle-of-going-finishes-delivery-cleanly.ts) resumes verification of the saved commit. After 30 minutes without confirmation the quest becomes stuck. A successful push alone cannot prove the new page works.

If a push reply is lost, Ichor [checks the saved commits against the target branch](../../src/engine/reconcile.ts). Quests in a shared release keep the same verified release commit. With automation enabled, Ichor also rechecks interrupted pushes and timed-out live confirmations once a minute. An open owner question, unfinished task or known live fault blocks automatic recovery. The usual live checks still apply. [Recovery proof](../../deploy/tests/reconcile-release.ts) covers a later main commit and a quest paused during verification.

## Take it back

Open a live quest and choose **Take it back**. Review later dependencies and data warnings before confirming. Ichor creates a reversing commit. Stored data changes remain. If the quest shipped in a group, Ichor tries to remove just its changes. When they cannot be separated safely, it names the related quests and offers follow-up work to preserve them.

Check [proof comparison](../../src/proof-comparison.ts), [live recovery](../../deploy/tests/live-recovery.ts), [post-delivery checks](../../deploy/tests/after-delivery.ts) and [group reversal](../../deploy/tests/undo-train.ts).
