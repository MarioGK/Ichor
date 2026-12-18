using System.Collections.Immutable;
using System.Diagnostics;
using System.Text.Json;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Policy;
using Noe.Contracts.Agents;
using Noe.Data.Journals;
using Noe.GitHub.Verification;
using Noe.Policy.Parsing;
using Noe.Policy.Service;
using Noe.Primitives;
using Noe.Secrets.Masking;

namespace Noe.GitHub.Evidence;

public sealed class EvidenceRunner(IVerificationRoundStore rounds, IProjectRepositoryLocator repositories,
    IPolicyEngine policies, ITrustedPolicySource source, IAdminPolicyStore admin, EvidenceWorktree worktree,
    EvidenceRunnerOptions options, AttachmentCasStore store, Func<StreamingSecretMasker> createMasker,
    TimeProvider clock) : IEvidenceRunner
{
    /// <summary>
    /// The command is an assertion against the trusted argv (JSON array or its space-joined display).
    /// No caller-supplied string is parsed or executed.
    /// </summary>
    public Task<NoeResult<EvidenceCheckResult>> RunCheckAsync(ProjectId projectId, RoundKey roundKey,
        GitRevision headSha, string checkName, string command, CancellationToken ct) =>
        RunAsync(projectId, roundKey, headSha, checkName, command ?? "", ct);

    public async Task<NoeResult<IReadOnlyList<EvidenceCheckResult>>> RunRequiredChecksAsync(
        ProjectId projectId, RoundKey roundKey, GitRevision headSha, IReadOnlyList<string> checkNames, CancellationToken ct)
    {
        var results = ImmutableArray.CreateBuilder<EvidenceCheckResult>(checkNames.Count);
        foreach (var name in checkNames)
        {
            var check = await RunAsync(projectId, roundKey, headSha, name, null, ct);
            if (!check.IsSuccess)
                return NoeResult<IReadOnlyList<EvidenceCheckResult>>.Failure(check.Error);
            results.Add(check.Value);
            if (ct.IsCancellationRequested) break;
        }
        return NoeResult<IReadOnlyList<EvidenceCheckResult>>.Success(results.ToImmutable());
    }

    private async Task<NoeResult<EvidenceCheckResult>> RunAsync(ProjectId project, RoundKey key,
        GitRevision head, string name, string? command, CancellationToken ct)
    {
        // Read the authoritative binding even for a cancelled attempt. Never manufacture one from input.
        var round = await rounds.GetAsync(key, CancellationToken.None);
        if (round == null)
            return NoeResult<EvidenceCheckResult>.Failure(NoeErrorCode.NotFound, "Unknown evidence round.");
        var snapshot = round.Snapshot;
        if (!MatchesActiveRound(snapshot, project, key, head, name))
            return NoeResult<EvidenceCheckResult>.Failure(NoeErrorCode.PolicyDenied, "Check is outside the active round.");

        var started = clock.GetUtcNow();
        var timer = Stopwatch.StartNew();
        var attempt = new EvidenceAttempt();
        var display = "[]";
        var definition = Sha256Digest.Compute(display);
        try
        {
            ct.ThrowIfCancellationRequested();
            var check = await ResolveAsync(snapshot, name, ct);
            var timeout = check.TimeoutMinutes is { } minutes ? TimeSpan.FromMinutes(minutes) : options.DefaultTimeout;
            if (timeout <= TimeSpan.Zero || timeout.TotalMilliseconds > uint.MaxValue - 1 ||
                check.Command.Count == 0 || string.IsNullOrWhiteSpace(check.Command[0]) ||
                check.Command.Any(arg => arg.Contains('\0')) || options.MaxBytesPerStream <= 0)
                throw new InvalidDataException("Invalid evidence check definition.");

            display = JsonSerializer.Serialize(check.Command.Select(Mask));
            definition = Sha256Digest.Compute(JsonSerializer.SerializeToUtf8Bytes(new { name, display, timeout.Ticks }));
            if (command != null && command != JsonSerializer.Serialize(check.Command) &&
                command != string.Join(' ', check.Command))
                throw new InvalidDataException("Command does not match trusted policy.");

            var repository = repositories.GetRepositoryPath(project)
                ?? throw new DirectoryNotFoundException("No repository for project.");

            var registered = await RegisterPendingAttemptAsync(round, project, key, head, name, started, ct);
            if (registered == null)
                return NoeResult<EvidenceCheckResult>.Failure(NoeErrorCode.PolicyDenied, "Check is outside the active round.");
            round = registered;

            await worktree.RunAsync(repository, round, check, timeout, attempt, ct);
        }
        catch (Exception error)
        {
            // Exception messages can contain command arguments, credentials or untrusted Git output.
            attempt.Fault = EvidenceFaultClassifier.Classify(error);
        }

        var result = new EvidenceCheckResult(EvidenceId.New(), name, display, attempt.Process.ExitCode,
            timer.Elapsed, attempt.Environment, definition, attempt.Dependencies, attempt.Before, attempt.After,
            [], attempt.Fault, started);
        // A failure outside the child (e.g. cleanup) must not appear as Passed to a C05-only caller.
        if (result.Passed && result.FaultKind != null)
            result = result with { ExitCode = -1 };
        try
        {
            result = await EvidenceReceipt.StoreAsync(store, round.Binding, result, attempt.Process);
        }
        catch (Exception error)
        {
            // No successful evidence without durable artifacts, even if the check itself exited zero.
            result = result with { ExitCode = -1, FaultKind = EvidenceFaultClassifier.Classify(error) };
        }
        return NoeResult<EvidenceCheckResult>.Success(result);
    }

    private async Task<CheckDefinition> ResolveAsync(VerificationRoundSnapshot round, string name, CancellationToken ct)
    {
        var policy = await policies.GetEffectiveAsync(round.ProjectId, round.BaseSha, ct);
        if (policy.ProjectId != round.ProjectId || policy.TrustedBase != round.BaseSha ||
            policy.Digest != round.PolicyDigest || !policy.MergePolicy.RequiredChecks.Contains(name, StringComparer.Ordinal))
            throw new InvalidDataException("Round policy has changed.");

        // P01's public PolicySnapshot omits argv. Verify the separately read base document against
        // its effective digest so stale policy caches or a changed admin overlay cannot substitute a check.
        var toml = await source.ReadPolicyTomlAsync(round.ProjectId, round.BaseSha, ct);
        var document = toml == null ? PolicyTomlParser.CreateFailClosedDefaults() : PolicyTomlParser.Parse(toml);
        var overlay = await admin.GetOverrideAsync(round.ProjectId, ct);
        var digest = PolicyTomlParser.ComputeDigest(document, overlay, policy.MergePolicy, policy.ProtectedPaths,
            policy.TrustGroup, policy.GrantedHandlerCapabilities, policy.OutboundAllowlist);
        if (digest != round.PolicyDigest || !document.Checks.TryGetValue(name, out var check))
            throw new InvalidDataException("Missing or inconsistent check definition.");
        return check with { Command = check.Command.ToImmutableArray() };
    }

    private string Mask(string argument)
    {
        var masker = createMasker();
        return masker.ProcessChunk(argument) + masker.Flush();
    }

    private static bool MatchesActiveRound(VerificationRoundSnapshot snapshot, ProjectId project,
        RoundKey key, GitRevision head, string name) =>
        snapshot.ProjectId == project && snapshot.RoundKey == key && snapshot.HeadSha == head &&
        RoundKey.Create(project, snapshot.RepositoryId, snapshot.PrNumber, head, snapshot.BaseSha,
            snapshot.PolicyDigest, snapshot.Round) == key &&
        !VerificationRoundReducer.Closed(snapshot.VerificationState) &&
        !string.IsNullOrWhiteSpace(name) &&
        snapshot.ExpectedRequiredChecks.Contains(name, StringComparer.Ordinal);

    private async Task<VerificationRound?> RegisterPendingAttemptAsync(VerificationRound fallback, ProjectId project,
        RoundKey key, GitRevision head, string name, DateTimeOffset started, CancellationToken ct)
    {
        VerificationRound? active = null;
        await rounds.ApplyAsync(rows =>
        {
            var current = rows.Get(key);
            if (current == null || !MatchesActiveRound(current.Snapshot, project, key, head, name))
                return new(new(current ?? fallback, VerificationReason.RoundClosed), []);

            var (hasAny, latestAttempt, latestVerdict) = LatestCheckAttempt(current.Snapshot.Evidence, name);
            if (hasAny && latestVerdict == EvidenceVerdict.Pending)
            {
                active = current;
                return new(new(current, VerificationReason.None), []);
            }

            var pending = new EvidenceRecord(
                EvidenceId.New(), key, EvidenceKind.Check, name, hasAny ? latestAttempt + 1 : 1,
                head, current.TreeDigest, current.Snapshot.PolicyDigest, default,
                EvidenceVerdict.Pending, [], null, started);
            var decision = VerificationRoundReducer.Reduce(current, pending);
            if (decision.Round == current)
                return new(decision, []);

            active = decision.Round;
            return new(decision, [decision.Round]);
        }, ct);
        return active;
    }

    private static (bool HasAny, int Attempt, EvidenceVerdict Verdict) LatestCheckAttempt(
        IReadOnlyList<EvidenceRecord> records, string name)
    {
        bool hasAny = false;
        int latest = 0;
        var verdict = EvidenceVerdict.Pending;
        foreach (var record in records)
        {
            if (record.Kind != EvidenceKind.Check || record.Subject != name) continue;
            if (!hasAny || record.Attempt > latest)
            {
                hasAny = true;
                latest = record.Attempt;
                verdict = record.Verdict;
            }
            else if (record.Attempt == latest && record.Verdict != EvidenceVerdict.Pending)
            {
                verdict = verdict == EvidenceVerdict.Pending || verdict == record.Verdict
                    ? record.Verdict : EvidenceVerdict.Failed;
            }
        }
        return (hasAny, latest, verdict);
    }
}
