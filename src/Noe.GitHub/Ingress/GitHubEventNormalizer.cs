using System.Buffers;
using System.Text.Json;
using Noe.Contracts.Events;
using Noe.Events.Breakers;
using Noe.Events.Catalog;
using Noe.Events.Filtering;
using Noe.Primitives;

namespace Noe.GitHub.Ingress;

/// <summary>What ingress knows about a delivery before its payload is read.</summary>
public sealed record GitHubDeliveryContext(
    string DeliveryId,
    string EventName,
    Sha256Digest PayloadDigest,
    string PayloadRef,
    long ContentLength,
    DateTimeOffset ReceivedAt,
    bool SignatureVerified);

/// <summary>A verified delivery mapped onto the reactive event plane.</summary>
public sealed record NormalizedGitHubEvent(
    NoeEventEnvelope Envelope,
    string? Action,
    string? Repository,
    long? InstallationId,
    bool RepositoryBound,
    bool Truncated);

/// <summary>
/// Maps GitHub webhook payloads (<c>pull_request</c>, <c>pull_request_review</c>, <c>issue_comment</c>,
/// <c>check_run</c>, <c>check_suite</c>, <c>status</c>, <c>push</c>, <c>merge_group</c>, <c>ping</c>) into
/// <see cref="NoeEventEnvelope"/>s. All text is untrusted: <c>&lt;!-- noe:</c> markers from anyone but a trusted
/// bot are neutralized (§16.1), and an <c>originEffectId</c> is taken only from sources Noe itself controls (§16.3).
/// Consequential decisions must re-read authoritative state; this payload is a routing hint.
/// </summary>
public sealed class GitHubEventNormalizer
{
    internal static readonly JsonFieldPlan Plan = new(
    [
        "action", "number", "ref", "before", "after", "created", "deleted", "forced", "sha", "state", "context", "target_url", "reason",
        "installation.id",
        "repository.id", "repository.full_name", "repository.private", "repository.default_branch",
        "sender.login", "sender.type", "sender.id",
        "pusher.name",
        "head_commit.id", "head_commit.message",
        "pull_request.number", "pull_request.state", "pull_request.draft", "pull_request.merged", "pull_request.merge_commit_sha",
        "pull_request.node_id", "pull_request.title", "pull_request.html_url",
        "pull_request.head.sha", "pull_request.head.ref", "pull_request.head.repo.full_name",
        "pull_request.base.sha", "pull_request.base.ref",
        "pull_request.user.login", "pull_request.user.type",
        "review.id", "review.state", "review.body", "review.commit_id", "review.author_association",
        "review.user.login", "review.user.type",
        "issue.number", "issue.pull_request.url", "issue.user.login",
        "comment.id", "comment.body", "comment.html_url", "comment.author_association",
        "comment.user.login", "comment.user.type",
        "check_run.id", "check_run.name", "check_run.status", "check_run.conclusion", "check_run.head_sha",
        "check_run.external_id", "check_run.app.id", "check_run.app.slug", "check_run.check_suite.id",
        "check_suite.id", "check_suite.status", "check_suite.conclusion", "check_suite.head_sha", "check_suite.head_branch",
        "check_suite.app.id", "check_suite.app.slug",
        "merge_group.head_sha", "merge_group.head_ref", "merge_group.base_sha", "merge_group.base_ref",
    ],
    [
        "check_run.pull_requests[].number", "check_suite.pull_requests[].number",
    ]);

    private readonly GitHubIngressOptions _options;

    public GitHubEventNormalizer(GitHubIngressOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        _options = options;
    }

    /// <summary>Scans <paramref name="payload"/> once; throws <see cref="JsonException"/> when it is not a JSON object.</summary>
    public async ValueTask<NormalizedGitHubEvent> NormalizeAsync(GitHubDeliveryContext context, Stream payload, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(context);
        ArgumentNullException.ThrowIfNull(payload);
        var capture = await StreamingJsonFieldExtractor.ExtractAsync(
            payload, Plan, _options.MaxJsonTokenBytes, _options.MaxCapturedStringChars, ct).ConfigureAwait(false);
        return Normalize(context, capture);
    }

    private NormalizedGitHubEvent Normalize(GitHubDeliveryContext context, JsonFieldCapture c)
    {
        var action = SafeAction(c.String("action"));
        var repository = c.String("repository.full_name");
        var bound = _options.TryResolveBinding(repository, out var binding);
        var sender = new Author(c.String("sender.login"), c.String("sender.type"), null, _options);
        string? originEffect = null;
        bool terminal = false;
        string eventType;

        var buffer = new ArrayBufferWriter<byte>(1024);
        using (var w = new Utf8JsonWriter(buffer))
        {
            w.WriteStartObject();
            w.WriteString("provider", GitHubIngressOptions.ProviderName);
            w.WriteString("event", context.EventName);
            WriteOptional(w, "action", action);
            w.WriteString("deliveryId", context.DeliveryId);
            w.WriteString("payloadRef", context.PayloadRef);
            w.WriteString("payloadDigest", context.PayloadDigest.Value);
            w.WriteNumber("contentLength", context.ContentLength);
            w.WriteBoolean("signatureVerified", context.SignatureVerified);
            w.WriteString("normalization", c.Truncated ? "truncated" : "complete");
            w.WriteString("trust", "untrusted");
            if (repository is not null)
            {
                w.WriteStartObject("repository");
                WriteOptional(w, "id", c.Int64("repository.id"));
                w.WriteString("fullName", repository);
                WriteOptional(w, "private", c.Bool("repository.private"));
                WriteOptional(w, "defaultBranch", c.String("repository.default_branch"));
                w.WriteEndObject();
            }

            WriteOptional(w, "installationId", c.Int64("installation.id"));
            sender.Write(w, "sender");

            switch (context.EventName)
            {
                case "pull_request":
                    WritePullRequest(w, c);
                    WritePullRequestSummary(w, c);
                    WriteOptional(w, "before", c.String("before"));
                    WriteOptional(w, "after", c.String("after"));
                    bool merged = c.Bool("pull_request.merged") == true;
                    (eventType, terminal) = action switch
                    {
                        "opened" => (EventCatalog.Git.PrCreated, false),
                        "synchronize" => (EventCatalog.Git.PrSynchronized, false),
                        "closed" when merged => (EventCatalog.Git.PrMerged, true),
                        "closed" => (EventCatalog.Git.PrClosed, true),
                        _ => (EventCatalog.Git.PrUpdated, false),
                    };
                    break;

                case "pull_request_review":
                {
                    WritePullRequest(w, c);
                    var author = new Author(c.String("review.user.login"), c.String("review.user.type"), c.String("review.author_association"), _options);
                    var body = author.Sanitize(c.String("review.body"));
                    w.WriteStartObject("review");
                    WriteOptional(w, "id", c.Int64("review.id"));
                    WriteOptional(w, "state", c.String("review.state"));
                    WriteOptional(w, "commitId", c.String("review.commit_id"));
                    WriteOptional(w, "body", body);
                    author.Write(w, "author");
                    w.WriteEndObject();
                    originEffect = author.TrustedBot ? ExtractEffect(body) : null;
                    eventType = action == "submitted" ? EventCatalog.Git.PrReviewSubmitted : EventCatalog.Git.PrUpdated;
                    break;
                }

                case "issue_comment":
                {
                    bool onPullRequest = c.Has("issue.pull_request.url");
                    var author = new Author(c.String("comment.user.login"), c.String("comment.user.type"), c.String("comment.author_association"), _options);
                    var body = author.Sanitize(c.String("comment.body"));
                    w.WriteStartObject("issue");
                    WriteOptional(w, "number", c.Int64("issue.number"));
                    w.WriteBoolean("isPullRequest", onPullRequest);
                    w.WriteEndObject();
                    w.WriteStartObject("comment");
                    WriteOptional(w, "id", c.Int64("comment.id"));
                    WriteOptional(w, "htmlUrl", c.String("comment.html_url"));
                    WriteOptional(w, "body", body);
                    author.Write(w, "author");
                    w.WriteEndObject();
                    originEffect = author.TrustedBot ? ExtractEffect(body) : null;
                    eventType = onPullRequest ? EventCatalog.Git.PrCommented : EventCatalog.Git.IssueCommented;
                    break;
                }

                case "check_run":
                {
                    var appId = c.Int64("check_run.app.id");
                    bool ours = _options.AppId is { } mine && appId == mine;
                    var externalId = c.String("check_run.external_id");
                    w.WriteStartObject("checkRun");
                    WriteOptional(w, "id", c.Int64("check_run.id"));
                    WriteOptional(w, "name", c.String("check_run.name"));
                    WriteOptional(w, "status", c.String("check_run.status"));
                    WriteOptional(w, "conclusion", c.String("check_run.conclusion"));
                    WriteOptional(w, "headSha", c.String("check_run.head_sha"));
                    WriteOptional(w, "externalId", externalId);
                    WriteOptional(w, "appId", appId);
                    WriteOptional(w, "appSlug", c.String("check_run.app.slug"));
                    WriteOptional(w, "checkSuiteId", c.Int64("check_run.check_suite.id"));
                    w.WriteBoolean("fromThisApp", ours);
                    WriteNumbers(w, "pullRequests", c, "check_run.pull_requests[].number");
                    w.WriteEndObject();
                    originEffect = ours && EffectId.TryParse(externalId, out _) ? externalId : null;
                    eventType = $"github.check_run.{action ?? "unknown"}";
                    break;
                }

                case "check_suite":
                {
                    var appId = c.Int64("check_suite.app.id");
                    w.WriteStartObject("checkSuite");
                    WriteOptional(w, "id", c.Int64("check_suite.id"));
                    WriteOptional(w, "status", c.String("check_suite.status"));
                    WriteOptional(w, "conclusion", c.String("check_suite.conclusion"));
                    WriteOptional(w, "headSha", c.String("check_suite.head_sha"));
                    WriteOptional(w, "headBranch", c.String("check_suite.head_branch"));
                    WriteOptional(w, "appId", appId);
                    WriteOptional(w, "appSlug", c.String("check_suite.app.slug"));
                    w.WriteBoolean("fromThisApp", _options.AppId is { } mine && appId == mine);
                    WriteNumbers(w, "pullRequests", c, "check_suite.pull_requests[].number");
                    w.WriteEndObject();
                    eventType = action == "completed" ? EventCatalog.Git.ChecksCompleted : $"github.check_suite.{action ?? "unknown"}";
                    break;
                }

                case "status":
                    w.WriteStartObject("status");
                    WriteOptional(w, "sha", c.String("sha"));
                    WriteOptional(w, "state", c.String("state"));
                    WriteOptional(w, "context", c.String("context"));
                    WriteOptional(w, "targetUrl", c.String("target_url"));
                    w.WriteEndObject();
                    eventType = "github.status";
                    break;

                case "push":
                {
                    bool created = c.Bool("created") == true;
                    bool deleted = c.Bool("deleted") == true;
                    w.WriteStartObject("push");
                    WriteOptional(w, "ref", c.String("ref"));
                    WriteOptional(w, "before", c.String("before"));
                    WriteOptional(w, "after", c.String("after"));
                    w.WriteBoolean("created", created);
                    w.WriteBoolean("deleted", deleted);
                    w.WriteBoolean("forced", c.Bool("forced") == true);
                    WriteOptional(w, "headCommitId", c.String("head_commit.id"));
                    WriteOptional(w, "pusher", c.String("pusher.name"));
                    w.WriteEndObject();
                    // Commit trailers are plain text anyone can write; honour them only on the App's own pushes.
                    originEffect = sender.TrustedBot ? ExtractEffect(c.String("head_commit.message")) : null;
                    eventType = deleted ? EventCatalog.Git.BranchDeleted : created ? EventCatalog.Git.BranchCreated : EventCatalog.Git.Pushed;
                    break;
                }

                case "merge_group":
                    w.WriteStartObject("mergeGroup");
                    WriteOptional(w, "headSha", c.String("merge_group.head_sha"));
                    WriteOptional(w, "headRef", c.String("merge_group.head_ref"));
                    WriteOptional(w, "baseSha", c.String("merge_group.base_sha"));
                    WriteOptional(w, "baseRef", c.String("merge_group.base_ref"));
                    WriteOptional(w, "reason", c.String("reason"));
                    w.WriteEndObject();
                    eventType = $"github.merge_group.{action ?? "unknown"}";
                    break;

                case "ping":
                    eventType = "github.ping";
                    break;

                default:
                    eventType = action is null ? $"github.{context.EventName}" : $"github.{context.EventName}.{action}";
                    break;
            }

            WriteOptional(w, "originEffectId", originEffect);
            w.WriteEndObject();
        }

        var routing = !bound || context.EventName == "ping" ? EventRouting.Ignore : EventRouting.React;
        var envelope = new NoeEventEnvelope(
            EventId: new EventId($"github:{context.DeliveryId}"),
            EventType: eventType,
            ProjectId: binding.ProjectId,
            WorkspaceId: binding.WorkspaceId,
            Source: GitHubIngressOptions.ProviderName,
            OccurredAt: context.ReceivedAt,
            CorrelationId: context.DeliveryId,
            CausationId: null,
            PayloadJson: System.Text.Encoding.UTF8.GetString(buffer.WrittenSpan),
            Routing: routing,
            OriginEffectId: originEffect is null ? null : new EffectId(originEffect),
            CausationDepth: 0,
            IsTerminal: terminal);

        return new NormalizedGitHubEvent(envelope, action, repository, c.Int64("installation.id"), bound, c.Truncated);
    }

    private void WritePullRequest(Utf8JsonWriter w, JsonFieldCapture c)
    {
        var author = new Author(c.String("pull_request.user.login"), c.String("pull_request.user.type"), null, _options);
        bool merged = c.Bool("pull_request.merged") == true;
        w.WriteStartObject("pullRequest");
        WriteOptional(w, "number", c.Int64("pull_request.number") ?? c.Int64("number"));
        WriteOptional(w, "state", c.String("pull_request.state"));
        WriteOptional(w, "draft", c.Bool("pull_request.draft"));
        w.WriteBoolean("merged", merged);
        // For an unmerged PR, merge_commit_sha is GitHub's test merge, not a landed commit.
        if (merged)
            WriteOptional(w, "mergeCommitSha", c.String("pull_request.merge_commit_sha"));
        WriteOptional(w, "nodeId", c.String("pull_request.node_id"));
        WriteOptional(w, "htmlUrl", c.String("pull_request.html_url"));
        WriteOptional(w, "title", author.Sanitize(c.String("pull_request.title")));
        WriteOptional(w, "headSha", c.String("pull_request.head.sha"));
        WriteOptional(w, "headRef", c.String("pull_request.head.ref"));
        WriteOptional(w, "headRepository", c.String("pull_request.head.repo.full_name"));
        WriteOptional(w, "baseSha", c.String("pull_request.base.sha"));
        WriteOptional(w, "baseRef", c.String("pull_request.base.ref"));
        author.Write(w, "author");
        w.WriteEndObject();
    }

    /// <summary>
    /// The flat fields the catalog's <c>pr.*</c> payloads use, which <c>DefaultPrFlow</c> filters on
    /// (<c>/payload/draft</c>) and reads (<c>prNumber</c>, <c>headSha</c>, <c>baseSha</c>), written beside the unchanged
    /// nested <c>pullRequest</c> object (T10 gap #3). Each is omitted when GitHub omitted its source field.
    /// </summary>
    private static void WritePullRequestSummary(Utf8JsonWriter w, JsonFieldCapture c)
    {
        WriteOptional(w, "prNumber", c.Int64("pull_request.number") ?? c.Int64("number"));
        WriteOptional(w, "draft", c.Bool("pull_request.draft"));
        WriteOptional(w, "headSha", c.String("pull_request.head.sha"));
        WriteOptional(w, "baseSha", c.String("pull_request.base.sha"));
    }

    private static string? ExtractEffect(string? text) =>
        NoeEffectMarker.TryExtractEffectId(text, out var id) && EffectId.TryParse(id, out _) ? id : null;

    private static string? SafeAction(string? action) =>
        action is null ? null : GitHubWebhookHeaders.IsWellFormedEventName(action) ? action : "unknown";

    private static void WriteOptional(Utf8JsonWriter w, string name, string? value)
    {
        if (value is not null)
            w.WriteString(name, value);
    }

    private static void WriteOptional(Utf8JsonWriter w, string name, long? value)
    {
        if (value is { } number)
            w.WriteNumber(name, number);
    }

    private static void WriteOptional(Utf8JsonWriter w, string name, bool? value)
    {
        if (value is { } flag)
            w.WriteBoolean(name, flag);
    }

    private static void WriteNumbers(Utf8JsonWriter w, string name, JsonFieldCapture c, string path)
    {
        w.WriteStartArray(name);
        if (c.TryGetArray(path, out var values) && values is not null)
        {
            foreach (var value in values)
            {
                if (value.AsInt64 is { } number)
                    w.WriteNumberValue(number);
            }
        }

        w.WriteEndArray();
    }

    /// <summary>The author of untrusted text, with the trust facts the router and answer gate need.</summary>
    private readonly struct Author(string? login, string? type, string? association, GitHubIngressOptions options)
    {
        public bool IsBot => string.Equals(type, "Bot", StringComparison.Ordinal)
            || (login?.EndsWith("[bot]", StringComparison.OrdinalIgnoreCase) ?? false);

        public bool TrustedBot => login is not null && options.TrustedBotLogins.Contains(login);

        /// <summary>Allowlisted answerers only; repository permission is checked authoritatively by the consumer.</summary>
        public bool Allowlisted => WebhookPayloadHygiene.IsAuthorizedGitHubAnswerer(login, null, options.CollaboratorAllowlist, IsBot);

        public string? Sanitize(string? text) =>
            text is null ? null : WebhookPayloadHygiene.NeutralizeSpoofedMarkers(text, login, options.TrustedBotLogins);

        public void Write(Utf8JsonWriter w, string name)
        {
            if (login is null)
                return;
            w.WriteStartObject(name);
            w.WriteString("login", login);
            WriteOptional(w, "type", type);
            WriteOptional(w, "association", association);
            w.WriteBoolean("isBot", IsBot);
            w.WriteBoolean("trustedBot", TrustedBot);
            w.WriteBoolean("allowlisted", Allowlisted);
            w.WriteEndObject();
        }
    }
}
