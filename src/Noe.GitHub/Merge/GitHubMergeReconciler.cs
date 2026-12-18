using System.Text.Json;
using Noe.Abstractions.Policy;
using Noe.Contracts.Agents;
using Noe.Contracts.Policy;
using Noe.GitHub.Ingress;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.GitHub.Merge;

internal sealed record MergeTarget(string Repository, int PrNumber, string BaseRef, GitRevision HeadSha)
{
    public static MergeTarget From(MergeRequest request) =>
        new(request.RepositoryId, request.PrNumber, request.BaseBranch, request.ExpectedHeadSha);

    public bool Matches(LivePull pull) =>
        string.Equals(pull.Pr.Repository, Repository, StringComparison.OrdinalIgnoreCase) &&
        pull.Pr.PrNumber == PrNumber &&
        string.Equals(pull.Pr.BaseRef, BaseRef, StringComparison.Ordinal) &&
        string.Equals(pull.Pr.HeadSha, HeadSha.Value, StringComparison.OrdinalIgnoreCase);

    public string Json => JsonSerializer.Serialize(new { Repository, PrNumber, BaseRef, HeadSha }, NoeJsonConventions.Options);
}

public sealed class GitHubMergeReconciler(GitHubMergeApi api) : IEffectReconciler
{
    public const string Kind = "github.merge";
    public string EffectKind => Kind;

    internal static ExternalReceipt Receipt(GitRevision commit) =>
        new(JsonSerializer.Serialize(new { merged = true, merge_commit_sha = commit.Value }));

    internal static bool MatchesReceipt(string? receipt, GitRevision commit)
    {
        if (receipt == null) return false;
        using var document = JsonDocument.Parse(receipt);
        var root = document.RootElement;
        return root.TryGetProperty("merged", out var merged) && merged.ValueKind == JsonValueKind.True &&
            root.TryGetProperty("merge_commit_sha", out var sha) && sha.GetString() == commit.Value;
    }

    public async ValueTask<ReconcileResult> ReconcileAsync(EffectRecord record, CancellationToken ct)
    {
        if (record.EffectKind != Kind) return new(ReconcileOutcome.StillUnknown);
        try
        {
            var target = JsonSerializer.Deserialize<MergeTarget>(record.PayloadJson, NoeJsonConventions.Options);
            if (target is null || target.PrNumber <= 0 || string.IsNullOrWhiteSpace(target.Repository) ||
                target.HeadSha == default || string.IsNullOrWhiteSpace(target.BaseRef))
                return new(ReconcileOutcome.StillUnknown);

            var pull = await api.ReadAsync(target.Repository, target.PrNumber, ct);
            if (pull != null && target.Matches(pull) && pull.Confirmed(out var commit))
                return new(ReconcileOutcome.Confirmed, Receipt(commit));
        }
        catch (Exception ex) when (!ct.IsCancellationRequested && IsUncertain(ex))
        {
            // A failed observation does not authorize another PUT.
        }
        return new(ReconcileOutcome.StillUnknown);
    }

    internal static bool IsUncertain(Exception ex) => ex is HttpRequestException or TimeoutException or
        OperationCanceledException or IOException or InvalidDataException or JsonException or Octokit.ApiException or
        GitHubApiException;
}
