using Noe.GitHub.Merge;
using Noe.Primitives;

namespace Noe.GitHub.Cleanup;

public sealed record RevertTarget(string Repository, int PrNumber, GitRevision MergeCommitSha, EffectId EffectId);

public sealed record RevertPrPlan(RevertTarget Target, string Title, string Body)
{
    public EffectId EffectId => Target.EffectId;
}

/// <summary>Offer plans to the owner. Only an explicitly chosen plan opens a PR, never a direct revert on base.</summary>
public sealed class RevertPrHelper(GitHubMergeApi api)
{
    public static RevertPrPlan Plan(RevertTarget target)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(target.Repository);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(target.PrNumber);
        ArgumentException.ThrowIfNullOrEmpty(target.MergeCommitSha.Value);
        ArgumentException.ThrowIfNullOrEmpty(target.EffectId.Value);
        return new(target, $"Revert #{target.PrNumber}",
            $"Reverts #{target.PrNumber} ({target.MergeCommitSha}).\n\n<!-- noe:effect:{target.EffectId} -->");
    }

    public static IReadOnlyList<RevertPrPlan> PlanFailedAllOrNone(IEnumerable<RevertTarget> earlierMerges) =>
        earlierMerges.Reverse().Select(Plan).ToArray();

    public async Task<NoeResult<string>> RequestAsync(RevertPrPlan plan, CancellationToken ct = default)
    {
        var target = plan.Target;
        var pull = await api.ReadAsync(target.Repository, target.PrNumber, ct);
        if (plan != Plan(target) || pull == null || !pull.Confirmed(out var commit) || commit != target.MergeCommitSha)
            return NoeResult<string>.Failure(NoeErrorCode.Conflict, "The revert plan does not match a confirmed merge.");
        return NoeResult<string>.Success(await api.RevertAsync(pull, plan, ct));
    }
}
