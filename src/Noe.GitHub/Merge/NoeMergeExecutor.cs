using System.Net;
using System.Text.Json;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Events;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Agents.Stacks;
using Noe.Contracts.Agents;
using Noe.Contracts.Events;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.GitHub.Cleanup;
using Noe.GitHub.Verification;
using Noe.Ledger;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Result = Noe.Primitives.NoeResult<Noe.Contracts.Agents.MergeOutcome>;

namespace Noe.GitHub.Merge;

public sealed class NoeMergeExecutor(INoeQueue queue, IGitHubAppClient app, GitHubMergeApi api,
    IFreezeStateProvider freeze, IMergeContextProvider contexts, IPolicyEngine policies,
    IVerificationRoundStore rounds, IExecutionLedger ledger, Func<AuthorityTerm> currentTerm,
    MergeIntentStore intents, PostMergeCleanupService cleanup, TimeProvider clock) : IMergeExecutor, IQueuedMergeReconciler
{
    public static readonly QueueName MergeQueue = new("merge");
    private const string RoundChanged = "Round changed during dispatch.";
    private const string DispatchBlocked = "Frozen or stale before submission.";
    private const string PreSubmissionCancelled = "Cancelled before submission.";
    private const string PreSubmissionInterrupted = "Interrupted before submission.";
    private static readonly TimeSpan PreSubmissionAbortTimeout = TimeSpan.FromSeconds(5);

    // The queue serializes workers across leases. Also protect overlapping direct invocations
    // (including a worker whose lease expired) without retaining a lock per repository forever.
    private readonly SemaphoreSlim[] _lanes = Enumerable.Range(0, 64).Select(_ => new SemaphoreSlim(1, 1)).ToArray();

    private static string Lane(MergeRequest request) => $"repo:{request.ProjectId}:{request.BaseBranch}";

    /// <summary>Trusted host entry point. Handler calls must go through EnqueueHandlerRequestAsync.</summary>
    public ValueTask<EnqueueResult> EnqueueMergeRequestAsync(MergeRequest request, CancellationToken ct = default) =>
        queue.EnqueueAsync(MergeQueue, new EnqueueRequest
        {
            OrderingKey = Lane(request),
            IdempotencyKey = request.RoundKey.Value,
            AuthorityTerm = request.AuthorityTerm,
            ActorUserId = request.RequestedByUserId,
            CorrelationId = request.RoundKey.Value,
            PayloadJson = JsonSerializer.Serialize(request, NoeJsonConventions.Options)
        }, ct);

    public async ValueTask<NoeResult<EnqueueResult>> EnqueueHandlerRequestAsync(HandlerVersionId handler,
        MergeRequest request, CancellationToken ct = default)
    {
        var decision = await policies.AuthorizeHandlerAsync(handler, new("merge.request"),
            new("pull_request", $"{request.RepositoryId}#{request.PrNumber}", request.ProjectId), ct);
        if (!decision.Allowed || decision.RequiresOwnerApproval || decision.RequiresStepUp)
            return NoeResult<EnqueueResult>.Failure(NoeErrorCode.PolicyDenied, decision.Reason);
        return NoeResult<EnqueueResult>.Success(await EnqueueMergeRequestAsync(request, ct));
    }

    public Task<NoeResult<CleanupOutcome>> CleanupAfterMergeAsync(ProjectId projectId, string repositoryId,
        int prNumber, GitRevision verifiedTipSha, string baseBranch, CancellationToken ct) =>
        cleanup.CleanupAfterMergeAsync(projectId, repositoryId, prNumber, verifiedTipSha, baseBranch, ct);

    public async Task<Result> ExecuteMergeAsync(MergeRequest request, CancellationToken ct = default)
    {
        var lane = _lanes[(uint)StringComparer.Ordinal.GetHashCode(Lane(request)) % _lanes.Length];
        await lane.WaitAsync(ct);
        try
        {
            if (await FrozenOrStaleAsync(request, ct)) return Blocked(request);
            var pull = await api.ReadAsync(request.RepositoryId, request.PrNumber, ct);
            if (pull == null) return Outcome(request, MergeStatus.Conflict, "Missing or inconsistent live PR.");
            return await ExecuteAsync(request, pull, afterRejection: false, ct);
        }
        catch (StaleAuthorityTermException) { return Blocked(request); }
        catch (EffectIntentConflictException)
        {
            return Outcome(request, MergeStatus.BlockedByPolicy, "The ledger intent belongs to a different target.");
        }
        finally { lane.Release(); }
    }

    /// <summary>Strictly read-only merge queue observation. Never mutates GitHub or local authority/ledger state.</summary>
    public async Task<QueuedMergeObservation> ReconcileQueuedMergeAsync(MergeRequest original, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(original);
        ct.ThrowIfCancellationRequested();

        LivePull? pull;
        try
        {
            pull = await api.ReadAsync(original.RepositoryId, original.PrNumber, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (!ct.IsCancellationRequested && GitHubMergeReconciler.IsUncertain(ex))
        {
            return new(OutcomeValue(original, MergeStatus.NeedsYou,
                "Unable to observe queued PR state due to a transient GitHub error."), RemovedWithoutMerge: false);
        }

        if (pull is null)
            return new(OutcomeValue(original, MergeStatus.NeedsYou,
                "Missing or inconsistent live PR while observing merge queue."), RemovedWithoutMerge: false);

        if (!string.Equals(pull.Pr.Repository, original.RepositoryId, StringComparison.OrdinalIgnoreCase) ||
            pull.Pr.PrNumber != original.PrNumber ||
            !string.Equals(pull.Pr.BaseRef, original.BaseBranch, StringComparison.Ordinal))
            return new(OutcomeValue(original, MergeStatus.Conflict,
                "Observed PR repository, number, or target branch does not match the queued request."), RemovedWithoutMerge: false);

        if (original.IsMergeGroup)
        {
            if (pull.GroupHead is not null &&
                !string.Equals(pull.GroupHead, original.ExpectedHeadSha.Value, StringComparison.OrdinalIgnoreCase))
                return new(OutcomeValue(original, MergeStatus.Conflict,
                    "Observed merge group head SHA does not match the queued request."), RemovedWithoutMerge: false);
            if (!pull.Merged && (pull.InMergeQueue || pull.GroupHead is not null))
                return new(OutcomeValue(original, MergeStatus.EnqueuedInMergeQueue,
                    "PR is still in the merge queue."), RemovedWithoutMerge: false);
            return new(OutcomeValue(original, MergeStatus.NeedsYou,
                "Cannot confirm a synthetic merge group round from the PR state alone."), RemovedWithoutMerge: false);
        }

        if (!string.Equals(pull.Pr.HeadSha, original.ExpectedHeadSha.Value, StringComparison.OrdinalIgnoreCase))
            return new(OutcomeValue(original, MergeStatus.Conflict,
                "Observed PR head SHA does not match the queued request."), RemovedWithoutMerge: false);

        if (pull.Merged)
        {
            if (pull.Confirmed(out var commit))
                return new(OutcomeValue(original, MergeStatus.Merged, null, commit: commit), RemovedWithoutMerge: false);
            return new(OutcomeValue(original, MergeStatus.NeedsYou,
                "PR is reported merged but has no valid merge commit SHA."), RemovedWithoutMerge: false);
        }

        if (pull.InMergeQueue || pull.GroupHead is not null)
            return new(OutcomeValue(original, MergeStatus.EnqueuedInMergeQueue,
                "PR is still in the merge queue."), RemovedWithoutMerge: false);

        if (string.Equals(pull.Pr.State, "closed", StringComparison.OrdinalIgnoreCase))
            return new(OutcomeValue(original, MergeStatus.BlockedByPolicy,
                "PR was closed without merging and is no longer in the merge queue."), RemovedWithoutMerge: true);

        if (string.Equals(pull.Pr.State, "open", StringComparison.OrdinalIgnoreCase))
            return new(OutcomeValue(original, MergeStatus.Conflict,
                "PR is no longer in the merge queue and has not merged."), RemovedWithoutMerge: true);

        return new(OutcomeValue(original, MergeStatus.NeedsYou,
            $"Ambiguous PR state '{pull.Pr.State}' while observing merge queue."), RemovedWithoutMerge: false);
    }

    private async Task<Result> ExecuteAsync(MergeRequest request, LivePull pull, bool afterRejection, CancellationToken ct)
    {
        var pr = pull.Pr;
        var head = request.IsMergeGroup ? pull.GroupHead : pr.HeadSha;
        if (!string.Equals(pr.BaseRef, request.BaseBranch, StringComparison.Ordinal) ||
            !string.Equals(head, request.ExpectedHeadSha.Value, StringComparison.OrdinalIgnoreCase) ||
            request.IsMergeGroup && string.Equals(head, pr.HeadSha, StringComparison.OrdinalIgnoreCase) ||
            !GitRevision.TryParse(pr.BaseSha, out var liveBase))
            return Outcome(request, MergeStatus.Conflict, "PR head, merge group or target branch changed.");

        var round = await rounds.GetAsync(request.RoundKey, ct);
        if (round == null) return Outcome(request, MergeStatus.BlockedByChecks, "Missing verification round.");
        var attempts = await intents.AttemptsAsync(request, round.Snapshot.UpdateAttempts, ct);
        // A merge_group round supersedes the original PR round. Its recorded queue submission
        // remains valid for observing the outcome, never for authorizing another submission.
        if (pull.Merged && !request.IsMergeGroup && MergeAuthorization.Matches(request, round))
            return await AlreadyMergedAsync(request, pull, attempts, ct);
        if (MergeAuthorization.Round(request, round) is { } refused) return Denied(request, refused);
        if (pr.State != "open" || pr.IsDraft || pull.Merged)
            return Outcome(request, MergeStatus.BlockedByPolicy, "PR is closed or a draft.");

        var policy = await policies.GetEffectiveAsync(request.ProjectId, liveBase, ct);
        if (MergeAuthorization.Policy(request, round, policy, liveBase) is { } denied) return Denied(request, denied);
        var protection = await app.GetBranchProtectionAsync(request.RepositoryId, request.BaseBranch, ct);
        var useQueue = protection.UsesMergeQueue && policy.MergePolicy.PreferMergeQueue;
        var context = await contexts.GetAsync(request.ProjectId, pr, pull.HeadRepository, pull.HeadRef, ct);
        if (MergeAuthorization.Protection(request, pull, context, protection, useQueue) is { } unsafeBranch)
            return Denied(request, unsafeBranch);
        if (!await MergeAuthorization.ChecksPassedAsync(app, api, request, round, ct))
            return Outcome(request, MergeStatus.BlockedByChecks, "External checks changed or have an unexpected App source.");

        var moved = liveBase != request.ExpectedBaseSha || afterRejection ||
            string.Equals(pr.MergeStateStatus, "behind", StringComparison.OrdinalIgnoreCase);
        if (moved && request.IsMergeGroup)
            return Outcome(request, MergeStatus.BaseMoved, "The queue must form and verify a new merge group.", attempts);
        if (!moved && (pr.Mergeable != true || pr.MergeStateStatus?.ToLowerInvariant() is "dirty" or "unknown" or "blocked"))
            return Outcome(request, MergeStatus.Conflict, "PR is not currently mergeable.");

        var limit = Math.Clamp(policy.MergePolicy.MaxUpdateAttempts, 0, 3);
        if (moved && !context.NoeOwnedBranch && !context.ContributorAuthorizedUpdate)
            return Outcome(request, MergeStatus.BlockedByPolicy, "Contributor has not authorized update-branch.", attempts);

        // A base move observed while a PUT is still uncertain is not evidence that it failed.
        // Only a definite rejection may convert a previously submitted merge to an update.
        if (moved && !afterRejection && await intents.SubmissionAsync(request, ct) != null)
            return Outcome(request, MergeStatus.NeedsYou, "Resolve the previous submission before updating.", attempts);

        // A new round, pending retry, owner revocation or freeze can arrive during the remote reads.
        var active = await rounds.ApplyAsync(rows =>
        {
            var latest = rows.Latest(request.ProjectId, request.RepositoryId, request.PrNumber);
            return latest == null
                ? new(new(round, VerificationReason.StaleRound), [])
                : new(new(latest, VerificationReason.None), []);
        }, ct);
        if (active.Reason != VerificationReason.None)
            return Outcome(request, MergeStatus.BlockedByChecks, "No active verification round.");
        if (MergeAuthorization.Round(request, active.Round) is { } stale) return Denied(request, stale);
        if (await FrozenOrStaleAsync(request, ct)) return Blocked(request);

        var kind = moved ? "github.update-branch" : request.IsMergeGroup ? "github.merge-group" :
            useQueue ? "github.enqueue" : GitHubMergeReconciler.Kind;
        var effect = await ledger.PlanAsync(Intent(request, kind), ct);
        if (effect.EffectState != EffectState.Planned)
            return Replay(request, effect, attempts);
        if (moved && attempts >= limit)
        {
            await ledger.FailAsync(effect.EffectId, new("Update budget exhausted."), ct);
            return Outcome(request, MergeStatus.NeedsYou, $"Exceeded {limit} update-branch attempts.", attempts);
        }

        var id = effect.EffectId;
        await ledger.MarkDispatchedAsync(id, request.AuthorityTerm, ct);
        if (moved)
        {
            var reserved = await intents.ReserveUpdateAsync(request, policy.MergePolicy.Method, id, attempts, limit, ct);
            if (reserved == null)
            {
                await ledger.FailAsync(id, new("Update budget exhausted."), ct);
                return Outcome(request, MergeStatus.NeedsYou, $"Exceeded {limit} update-branch attempts.", limit);
            }
            attempts = reserved.Value;
        }
        else if (!request.IsMergeGroup &&
            !await intents.RecordSubmissionAsync(request, policy.MergePolicy.Method, id, attempts, useQueue, ct))
        {
            await ledger.FailAsync(id, new("Round already has a submission."), ct);
            return Outcome(request, MergeStatus.NeedsYou, "Resolve the prior submission.", attempts);
        }

        // The ledger writes can wait behind other commands. Supersession also closes this
        // specific round, so a point read here catches changes made while waiting for dispatch.
        bool roundInvalid;
        bool blocked;
        try
        {
            var current = await rounds.GetAsync(request.RoundKey, ct);
            roundInvalid = current == null || MergeAuthorization.Round(request, current) != null;
            blocked = !roundInvalid && await FrozenOrStaleAsync(request, ct);
        }
        catch (Exception ex)
        {
            await TryAbortBeforeSubmissionAsync(request, id,
                ex is OperationCanceledException ? PreSubmissionCancelled : PreSubmissionInterrupted);
            throw;
        }

        if (roundInvalid)
        {
            await AbortAsync(request, id, RoundChanged);
            return Outcome(request, MergeStatus.BlockedByChecks, RoundChanged);
        }
        if (blocked)
        {
            await AbortAsync(request, id, DispatchBlocked);
            return Blocked(request);
        }

        return await SubmitAsync(request, pull, effect, policy.MergePolicy.Method, attempts, ct);
    }

    private async ValueTask TryAbortBeforeSubmissionAsync(MergeRequest request, EffectId id, string reason)
    {
        try
        {
            await AbortAsync(request, id, reason).AsTask().WaitAsync(PreSubmissionAbortTimeout, CancellationToken.None);
        }
        catch
        {
            // Never mask the original pre-submission exception or cancellation.
        }
    }

    private async ValueTask AbortAsync(MergeRequest request, EffectId id, string reason)
    {
        // A synthetic merge-group check has no submission of its own. Leave the PR's queue entry intact.
        if (request.IsMergeGroup)
            await ledger.FailAsync(id, new(reason), CancellationToken.None);
        else
            await intents.AbortBeforeSubmissionAsync(request, id, reason);
    }

    private async Task<Result> SubmitAsync(MergeRequest request, LivePull pull, EffectRecord effect,
        string method, int attempts, CancellationToken ct)
    {
        var id = effect.EffectId;
        GitHubMergeResult result;
        try
        {
            if (effect.EffectKind == "github.update-branch")
            {
                await api.UpdateBranchAsync(pull, request.ExpectedHeadSha, ct);
                await ledger.ConfirmAsync(id, new(JsonSerializer.Serialize(new { updateAttempts = attempts })), CancellationToken.None);
                return Outcome(request, MergeStatus.BaseMoved, "Branch update requested. A fresh round is required.", attempts);
            }
            if (request.IsMergeGroup)
            {
                // The PR is already queued. Signal only the verified synthetic SHA, never PUT it as a PR head.
                var check = await app.UpsertCheckRunAsync(new(request.RepositoryId, CheckSourceIdentity.NoeProofOfWorkCheckName,
                    request.ExpectedHeadSha.Value, id.Value, "completed", "success"), ct);
                if (!string.Equals(check.HeadSha, request.ExpectedHeadSha.Value, StringComparison.OrdinalIgnoreCase) ||
                    check.Status != "completed" || check.Conclusion != "success")
                    throw new InvalidDataException("Unconfirmed group check.");
                await ledger.ConfirmAsync(id, new(JsonSerializer.Serialize(new { checkRunId = check.Id })), CancellationToken.None);
                return Outcome(request, MergeStatus.EnqueuedInMergeQueue, "Merge group verified.", attempts);
            }
            if (effect.EffectKind == "github.enqueue")
            {
                var entry = await api.EnqueueAsync(pull, request.ExpectedHeadSha, id, ct);
                await ledger.ConfirmAsync(id, new(JsonSerializer.Serialize(new { entry })), CancellationToken.None);
                return Outcome(request, MergeStatus.EnqueuedInMergeQueue, null, attempts);
            }

            result = await app.MergePullRequestAsync(new(request.RepositoryId, request.PrNumber, request.ExpectedHeadSha.Value,
                Enum.Parse<GitHubMergeMethod>(method, true), EffectId: id), ct);
        }
        catch (Exception ex) when (effect.EffectKind == GitHubMergeReconciler.Kind && OutOfDate(ex))
        {
            result = new(false, "out of date", Conflict: true);
        }
        catch (Exception ex) when (effect.EffectKind == "github.update-branch" && OutOfDate(ex))
        {
            await ledger.FailAsync(id, new("GitHub rejected the expected branch head."), CancellationToken.None);
            return Outcome(request, MergeStatus.Conflict, "Branch changed before update.", attempts);
        }
        catch (Exception ex) when (GitHubMergeReconciler.IsUncertain(ex))
        {
            return await UnknownAsync(request, effect, attempts, ct);
        }
        catch
        {
            // The App client may raise a provider-specific exception after sending the request.
            await EnsureOutcomeUnknownAsync(request, effect, "GitHub submission interrupted.");
            throw;
        }

        if (result.Merged)
        {
            if (!GitRevision.TryParse(result.MergeCommitSha, out var commit) || !commit.Value.Any(c => c != '0'))
                return await UnknownAsync(request, effect, attempts, ct);
            await ledger.ConfirmAsync(id, GitHubMergeReconciler.Receipt(commit), CancellationToken.None);
            return await CompleteAsync(request, id, commit, attempts, ct);
        }

        await ledger.FailAsync(id, new("GitHub rejected the merge."), CancellationToken.None);
        // Some App clients return 422 as a rejection without a status code. Re-read instead of
        // treating a head mismatch, validation failure or merge conflict as permission to update.
        var fresh = await api.ReadAsync(request.RepositoryId, request.PrNumber, ct);
        if (fresh != null && (!string.Equals(fresh.Pr.BaseSha, request.ExpectedBaseSha.Value, StringComparison.OrdinalIgnoreCase) ||
            string.Equals(fresh.Pr.MergeStateStatus, "behind", StringComparison.OrdinalIgnoreCase) ||
            result.ErrorMessage?.Contains("out of date", StringComparison.OrdinalIgnoreCase) == true))
            return await ExecuteAsync(request, fresh, afterRejection: true, ct);
        return Outcome(request, MergeStatus.Conflict, "GitHub rejected the merge.", attempts);
    }

    private async Task<Result> AlreadyMergedAsync(MergeRequest request, LivePull pull, int attempts, CancellationToken ct)
    {
        if (!pull.Confirmed(out var commit)) return Outcome(request, MergeStatus.Conflict, "Merge SHA is missing.");
        var recorded = await intents.FindAsync(request.ProjectId, request.RepositoryId, request.PrNumber,
            request.ExpectedHeadSha, request.BaseBranch, ct);
        if (recorded != null)
        {
            if (recorded.Commit != commit) return Outcome(request, MergeStatus.Conflict, "Recorded merge SHA differs.");
            if (!recorded.Completed) await CleanupAsync(request, ct);
            return Outcome(request, MergeStatus.Merged, null, attempts, commit);
        }

        var submission = await intents.SubmissionAsync(request, ct);
        if (submission == null)
            return Outcome(request, MergeStatus.Merged, "Already merged outside this submission.", attempts, commit);

        // Plan is an idempotent lookup by intent key. Check the persisted dispatch ID, including
        // when a recovery worker has already confirmed the effect and it is no longer unsettled.
        var kind = submission.Queued ? "github.enqueue" : GitHubMergeReconciler.Kind;
        var effect = await ledger.PlanAsync(Intent(request, kind), ct);
        if (effect.EffectId != submission.EffectId)
            return Outcome(request, MergeStatus.Conflict, "Merge dispatch changed.");
        var receipt = effect.ReceiptJson;
        if (!submission.Queued && effect.EffectState is EffectState.Dispatched or EffectState.OutcomeUnknown)
            receipt = (await ledger.ReconcileAsync(effect.EffectId, ct)).Receipt?.ReceiptJson;
        if (submission.Queued ? effect.EffectState != EffectState.Confirmed :
            !GitHubMergeReconciler.MatchesReceipt(receipt, commit))
            return Outcome(request, MergeStatus.NeedsYou, "No matching confirmation for the submitted effect.", attempts);
        return await CompleteAsync(request, effect.EffectId, commit, attempts, ct);
    }

    private async Task<Result> UnknownAsync(MergeRequest request, EffectRecord effect, int attempts, CancellationToken ct)
    {
        await EnsureOutcomeUnknownAsync(request, effect, "GitHub did not confirm submission.");
        ct.ThrowIfCancellationRequested();
        if (effect.EffectKind == GitHubMergeReconciler.Kind)
        {
            var reconciled = await ledger.ReconcileAsync(effect.EffectId, ct);
            if (reconciled is { Outcome: ReconcileOutcome.Confirmed, Receipt: { } receipt })
            {
                using var document = JsonDocument.Parse(receipt.ReceiptJson);
                var commit = GitRevision.Parse(document.RootElement.GetProperty("merge_commit_sha").GetString()!);
                return await CompleteAsync(request, effect.EffectId, commit, attempts, ct);
            }
        }
        return Outcome(request, MergeStatus.NeedsYou, "GitHub outcome unknown. Reconcile before retrying.", attempts);
    }

    private async ValueTask EnsureOutcomeUnknownAsync(MergeRequest request, EffectRecord effect, string reason)
    {
        try
        {
            await ledger.MarkOutcomeUnknownAsync(effect.EffectId, reason, CancellationToken.None);
        }
        catch (InvalidOperationException)
        {
            // Forced recovery (e.g. Mode A) may have already quarantined the in-flight effect to OutcomeUnknown.
            // PlanAsync is an idempotent lookup by intent key; treat already-OutcomeUnknown idempotently without
            // masking any other invalid transition.
            var current = await ledger.PlanAsync(Intent(request, effect.EffectKind), CancellationToken.None);
            if (current.EffectId != effect.EffectId || current.EffectState != EffectState.OutcomeUnknown)
                throw;
            // The OutcomeUnknown must still be this worker's own dispatch: the term it dispatched under and the one
            // attempt it made. A retry authorized under a newer term (or another attempt) re-dispatches the effect;
            // a stale worker must not reconcile or complete that dispatch as if it were its own (R-RESBXLOW L4).
            if (current.DispatchedTerm != request.AuthorityTerm || current.Attempts != effect.Attempts + 1)
                throw new StaleAuthorityTermException(effect.EffectId, request.AuthorityTerm);
        }
    }

    private async Task<Result> CompleteAsync(MergeRequest request, EffectId id, GitRevision commit,
        int attempts, CancellationToken ct)
    {
        if (!await intents.RecordMergeAsync(request.RoundKey, id, commit))
            return Outcome(request, MergeStatus.NeedsYou, "Merge confirmation did not match the recorded dispatch.", attempts);
        var outcome = await CleanupAsync(request, ct);
        return Outcome(request, MergeStatus.Merged, outcome.Error?.Message, attempts, commit);
    }

    private Task<NoeResult<CleanupOutcome>> CleanupAsync(MergeRequest request, CancellationToken ct) =>
        CleanupAfterMergeAsync(request.ProjectId, request.RepositoryId, request.PrNumber,
            request.ExpectedHeadSha, request.BaseBranch, ct);

    private static EffectIntent Intent(MergeRequest request, string kind)
    {
        var prefix = kind == GitHubMergeReconciler.Kind ? "merge" : kind;
        return new(new($"{prefix}:{request.RepositoryId}:{request.PrNumber}:{request.RoundKey}"), kind, request.ProjectId,
            MergeTarget.From(request).Json, request.RoundKey.Value);
    }

    private async ValueTask<bool> FrozenOrStaleAsync(MergeRequest request, CancellationToken ct)
    {
        var local = await freeze.IsLocallyFrozenAsync(request.ProjectId, ct);
        var authoritative = await freeze.IsAuthoritativelyFrozenAsync(request.ProjectId, ct);
        if (local || authoritative || request.AuthorityTerm == default) return true;
        try { return request.AuthorityTerm != currentTerm(); }
        catch (InvalidOperationException) { return true; } // The ledger's term provider rejects non-authorities.
    }

    private static bool OutOfDate(Exception ex) => ex switch
    {
        HttpRequestException http => http.StatusCode is HttpStatusCode.Conflict or HttpStatusCode.UnprocessableEntity,
        Octokit.ApiException apiError => apiError.StatusCode is HttpStatusCode.Conflict or HttpStatusCode.UnprocessableEntity,
        _ => false
    };

    private Result Replay(MergeRequest request, EffectRecord effect, int attempts) =>
        (effect.EffectState, effect.EffectKind) switch
        {
            (EffectState.Confirmed, "github.enqueue" or "github.merge-group") =>
                Outcome(request, MergeStatus.EnqueuedInMergeQueue, null, attempts),
            (EffectState.Confirmed, "github.update-branch") =>
                Outcome(request, MergeStatus.BaseMoved, "Waiting for a fresh round.", attempts),
            (EffectState.Failed, _) when effect.FailureReason == RoundChanged =>
                Outcome(request, MergeStatus.BlockedByChecks, RoundChanged, attempts),
            (EffectState.Failed, _) when effect.FailureReason == DispatchBlocked =>
                Outcome(request, MergeStatus.BlockedByPolicy, "Aborted before submission. A fresh round is required.", attempts),
            _ => Outcome(request, MergeStatus.NeedsYou, "Existing dispatch must be resolved before retrying.", attempts)
        };

    private Result Denied(MergeRequest request, Refusal refusal) => Outcome(request, refusal.Status, refusal.Reason);
    private Result Blocked(MergeRequest request) =>
        Outcome(request, MergeStatus.BlockedByPolicy, "Emergency freeze or stale authority term.");

    private Result Outcome(MergeRequest request, MergeStatus status, string? reason, int attempts = 0, GitRevision? commit = null) =>
        Result.Success(OutcomeValue(request, status, reason, attempts, commit));

    private MergeOutcome OutcomeValue(MergeRequest request, MergeStatus status, string? reason, int attempts = 0, GitRevision? commit = null) =>
        new(status, request.RoundKey, request.PrNumber, request.ExpectedHeadSha, commit, attempts,
            status == MergeStatus.NeedsYou ? NeedsYouKind.Decision : null, reason, clock.GetUtcNow());
}
