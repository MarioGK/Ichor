using System.Text.Json;
using Noe.Abstractions.Events;
using Noe.Contracts.Agents;
using Noe.Contracts.Events;
using Noe.Events.Catalog;
using Noe.Git.Evidence;
using Noe.Git.Runner;
using Noe.GitHub.Merge;
using Noe.Primitives;

namespace Noe.GitHub.Cleanup;

public sealed class PostMergeCleanupService(GitHubMergeApi api, IMergeContextProvider contexts,
    GitLandedBranchCleaner cleaner, GitProcessRunner git, MergeIntentStore intents, IEventBus bus, TimeProvider clock)
{
    public async Task<NoeResult<CleanupOutcome>> CleanupAfterMergeAsync(ProjectId projectId, string repositoryId,
        int prNumber, GitRevision verifiedTipSha, string baseBranch, CancellationToken ct = default)
    {
        var recorded = await intents.FindAsync(projectId, repositoryId, prNumber, verifiedTipSha, baseBranch, ct);
        if (recorded == null)
            return NoeResult<CleanupOutcome>.Failure(NoeErrorCode.Conflict, "No confirmed merge for this verified tip.");

        var pull = await api.ReadAsync(repositoryId, prNumber, ct);
        if (pull == null || !pull.Confirmed(out var commit) || commit != recorded.Commit ||
            pull.Pr.HeadSha != verifiedTipSha.Value || pull.Pr.BaseRef != baseBranch)
            return NoeResult<CleanupOutcome>.Failure(NoeErrorCode.Conflict, "Live PR does not match the recorded merge.");

        var context = await contexts.GetAsync(projectId, pull.Pr, pull.HeadRepository, pull.HeadRef, ct);
        GitRevision? observed = null;
        bool remote = false, local = false, equal = false;
        List<string> skipped = [];
        if (recorded.Completed)
            return Outcome([], "Already settled.");

        if (pull.HeadRepository != repositoryId || pull.HeadRef == baseBranch || pull.HeadRef == pull.DefaultBranch ||
            string.IsNullOrWhiteSpace(pull.HeadRef))
        {
            skipped.Add("Fork, default or base branch preserved.");
        }
        else
        {
            if (pull.DeleteBranchOnMerge)
                skipped.Add("GitHub manages remote deletion.");
            else
            {
                try
                {
                    observed = await api.RemoteTipAsync(pull, ct);
                    if (observed == verifiedTipSha)
                        remote = await api.DeleteIfMatchesAsync(pull, verifiedTipSha, ct);
                }
                catch (Exception ex) when (!ct.IsCancellationRequested && GitHubMergeReconciler.IsUncertain(ex))
                {
                    // In particular, beforeOid can fail because the branch advanced during cleanup.
                    try { observed = await api.RemoteTipAsync(pull, ct); }
                    catch (Exception read) when (!ct.IsCancellationRequested && GitHubMergeReconciler.IsUncertain(read))
                    {
                        skipped.Add("Remote tip unavailable.");
                    }
                }

                if (!remote)
                    skipped.Add(observed == null ? "Remote branch absent or unavailable." :
                        observed != verifiedTipSha ? "Remote tip advanced." : "Remote deletion unconfirmed.");
            }

            if (context.LocalRepositoryPath is { } path)
            {
                try
                {
                    var branch = $"refs/heads/{pull.HeadRef}";
                    var target = $"refs/remotes/origin/{baseBranch}";
                    var valid = await git.RunAsync(path, ["check-ref-format", target], cancellationToken: ct);
                    var worktrees = await git.RunAsync(path, ["worktree", "list", "--porcelain", "-z"], cancellationToken: ct);
                    if (valid.ExitCode == 0 && worktrees.ExitCode == 0 && !worktrees.StdoutTruncated &&
                        !worktrees.Stdout.Split('\0').Contains($"branch {branch}"))
                    {
                        equal = await cleaner.IsLandedInTargetAsync(path, target, verifiedTipSha.Value, ct);
                        if (equal) local = await cleaner.DeleteIfTipMatchesAsync(path, branch, verifiedTipSha.Value, ct);
                    }
                    if (!local) skipped.Add("Local branch in use, unlanded, missing or changed.");
                }
                catch (Exception ex) when (ex is InvalidOperationException or IOException or System.ComponentModel.Win32Exception)
                {
                    skipped.Add("Local landing could not be verified.");
                }
            }
        }

        var payload = JsonSerializer.Serialize(new
        {
            repository = repositoryId, prNumber, baseRef = baseBranch, headSha = verifiedTipSha.Value,
            mergeSha = commit.Value, roundKey = recorded.Round.Value, threadIds = context.OwningThreads
        });
        var envelope = new NoeEventEnvelope(new EventId($"pr.merged:{recorded.Round}"), EventCatalog.Git.PrMerged,
            projectId, context.WorkspaceId, "noe.github.merge", clock.GetUtcNow(), recorded.Round.Value, null,
            payload, EventRouting.React, recorded.EffectId, IsTerminal: true);
        var published = await intents.CompleteAsync(recorded, bus, envelope, ct);
        return Outcome(published ? context.OwningThreads.ToArray() : [], skipped.Count == 0 ? null : string.Join(" ", skipped));

        NoeResult<CleanupOutcome> Outcome(IReadOnlyList<ThreadId> threads, string? reason) =>
            NoeResult<CleanupOutcome>.Success(new(projectId, repositoryId, prNumber, verifiedTipSha, observed,
                remote, local, equal, threads, reason, clock.GetUtcNow()));
    }
}
