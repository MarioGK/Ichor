using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Noe.Abstractions.Events;
using Noe.Contracts.Events;
using Noe.GitHub.Cleanup;
using Noe.Primitives;

namespace Noe.GitHub.Merge;

/// <summary>Fields and operations missing from the shared GitHub App contract.
/// The host configures the named client with the same installation authentication as IGitHubAppClient.
/// Mutations must not use automatic HTTP retries.</summary>
public sealed class GitHubMergeApi(IGitHubAppClient app, IHttpClientFactory clients)
{
    public const string ClientName = "Noe.GitHub.Merge";

    private const string PullQuery = """
        query($owner:String!, $name:String!, $number:Int!) {
          repository(owner:$owner, name:$name) {
            id deleteBranchOnMerge defaultBranchRef { name }
            pullRequest(number:$number) {
              id headRefName headRefOid headRepository { nameWithOwner } baseRefName baseRefOid
              reviewDecision merged mergeCommit { oid } mergeQueueEntry { headCommit { oid } }
            }
          }
        }
        """;

    internal async Task<LivePull?> ReadAsync(string repository, int number, CancellationToken ct)
    {
        var parts = RepositoryParts(repository);
        var pr = await app.GetPullRequestAsync(repository, number, ct);
        if (pr == null || !string.Equals(pr.Repository, repository, StringComparison.OrdinalIgnoreCase) || pr.PrNumber != number)
            return null;
        var data = await GraphAsync(PullQuery, new { owner = parts[0], name = parts[1], number }, ct);
        if (data.ValueKind != JsonValueKind.Object ||
            !data.TryGetProperty("repository", out var repo) || repo.ValueKind != JsonValueKind.Object ||
            !repo.TryGetProperty("pullRequest", out var pull) || pull.ValueKind != JsonValueKind.Object)
            return null;

        if (!TryGetString(pull, "headRefOid", out var head) ||
            !TryGetString(pull, "baseRefName", out var baseRefName) ||
            !TryGetString(pull, "baseRefOid", out var baseRefOid) ||
            !TryGetBoolean(pull, "merged", out var merged))
            return null;

        var mergeCommit = Field(pull, "mergeCommit", "oid");
        // Never splice authorization or cleanup data from two different revisions.
        if (!string.Equals(head, pr.HeadSha, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(baseRefName, pr.BaseRef, StringComparison.Ordinal) ||
            !string.Equals(baseRefOid, pr.BaseSha, StringComparison.OrdinalIgnoreCase) ||
            (merged && (!string.Equals(mergeCommit, pr.MergeCommitSha, StringComparison.OrdinalIgnoreCase) ||
                (!string.Equals(pr.State, "closed", StringComparison.OrdinalIgnoreCase) &&
                 !string.Equals(pr.State, "merged", StringComparison.OrdinalIgnoreCase)))) ||
            (!merged && (string.Equals(pr.State, "merged", StringComparison.OrdinalIgnoreCase) ||
                (string.Equals(pr.State, "closed", StringComparison.OrdinalIgnoreCase) &&
                 !string.IsNullOrEmpty(pr.MergeCommitSha) &&
                 !string.Equals(mergeCommit, pr.MergeCommitSha, StringComparison.OrdinalIgnoreCase)))))
            return null;

        if (!TryGetString(repo, "id", out var repoId) ||
            !TryGetString(pull, "id", out var pullId) ||
            !TryGetString(pull, "headRefName", out var headRefName) ||
            !TryGetBoolean(repo, "deleteBranchOnMerge", out var deleteBranchOnMerge))
            return null;

        var inMergeQueue = pull.TryGetProperty("mergeQueueEntry", out var entry) && entry.ValueKind == JsonValueKind.Object;
        return new(pr, repoId, pullId,
            Field(pull, "headRepository", "nameWithOwner"), headRefName,
            Field(repo, "defaultBranchRef", "name"), deleteBranchOnMerge,
            OptionalString(pull, "reviewDecision"), merged,
            inMergeQueue ? Field(entry, "headCommit", "oid") : null,
            inMergeQueue);
    }

    private static bool TryGetString(JsonElement parent, string property, out string value)
    {
        if (parent.TryGetProperty(property, out var item) && item.ValueKind == JsonValueKind.String &&
            item.GetString() is { } text)
        {
            value = text;
            return true;
        }
        value = string.Empty;
        return false;
    }

    private static string? OptionalString(JsonElement parent, string property) =>
        parent.TryGetProperty(property, out var item) && item.ValueKind == JsonValueKind.String
            ? item.GetString()
            : null;

    private static bool TryGetBoolean(JsonElement parent, string property, out bool value)
    {
        if (parent.TryGetProperty(property, out var item) && item.ValueKind is JsonValueKind.True or JsonValueKind.False)
        {
            value = item.GetBoolean();
            return true;
        }
        value = false;
        return false;
    }

    private static string? Field(JsonElement parent, string property, string child) =>
        parent.TryGetProperty(property, out var item) && item.ValueKind == JsonValueKind.Object &&
        item.TryGetProperty(child, out var leaf) && leaf.ValueKind == JsonValueKind.String
            ? leaf.GetString()
            : null;

    // ExternalId is controlled by the submitting App. It is never proof of the source App's identity.
    internal async Task<(string? App, bool Passed)> ReadCheckAsync(string repository, GitHubCheckRun run, CancellationToken ct)
    {
        using var client = clients.CreateClient(ClientName);
        var check = await client.GetFromJsonAsync<JsonElement>($"repos/{RepositoryPath(repository)}/check-runs/{run.Id}", ct);
        if (check.GetProperty("id").GetInt64() != run.Id || check.GetProperty("name").GetString() != run.Name ||
            check.GetProperty("head_sha").GetString() != run.HeadSha)
            return (null, false);
        return (Field(check, "app", "slug"), run.Status == "completed" && run.Conclusion == "success" &&
            check.GetProperty("status").GetString() == "completed" && check.GetProperty("conclusion").GetString() == "success");
    }

    internal async Task UpdateBranchAsync(LivePull pull, GitRevision expectedHead, CancellationToken ct)
    {
        using var client = clients.CreateClient(ClientName);
        using var response = await client.PutAsJsonAsync(
            $"repos/{RepositoryPath(pull.Pr.Repository)}/pulls/{pull.Pr.PrNumber}/update-branch",
            new { expected_head_sha = expectedHead.Value }, ct);
        response.EnsureSuccessStatusCode();
    }

    internal async Task<string> EnqueueAsync(LivePull pull, GitRevision head, EffectId effect, CancellationToken ct)
    {
        const string mutation = """
            mutation($input:EnqueuePullRequestInput!) {
              enqueuePullRequest(input:$input) { mergeQueueEntry { id } }
            }
            """;
        var result = await GraphAsync(mutation, new
        {
            input = new { pullRequestId = pull.PullId, expectedHeadOid = head.Value, clientMutationId = effect.Value }
        }, ct);
        return Field(result.GetProperty("enqueuePullRequest"), "mergeQueueEntry", "id")
            ?? throw new InvalidDataException("Missing merge queue entry.");
    }

    internal async Task<GitRevision?> RemoteTipAsync(LivePull pull, CancellationToken ct)
    {
        using var client = clients.CreateClient(ClientName);
        var branch = string.Join('/', pull.HeadRef.Split('/').Select(Uri.EscapeDataString));
        using var response = await client.GetAsync($"repos/{RepositoryPath(pull.Pr.Repository)}/git/ref/heads/{branch}", ct);
        if (response.StatusCode == HttpStatusCode.NotFound) return null;
        response.EnsureSuccessStatusCode();
        var result = await response.Content.ReadFromJsonAsync<JsonElement>(ct);
        return GitRevision.Parse(Field(result, "object", "sha")!);
    }

    internal async Task<bool> DeleteIfMatchesAsync(LivePull pull, GitRevision tip, CancellationToken ct)
    {
        // REST DELETE has no tip precondition. updateRefs atomically compares beforeOid and deletes with the zero OID.
        const string mutation = """
            mutation($input:UpdateRefsInput!) { updateRefs(input:$input) { clientMutationId } }
            """;
        var update = new { name = $"refs/heads/{pull.HeadRef}", beforeOid = tip.Value, afterOid = new string('0', tip.Value.Length) };
        var data = await GraphAsync(mutation, new
        {
            input = new { repositoryId = pull.RepositoryNodeId, refUpdates = new[] { update }, clientMutationId = tip.Value }
        }, ct);
        return data.GetProperty("updateRefs").GetProperty("clientMutationId").GetString() == tip.Value;
    }

    internal async Task<string> RevertAsync(LivePull pull, RevertPrPlan plan, CancellationToken ct)
    {
        const string mutation = """
            mutation($input:RevertPullRequestInput!) {
              revertPullRequest(input:$input) { revertPullRequest { url } }
            }
            """;
        var data = await GraphAsync(mutation, new
        {
            input = new { pullRequestId = pull.PullId, title = plan.Title, body = plan.Body, clientMutationId = plan.EffectId.Value }
        }, ct);
        return Field(data.GetProperty("revertPullRequest"), "revertPullRequest", "url")
            ?? throw new InvalidDataException("Missing revert pull request.");
    }

    private async Task<JsonElement> GraphAsync(string query, object variables, CancellationToken ct)
    {
        using var client = clients.CreateClient(ClientName);
        using var response = await client.PostAsJsonAsync("graphql", new { query, variables }, ct);
        response.EnsureSuccessStatusCode();
        var result = await response.Content.ReadFromJsonAsync<JsonElement>(ct);
        if (result.TryGetProperty("errors", out _) || !result.TryGetProperty("data", out var data))
            throw new InvalidDataException("GitHub did not confirm the GraphQL operation.");
        return data;
    }

    private static string RepositoryPath(string repository) =>
        string.Join('/', RepositoryParts(repository).Select(Uri.EscapeDataString));

    private static string[] RepositoryParts(string repository)
    {
        var parts = repository.Split('/');
        if (parts.Length != 2 || parts.Any(p => string.IsNullOrWhiteSpace(p) || p is "." or ".."))
            throw new ArgumentException("Expected owner/repository.", nameof(repository));
        return parts;
    }
}

internal sealed record LivePull(GitHubPullRequestState Pr, string RepositoryNodeId, string PullId,
    string? HeadRepository, string HeadRef, string? DefaultBranch, bool DeleteBranchOnMerge,
    string? ReviewDecision, bool Merged, string? GroupHead, bool InMergeQueue = false)
{
    public bool Confirmed(out GitRevision commit)
    {
        commit = default;
        return Merged && GitRevision.TryParse(Pr.MergeCommitSha, out commit) && commit.Value.Any(c => c != '0');
    }
}
