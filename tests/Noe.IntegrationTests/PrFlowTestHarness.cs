using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Events;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Agents.Orchestration;
using Noe.Authority.ModeA;
using Noe.Contracts.Agents;
using Noe.Contracts.Events;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Data.Configurations;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.Events.Bus;
using Noe.Events.Catalog;
using Noe.Events.Execution;
using Noe.Events.Replay;
using Noe.Events.Runtime;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.GitHub.Evidence;
using Noe.GitHub.Ingress;
using Noe.GitHub.Merge;
using Noe.GitHub.Verification;
using Noe.Ledger;
using Noe.Policy.Engine;
using Noe.Policy.Parsing;
using Noe.Policy.Service;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Providers.Profiles;
using Noe.Providers.Routing;
using Noe.Queues.Engine;
using ContractRole = Noe.Contracts.Agents.SpecialistRole;
using PolicyCapability = Noe.Contracts.Policy.Capability;

namespace Noe.IntegrationTests;

/// <summary>Per-harness knobs for the negative scenarios (handler grants and activation).</summary>
internal sealed record PrFlowOptions
{
    public IReadOnlyList<PolicyCapability>? Grants { get; init; }

    public HandlerActivationStatus Activation { get; init; } = HandlerActivationStatus.AutoEnabled;
}

/// <summary>
/// T10 end-to-end PR flow harness. Everything durable lives in one file-backed temp <c>noe.db</c> that survives a
/// simulated crash: the real D04 writer, D05 queue engine, D07 ledger, N05 Mode A authority log, V03 durable handler
/// tables, G01 inbox and the merge intents. The trusted host glue that production wires in <c>Noe.Host</c> is
/// reproduced here as explicit pumps (inbox → bus, events → router, handler_runs → executor, ledger outbox →
/// proof_of_work.verified, merge queue → G02c). GitHub is an in-process HTTP fake backed by a real local Git repository;
/// the LLM is a deterministic <see cref="DelegateBranchRunner"/>. Nothing touches the network.
/// </summary>
internal sealed class PrFlowHarness : IAsyncDisposable
{
    public static readonly DateTimeOffset Start = new(2026, 12, 19, 10, 0, 0, TimeSpan.Zero); // Saturday, off-peak.
    public static readonly ProjectId Project = new("proj-t10");
    public static readonly WorkspaceId Workspace = new("ws-t10");
    public static readonly HandlerId PrFlow = new(DefaultHandlers.DefaultPrFlowName);
    public static readonly PeerId Anchor = new("anchor");
    public static readonly TimeSpan LeaseVisibility = TimeSpan.FromMinutes(10);
    public const string Repository = "octo/noe-app";
    public const string BaseBranch = "main";
    public const string TopicBranch = "noe/topic";
    public const int PrNumber = 7;
    public const string WebhookSecret = "t10-webhook-secret";
    public const string BotLogin = "noe-app[bot]";
    public const long AppId = 777;
    public const long InstallationId = 42;
    public const string CheckName = "build";

    public static readonly PolicyCapability[] DefaultGrants =
    [
        new("gates.run"), new("dispatch", "qa"), new("dispatch", "review"), new("dispatch", "coding"), new("merge.request"),
        new("bot.postSummary"), new("bot.askUser"), new("emit", "custom.*"),
    ];

    private static readonly HandlerCapability[] Manifest =
    [
        HandlerCapability.RunGates, HandlerCapability.DispatchSpecialist, HandlerCapability.RequestMerge,
        HandlerCapability.AskUser, HandlerCapability.EmitCustomEvent,
    ];

    private static readonly string[] SubscribedEvents =
    [
        EventCatalog.Git.PrCreated, "pr.checks_failed", EventCatalog.Work.ProofOfWorkVerified, EventCatalog.Git.PrMerged,
        "branch.checks_failed", EventCatalog.Git.PrCommented,
    ];

    private static readonly Lazy<string> PrivateKeyPem = new(() =>
    {
        using var rsa = RSA.Create(2048);
        return rsa.ExportRSAPrivateKeyPem();
    });

    private static readonly Lazy<string> MergeIntentsDdl = new(() =>
    {
        using var model = new MergeIntentSchema();
        return model.Database.GenerateCreateScript();
    });

    private readonly DirectoryInfo _root;
    private readonly PrFlowOptions _options;
    private readonly HashSet<EventId> _routed = [];
    private PrFlowStack? _stack;

    private PrFlowHarness(PrFlowOptions options)
    {
        _options = options;
        _root = Directory.CreateTempSubdirectory("noe-t10-");
        Directory.CreateDirectory(DataDirectory);
        Git = new LocalGitRepo(_root.FullName, Path.Combine(_root.FullName, "repo"));
        GitHub = new FakeGitHub(Git, Clock);
        Llm = new FakeLlm(Git);
        Bridge = new HarnessBridge(this);
        Repositories.Register(Project, Git.Path);
        IngressOptions = new GitHubIngressOptions
        {
            PayloadDirectory = Path.Combine(_root.FullName, "payloads"),
            WebhookSecrets = [WebhookSecret],
            AppId = AppId,
        };
        IngressOptions.TrustedBotLogins.Add(BotLogin);
        IngressOptions.RepositoryBindings[Repository] = new GitHubRepositoryBinding(Project, Workspace);
    }

    public FakeTimeProvider Clock { get; } = new(Start);

    public LocalGitRepo Git { get; }

    public FakeGitHub GitHub { get; }

    public FakeLlm Llm { get; }

    public HarnessBridge Bridge { get; }

    public ThreadId Thread { get; } = ThreadId.New();

    public InMemoryAdminPolicyStore Admin { get; } = new();

    public InMemoryHandlerManifestStore Manifests { get; } = new();

    public InMemoryRoundPolicyContextStore RoundContexts { get; } = new();

    public InMemoryProjectRepositoryLocator Repositories { get; } = new();

    public HarnessFreeze Freeze { get; } = new();

    public GitHubIngressOptions IngressOptions { get; }

    public GitRevision InitialBase { get; private set; }

    public HandlerVersionId VersionId { get; private set; }

    /// <summary>Paused merge worker: merge.request items stay queued so a test can move the base first.</summary>
    public bool PauseMergeWorker { get; set; }

    public ConcurrentDictionary<EventId, EventRoutingResult> Routings { get; } = new();

    public ConcurrentQueue<NoeEventEnvelope> DeliveredEvents { get; } = new();

    public ConcurrentQueue<MergeOutcome> MergeOutcomes { get; } = new();

    public ConcurrentQueue<EventHandlerRunRecord> ScheduledRuns { get; } = new();

    public ConcurrentQueue<EvidenceCheckResult> CheckRuns { get; } = new();

    public ConcurrentQueue<EffectId> OriginatedComments { get; } = new();

    public PrFlowStack Stack => _stack ?? throw new InvalidOperationException("The stack is closed.");

    public string DataDirectory => Path.Combine(_root.FullName, "data");

    public string DatabasePath => Path.Combine(DataDirectory, "noe.db");

    /// <summary>
    /// The first TypeScript transpile of the default flow warms the in-process TS compiler (seconds). Doing it once,
    /// off the critical path, keeps parallel tests from each re-running it behind the compiler's lock.
    /// </summary>
    private static readonly Lazy<Task> FlowTranspile = new(
        static () => Task.Run(static () => EventScriptCompiler.Compile(DefaultHandlers.DefaultPrFlow)),
        LazyThreadSafetyMode.ExecutionAndPublication);

    public static async Task<PrFlowHarness> CreateAsync(PrFlowOptions? options = null)
    {
        var transpiled = FlowTranspile.Value;
        var harness = new PrFlowHarness(options ?? new PrFlowOptions());
        try
        {
            harness.InitialBase = await harness.Git.InitAsync(TrustedBaseFiles());
            harness.GitHub.SetMainTip(harness.InitialBase.Value);
            // Admin grants change the effective policy digest, so they are fixed before any round is opened.
            await harness.Admin.SetOverrideAsync(Project, new AdminPolicyOverride(
                GrantedHandlerCapabilities: new Dictionary<HandlerId, IReadOnlyList<PolicyCapability>>
                {
                    [PrFlow] = options?.Grants ?? DefaultGrants,
                }), CancellationToken.None);
            await harness.OpenAsync();
            await transpiled;
            var version = await harness.Stack.Executor.PublishVersionAsync(PrFlow, Project, DefaultHandlers.DefaultPrFlow, activate: true);
            harness.VersionId = version.VersionId;
            await harness.Manifests.RegisterAsync(
                new HandlerManifestRecord(
                    version.VersionId, PrFlow, Project,
                    new HandlerCapabilityManifest(PrFlow.Value, version.Version.ToString(CultureInfo.InvariantCulture), Manifest),
                    HandlerProposalOrigin.OwnerApproved, harness._options.Activation),
                CancellationToken.None);
            harness.RegisterSubscription();
            return harness;
        }
        catch
        {
            await harness.DisposeAsync();
            throw;
        }
    }

    /// <summary>The trusted base: merge policy, one argv-only required check, and a CI workflow.</summary>
    public static Dictionary<string, string?> TrustedBaseFiles() => new()
    {
        [".noe/policy.toml"] = $$"""
            schema = 2
            [merge]
            auto_merge = true
            method = "squash"
            prefer_merge_queue = false
            require_strict_up_to_date = true
            max_update_attempts = 3
            required_checks = ["{{CheckName}}"]
            [checks.{{CheckName}}]
            command = ["git", "rev-parse", "HEAD"]
            timeout_minutes = 1
            """,
        [".github/workflows/ci.yml"] = "name: ci\non: [pull_request]\njobs: {}\n",
        ["README.md"] = "# noe-app\n",
    };

    // ------------------------------------------------------------------ stack lifecycle

    public async Task OpenAsync()
    {
        if (_stack is not null)
            throw new InvalidOperationException("The stack is already open.");
        _stack = await PrFlowStack.OpenAsync(this);
        RegisterSubscription();
    }

    /// <summary>Simulates a process kill: the stack is torn down without settling anything in flight.</summary>
    public async Task CrashAsync()
    {
        var stack = Interlocked.Exchange(ref _stack, null) ?? throw new InvalidOperationException("The stack is closed.");
        await stack.DisposeAsync();
        SqliteConnection.ClearAllPools();
    }

    /// <summary>Reopens on the same file-backed database, then runs the host's restart recovery.</summary>
    public async Task<IReadOnlyList<ReconcileResult>> ReopenAsync()
    {
        await OpenAsync();
        Clock.Advance(TimeSpan.FromMinutes(12));
        await Stack.Queue.RecoverExpiredLeasesAsync();
        return await ReconcileInFlightEffectsAsync();
    }

    /// <summary>Startup recovery: every effect left dispatched is observed remotely, never re-dispatched.</summary>
    public async Task<IReadOnlyList<ReconcileResult>> ReconcileInFlightEffectsAsync()
    {
        var results = new List<ReconcileResult>();
        foreach (var effect in await UnsettledAsync())
        {
            if (effect.EffectState is EffectState.Dispatched or EffectState.OutcomeUnknown &&
                effect.EffectKind == GitHubMergeReconciler.Kind)
                results.Add(await Stack.Ledger.ReconcileAsync(effect.EffectId));
        }

        return results;
    }

    public async Task<IReadOnlyList<EffectRecord>> UnsettledAsync()
    {
        var effects = new List<EffectRecord>();
        await foreach (var effect in Stack.Ledger.ListUnsettledAsync())
            effects.Add(effect);
        return effects;
    }

    private void RegisterSubscription()
    {
        if (_stack is null || VersionId == default)
            return;
        _stack.Bus.RegisterSubscription(new EventSubscription(
            "sub-default-pr-flow", PrFlow, VersionId, Project, SubscribedEvents));
    }

    public async ValueTask DisposeAsync()
    {
        if (_stack is { } stack)
        {
            _stack = null;
            await stack.DisposeAsync();
        }

        SqliteConnection.ClearAllPools();
        try
        {
            _root.Delete(recursive: true);
        }
        catch (IOException)
        {
            // A Git child process may still hold a handle for a moment; the OS temp cleaner reclaims the rest.
        }
        catch (UnauthorizedAccessException)
        {
        }
    }

    // ------------------------------------------------------------------ A03: PM → Coding → QA + Review before the PR

    /// <summary>Runs the A03 work item through the fake LLM; the Coding branch commits <paramref name="files"/>.</summary>
    public async Task<WorkItemRunResult> RunWorkItemAsync(IReadOnlyDictionary<string, string?> files, string title)
    {
        Llm.CodingFiles = files;
        Llm.CodingMessage = title;
        var registry = SpecialistRegistryService.CreateDefault(Clock);
        var options = new FanOutDispatcherOptions();
        var dispatcher = new FanOutDispatcher(registry, FlashRouter.CreateDefault(Clock),
            new WorktreeMutationLeaseManager(timeProvider: Clock), Llm.CreateRunner(), options, timeProvider: Clock);
        var orchestrator = new WorkItemOrchestrator(registry, dispatcher, options, Clock);
        var item = new WorkItemDescriptor(
            WorkItemId.New(), Workspace, Project, [], Thread, title, title, WorkItemState.Open, null, null, null, null,
            OwnerEpoch.New(), Clock.GetUtcNow(), Clock.GetUtcNow());
        return await orchestrator.RunAsync(item, title);
    }

    /// <summary>Runs the work item, then opens the PR on the fake GitHub for the coded branch.</summary>
    public async Task<GitRevision> CodeAndOpenPullRequestAsync(IReadOnlyDictionary<string, string?> files, string title)
    {
        var result = await RunWorkItemAsync(files, title);
        if (result.Outcome != WorkItemOutcomeKind.Completed || result.FinalState != WorkItemState.ReadyToMerge)
            throw new InvalidOperationException($"Work item did not complete: {result.Outcome} {result.Summary}");
        var head = Llm.CodedHead ?? throw new InvalidOperationException("Coding did not commit.");
        GitHub.OpenPullRequest(PrNumber, TopicBranch, head.Value, title);
        return head;
    }

    // ------------------------------------------------------------------ G01: POST /hooks/github

    public async Task<WebhookResponse> PostWebhookAsync(string deliveryId, string eventName, byte[] body,
        string? signingSecret = WebhookSecret)
    {
        var context = new DefaultHttpContext();
        context.Request.Method = "POST";
        context.Request.Path = "/hooks/github";
        context.Request.Body = new MemoryStream(body);
        context.Request.ContentLength = body.Length;
        context.Request.Headers[GitHubWebhookHeaders.Delivery] = deliveryId;
        context.Request.Headers[GitHubWebhookHeaders.Event] = eventName;
        context.Request.Headers[GitHubWebhookHeaders.ContentType] = "application/json";
        if (signingSecret is not null)
            context.Request.Headers[GitHubWebhookHeaders.Signature256] = GitHubWebhookHeaders.ComputeSignature(body, signingSecret);

        var result = await GitHubWebhookEndpoint.HandleAsync(context, Stack.Ingress, IngressOptions, CancellationToken.None);
        context.Response.Body = new MemoryStream();
        await using var services = new ServiceCollection().AddLogging().BuildServiceProvider();
        context.RequestServices = services;
        await result.ExecuteAsync(context);
        context.Response.Body.Position = 0;
        var text = await new StreamReader(context.Response.Body).ReadToEndAsync();
        return new WebhookResponse(context.Response.StatusCode, text);
    }

    public byte[] PullRequestOpenedPayload(string? title = null) => Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new
    {
        action = "opened",
        number = GitHub.Number,
        pull_request = new
        {
            number = GitHub.Number,
            state = "open",
            draft = false,
            merged = false,
            node_id = "PR_t10",
            title = title ?? GitHub.Title,
            html_url = $"https://github.com/{Repository}/pull/{GitHub.Number}",
            head = new { sha = GitHub.HeadSha, @ref = GitHub.HeadRef, repo = new { full_name = Repository } },
            @base = new { sha = GitHub.BaseSha, @ref = BaseBranch },
            user = new { login = "noe-app[bot]", type = "Bot" },
        },
        repository = new { id = 1, full_name = Repository, @private = true, default_branch = BaseBranch },
        installation = new { id = InstallationId },
        sender = new { login = BotLogin, type = "Bot", id = 9 },
    }));

    public static byte[] IssueCommentPayload(string login, string userType, string body) => Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new
    {
        action = "created",
        issue = new { number = PrNumber, user = new { login = "octocat" }, pull_request = new { url = $"https://api.github.com/repos/{Repository}/pulls/{PrNumber}" } },
        comment = new
        {
            id = 4242,
            body,
            html_url = $"https://github.com/{Repository}/pull/{PrNumber}#issuecomment-4242",
            author_association = "NONE",
            user = new { login, type = userType },
        },
        repository = new { id = 1, full_name = Repository, @private = true },
        installation = new { id = InstallationId },
        sender = new { login, type = userType },
    }));

    // ------------------------------------------------------------------ trusted host pumps

    /// <summary>Drains every host queue until the system is quiescent.</summary>
    public async Task<int> PumpAsync(CancellationToken ct = default)
    {
        var total = 0;
        for (var pass = 0; pass < 64; pass++)
        {
            var progressed = await DrainInboxAsync(ct);
            progressed += await DrainEventsAsync(ct);
            progressed += await DrainHandlerRunsAsync(ct);
            progressed += await DispatchVerifiedOutboxAsync(ct);
            progressed += await DrainMergeQueueAsync(ct);
            if (progressed == 0)
                return total;
            total += progressed;
        }

        throw new InvalidOperationException("The PR flow did not quiesce.");
    }

    /// <summary>G01 inbox → (trusted round opening + catalog projection) → V01 bus publish.</summary>
    private async Task<int> DrainInboxAsync(CancellationToken ct)
    {
        var processed = 0;
        foreach (var lease in await Stack.Queue.DequeueAsync(GitHubInboxStore.InboxQueue, QueueLane.Default, 16, LeaseVisibility, ct))
        {
            var envelope = GitHubInboxItem.Parse(lease.PayloadJson).Envelope;
            if (envelope.Routing != EventRouting.Ignore)
            {
                if (envelope.EventType == EventCatalog.Git.PrCreated)
                    envelope = await ProjectPullRequestOpenedAsync(envelope, ct);
                await PublishTrustedAsync(envelope, ct);
            }

            await Stack.Queue.AckAsync(lease, ct);
            processed++;
        }

        return processed;
    }

    /// <summary>
    /// The normalizer nests PR fields under <c>pullRequest</c>; the catalog's <c>pr.created</c> (and DefaultPrFlow)
    /// reads flat <c>prNumber/headSha/baseSha/baseRef/draft</c>. No production projector exists yet (reported gap), so
    /// the harness projects here — and, as the trusted host, opens the VerificationRound before any handler runs.
    /// </summary>
    private async Task<NoeEventEnvelope> ProjectPullRequestOpenedAsync(NoeEventEnvelope envelope, CancellationToken ct)
    {
        var payload = JsonNode.Parse(envelope.PayloadJson)!.AsObject();
        var pr = payload["pullRequest"]!.AsObject();
        var number = pr["number"]!.GetValue<int>();
        var head = pr["headSha"]!.GetValue<string>();
        var @base = pr["baseSha"]!.GetValue<string>();
        payload["prNumber"] = number;
        payload["headSha"] = head;
        payload["baseSha"] = @base;
        payload["baseRef"] = pr["baseRef"]!.GetValue<string>();
        payload["headRef"] = pr["headRef"]!.GetValue<string>();
        payload["draft"] = pr["draft"]?.GetValue<bool>() ?? false;
        await OpenRoundAsync(number, new GitRevision(head), new GitRevision(@base), ct);
        return envelope with { PayloadJson = payload.ToJsonString() };
    }

    public async Task<EventRoutingResult> PublishTrustedAsync(NoeEventEnvelope envelope, CancellationToken ct = default)
    {
        _routed.Add(envelope.EventId);
        DeliveredEvents.Enqueue(envelope);
        var routed = await Stack.Bus.PublishAsync(envelope, EventEmitterKind.TrustedRuntime, ct);
        Routings[envelope.EventId] = routed;
        return routed;
    }

    /// <summary>Events enqueued inside a write unit (e.g. G02d's pr.merged) are routed from the durable events queue.</summary>
    private async Task<int> DrainEventsAsync(CancellationToken ct)
    {
        var processed = 0;
        foreach (var lease in await Stack.Queue.DequeueAsync(EventBusQueues.Events, QueueLane.Default, 32, LeaseVisibility, ct))
        {
            var envelope = JsonSerializer.Deserialize<NoeEventEnvelope>(lease.PayloadJson, NoeJsonConventions.Options)!;
            if (_routed.Add(envelope.EventId))
            {
                DeliveredEvents.Enqueue(envelope);
                Routings[envelope.EventId] = await Stack.Bus.Router.RouteAsync(envelope, ct);
                processed++;
            }

            await Stack.Queue.AckAsync(lease, ct);
        }

        return processed;
    }

    /// <summary>V01 router dispatches and V03 run items share <c>handler_runs</c>; V01 items are admitted to V03 here.</summary>
    private async Task<int> DrainHandlerRunsAsync(CancellationToken ct)
    {
        var processed = 0;
        foreach (var lane in new[] { QueueLane.Housekeeping, QueueLane.Control, QueueLane.Default })
        {
            while (true)
            {
                var leases = await Stack.Queue.DequeueAsync(EventBusQueues.HandlerRuns, lane, 1, LeaseVisibility, ct);
                if (leases.Count == 0)
                    break;
                foreach (var lease in leases)
                {
                    processed++;
                    if (JsonNode.Parse(lease.PayloadJson) is JsonObject payload && payload.ContainsKey("kind"))
                    {
                        await Stack.Executor.ProcessLeaseAsync(lease, ct);
                        continue;
                    }

                    var dispatch = JsonSerializer.Deserialize<HandlerDispatchPayload>(lease.PayloadJson, NoeJsonConventions.Options)!;
                    foreach (var evt in dispatch.Events)
                    {
                        foreach (var run in await Stack.Executor.ScheduleAsync(dispatch.VersionId, evt, null, ct))
                            ScheduledRuns.Enqueue(run);
                    }
                    await Stack.Queue.AckAsync(lease, ct);
                }
            }
        }

        return processed;
    }

    /// <summary>G02b outbox: each planned <c>proof_of_work.verified</c> effect is published once and confirmed.</summary>
    public async Task<int> DispatchVerifiedOutboxAsync(CancellationToken ct = default)
    {
        var processed = 0;
        foreach (var effect in await UnsettledAsync())
        {
            if (effect.EffectKind != VerificationRoundCoordinator.VerifiedEffectKind)
                continue;
            var key = new RoundKey(JsonNode.Parse(effect.PayloadJson)!["roundKey"]!.GetValue<string>());
            var round = await Stack.RoundStore.GetAsync(key, ct) ?? throw new InvalidOperationException("Verified effect without a round.");
            if (effect.EffectState == EffectState.Planned)
                await Stack.Ledger.MarkDispatchedAsync(effect.EffectId, Stack.CurrentTerm(), ct);
            var snapshot = round.Snapshot;
            var payload = new JsonObject
            {
                ["prNumber"] = snapshot.PrNumber,
                ["headSha"] = snapshot.HeadSha.Value,
                ["baseSha"] = snapshot.BaseSha.Value,
                ["baseRef"] = BaseBranch,
                ["roundKey"] = key.Value,
                ["repository"] = snapshot.RepositoryId,
            };
            var envelope = new NoeEventEnvelope(new EventId($"pow:{key.Value}"), EventCatalog.Work.ProofOfWorkVerified, Project,
                Workspace, "noe.verification", Clock.GetUtcNow(), key.Value, null, payload.ToJsonString(), EventRouting.React);
            await PublishTrustedAsync(envelope, ct);
            await Stack.Ledger.ConfirmAsync(effect.EffectId, new ExternalReceipt(new JsonObject { ["eventId"] = envelope.EventId.Value }.ToJsonString()), ct);
            processed++;
        }

        return processed;
    }

    /// <summary>The trusted G02c worker: rebuilds the request from the authoritative round, never from handler input.</summary>
    private async Task<int> DrainMergeQueueAsync(CancellationToken ct)
    {
        if (PauseMergeWorker)
            return 0;
        var processed = 0;
        foreach (var lease in await Stack.Queue.DequeueAsync(NoeMergeExecutor.MergeQueue, QueueLane.Default, 1, LeaseVisibility, ct))
        {
            processed++;
            var payload = JsonNode.Parse(lease.PayloadJson)!.AsObject();
            MergeRequest? request;
            if (payload["kind"]?.GetValue<string>() == "merge.request")
            {
                var asked = payload["request"]!.AsObject();
                var round = await Stack.RoundStore.GetAsync(new RoundKey(asked["roundKey"]!.GetValue<string>()), ct);
                request = round is null ? null : MergeRequestFor(round, lease.AuthorityTerm) with
                {
                    ExpectedHeadSha = new GitRevision(asked["expectedHeadSha"]!.GetValue<string>()),
                };
            }
            else
            {
                request = JsonSerializer.Deserialize<MergeRequest>(lease.PayloadJson, NoeJsonConventions.Options);
            }

            if (request is not null)
            {
                var outcome = await Stack.Merge.ExecuteMergeAsync(request, ct);
                if (outcome.IsSuccess)
                    MergeOutcomes.Enqueue(outcome.Value);
            }

            await Stack.Queue.AckAsync(lease, ct);
        }

        return processed;
    }

    public MergeRequest MergeRequestFor(VerificationRound round, AuthorityTerm? term = null)
    {
        var snapshot = round.Snapshot;
        return new MergeRequest(RequestId.New(), snapshot.ProjectId, snapshot.RepositoryId, snapshot.PrNumber, BaseBranch,
            snapshot.RoundKey, snapshot.HeadSha, snapshot.BaseSha, snapshot.PolicyDigest, term ?? Stack.CurrentTerm(), false, null,
            Clock.GetUtcNow());
    }

    // ------------------------------------------------------------------ G02a/G02b: trusted round + evidence

    /// <summary>Opens (or returns) the round for this PR head and base, with protected paths from the real diff.</summary>
    public async Task<VerificationRound> OpenRoundAsync(int prNumber, GitRevision head, GitRevision @base, CancellationToken ct = default)
    {
        var latest = await LatestRoundAsync(prNumber, ct);
        if (latest is { } existing && existing.Snapshot.HeadSha == head && existing.Snapshot.BaseSha == @base)
            return existing;
        var policy = await Stack.Policy.GetEffectiveAsync(Project, @base, ct);
        var number = (latest?.Snapshot.Round ?? 0) + 1;
        var key = RoundKey.Create(Project, Repository, prNumber, head, @base, policy.Digest, number);
        await RoundContexts.RegisterAsync(new RoundPolicyContext(key, Project, @base), ct);
        var changed = await Git.ChangedPathsAsync(@base, head);
        var paths = await Stack.Policy.EvaluateProtectedPathsAsync(key, changed, ct);
        var tree = EvidenceWorktree.TreeDigest(await Git.GitAsync("rev-parse", head.Value + "^{tree}"));
        var decision = await Stack.Rounds.OpenAsync(policy, Repository, prNumber, number, head, tree, false, paths.Triggered, ct);
        return decision.Round;
    }

    public async Task<VerificationRound?> LatestRoundAsync(int prNumber = PrNumber, CancellationToken ct = default)
    {
        var key = await ScalarAsync(
            "SELECT round_key FROM t10_verification_latest WHERE project_id = $p AND repository_id = $r AND pr_number = $n",
            ("$p", Project.Value), ("$r", Repository), ("$n", prNumber));
        return key is string text ? await Stack.RoundStore.GetAsync(new RoundKey(text), ct) : null;
    }

    private async Task<VerificationRound> RoundForAsync(int prNumber, string headSha, CancellationToken ct)
    {
        var round = await LatestRoundAsync(prNumber, ct) ?? throw new HostCallFailedException("round", "no active verification round");
        if (round.Snapshot.HeadSha.Value != headSha)
            throw new HostCallFailedException("round", "the requested head is not the active round's head");
        return round;
    }

    /// <summary>G02a on the real clean worktree; the result (with its CAS receipt) is recorded once per round.</summary>
    public async Task<VerificationDecision> RunGatesAsync(RoundBinding binding, CancellationToken ct = default)
    {
        var current = (await Stack.RoundStore.GetAsync(binding.RoundKey, ct))!;
        if (current.CheckResults.Any(c => c.CheckName == CheckName))
            return new VerificationDecision(current, VerificationReason.None);
        var results = await Stack.Evidence.RunRequiredChecksAsync(Project, binding.RoundKey, binding.HeadSha, [CheckName], ct);
        if (!results.IsSuccess)
            throw new HostCallFailedException("gates.run", results.Error!.Message);
        VerificationDecision? decision = null;
        foreach (var result in results.Value)
        {
            CheckRuns.Enqueue(result);
            decision = await Stack.Rounds.RecordCheckAsync(binding, result, 1, ct);
        }

        return decision!;
    }

    /// <summary>One QA or Review specialist through A03 fan-out with the fake LLM, recorded as round evidence.</summary>
    public async Task<VerificationDecision> RunSpecialistAsync(RoundBinding binding, ContractRole role, CancellationToken ct = default)
    {
        var kind = role == ContractRole.Qa ? EvidenceKind.Qa : EvidenceKind.Review;
        var current = (await Stack.RoundStore.GetAsync(binding.RoundKey, ct))!;
        if (current.Snapshot.Evidence.Any(e => e.Kind == kind && e.HeadSha == binding.HeadSha))
            return new VerificationDecision(current, VerificationReason.None);

        var registry = SpecialistRegistryService.CreateDefault(Clock);
        var dispatcher = new FanOutDispatcher(registry, FlashRouter.CreateDefault(Clock),
            new WorktreeMutationLeaseManager(timeProvider: Clock), Llm.CreateRunner(), timeProvider: Clock);
        var request = new FanOutRequest(RequestId.New(), WorkItemId.New(), Project, Thread, OwnerEpoch.New(),
            FanOutBranchMode.Parallel, FanOutCompletionMode.All, null, maxDepth: 3, causationDepth: 1,
            [new FanOutBranchSpec($"{role.ToString().ToLowerInvariant()}-pr{current.Snapshot.PrNumber}", role,
                BuiltInModelProfiles.FlashCode, $"{role} PR #{current.Snapshot.PrNumber} at {binding.HeadSha.Value}",
                FanOutIsolation.Shared, null, ["**"], [], false, 2)],
            Clock.GetUtcNow());
        var dispatched = await dispatcher.DispatchDetailedAsync(request, new FanOutExecutionOptions(), ct: ct);
        if (!dispatched.IsSuccess)
            throw new HostCallFailedException("specialist.dispatch", dispatched.Error!.Message);
        var branch = dispatched.Value.Status.Branches[0];
        var verdict = branch.OutputPort == "pass" ? EvidenceVerdict.Passed : EvidenceVerdict.Failed;
        var evidence = new EvidenceRecord(EvidenceId.New(), binding.RoundKey, kind, $"{role} by fake LLM", 1, binding.HeadSha,
            current.TreeDigest, binding.PolicyDigest, Sha256Digest.Compute("fake-llm-env"), verdict, [], null, Clock.GetUtcNow());
        return await Stack.Rounds.RecordEvidenceAsync(binding, evidence, null, ct);
    }

    /// <summary>The trusted host verifying the current PR head without a handler (rounds after update-branch).</summary>
    public async Task<VerificationRound> VerifyCurrentHeadAsync(CancellationToken ct = default)
    {
        var round = await OpenRoundAsync(GitHub.Number, new GitRevision(GitHub.HeadSha), new GitRevision(GitHub.BaseSha), ct);
        await RunGatesAsync(round.Binding, ct);
        await RunSpecialistAsync(round.Binding, ContractRole.Qa, ct);
        await RunSpecialistAsync(round.Binding, ContractRole.Review, ct);
        return (await Stack.RoundStore.GetAsync(round.Binding.RoundKey, ct))!;
    }

    // ------------------------------------------------------------------ host-call effects (bridged from V03)

    internal async ValueTask<JsonNode?> InvokeEffectAsync(HostCall call, CancellationToken ct)
    {
        switch (call.Operation)
        {
            case "gates.run":
            {
                var round = await RoundForAsync(Int(call, "prNumber"), Str(call, "headSha"), ct);
                var decision = await RunGatesAsync(round.Binding, ct);
                var check = decision.Round.CheckResults.First(c => c.CheckName == CheckName);
                return new JsonObject { ["roundKey"] = round.Binding.RoundKey.Value, ["passed"] = check.Passed, ["evidenceId"] = check.EvidenceId.Value };
            }

            case "specialist.dispatch":
            {
                var role = Str(call, "role") switch
                {
                    "qa" => ContractRole.Qa,
                    "review" => ContractRole.Review,
                    var other => throw new HostCallFailedException(call.Operation, $"role '{other}' is not wired in the T10 harness"),
                };
                var round = await RoundForAsync(Int(call, "prNumber"), Str(call, "headSha"), ct);
                var decision = await RunSpecialistAsync(round.Binding, role, ct);
                return new JsonObject { ["roundKey"] = round.Binding.RoundKey.Value, ["state"] = decision.Snapshot.VerificationState.ToString() };
            }

            case "bot.postSummary":
                return await PostSummaryAsync(call, ct);

            case "emit":
            {
                var type = Str(call, "type");
                var payload = call.Arguments["payload"]?.ToJsonString() ?? "{}";
                var envelope = new NoeEventEnvelope(new EventId("emit:" + call.Identity.Value), type, Project, Workspace,
                    "handler:" + PrFlow.Value, Clock.GetUtcNow(), null, null, payload, EventRouting.React);
                _routed.Add(envelope.EventId);
                DeliveredEvents.Enqueue(envelope);
                Routings[envelope.EventId] = await Stack.Bus.PublishAsync(envelope, EventEmitterKind.Handler, ct);
                return new JsonObject { ["eventId"] = envelope.EventId.Value };
            }

            case "bot.askUser":
                return new JsonObject { ["asked"] = true };

            default:
                throw new HostCallFailedException(call.Operation, "unsupported in the T10 harness");
        }
    }

    /// <summary>A ledger-fenced GitHub comment stamped with the effect marker; the bus learns the originated effect.</summary>
    private async ValueTask<JsonNode?> PostSummaryAsync(HostCall call, CancellationToken ct)
    {
        var text = Str(call, "text");
        var match = Regex.Match(text, "#(\\d+)");
        var number = match.Success ? int.Parse(match.Groups[1].Value, CultureInfo.InvariantCulture) : PrNumber;
        var effect = await Stack.Ledger.PlanAsync(new EffectIntent(new IntentKey("summary:" + call.Identity.Value), "github.comment",
            Project, new JsonObject { ["prNumber"] = number, ["text"] = text }.ToJsonString(), call.HandlerRunId), ct);
        if (effect.EffectState != EffectState.Planned)
            return new JsonObject { ["effectId"] = effect.EffectId.Value, ["replayed"] = true };
        await Stack.Ledger.MarkDispatchedAsync(effect.EffectId, Stack.CurrentTerm(), ct);
        Stack.Bus.RecordOriginatedEffect(effect.EffectId.Value);
        OriginatedComments.Enqueue(effect.EffectId);
        var commentId = await Stack.App.PostCommentAsync(Repository, number, text, effect.EffectId, ct);
        await Stack.Ledger.ConfirmAsync(effect.EffectId, new ExternalReceipt(new JsonObject { ["commentId"] = commentId }.ToJsonString()), ct);
        return new JsonObject { ["effectId"] = effect.EffectId.Value, ["commentId"] = commentId };
    }

    private static string Str(HostCall call, string name) =>
        call.Arguments[name]?.GetValue<string>() ?? throw new HostCallFailedException(call.Operation, $"missing '{name}'");

    private static int Int(HostCall call, string name) =>
        call.Arguments[name]?.GetValue<int>() ?? throw new HostCallFailedException(call.Operation, $"missing '{name}'");

    // ------------------------------------------------------------------ SQL helpers

    public Task<object?> ScalarAsync(string sql, params (string Name, object? Value)[] args) =>
        Stack.Writer.ExecuteAsync((unit, _) =>
        {
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = sql;
            foreach (var (name, value) in args)
            {
                var parameter = command.CreateParameter();
                parameter.ParameterName = name;
                parameter.Value = value ?? DBNull.Value;
                command.Parameters.Add(parameter);
            }

            var result = command.ExecuteScalar();
            return ValueTask.FromResult(result is DBNull ? null : result);
        }).AsTask();

    public async Task<long> CountAsync(string sql, params (string Name, object? Value)[] args) =>
        Convert.ToInt64(await ScalarAsync(sql, args), CultureInfo.InvariantCulture);

    /// <summary>Mode A forced recovery hook (same write unit): quarantine every effect still dispatched under the old term.</summary>
    internal static ValueTask QuarantineDispatchedEffects(IWriteUnit unit, CommittedCommand entry)
    {
        using var command = unit.Connection.CreateCommand();
        command.Transaction = unit.Transaction;
        command.CommandText = "UPDATE effects SET state = 'outcome_unknown' WHERE state = 'dispatched'";
        command.ExecuteNonQuery();
        _ = entry;
        return ValueTask.CompletedTask;
    }

    internal static string MergeIntentsCreateScript => MergeIntentsDdl.Value;

    internal static string PrivateKey => PrivateKeyPem.Value;

    private sealed class MergeIntentSchema : DbContext
    {
        protected override void OnConfiguring(DbContextOptionsBuilder builder) => builder.UseSqlite("Data Source=:memory:");

        protected override void OnModelCreating(ModelBuilder builder) => builder.ApplyConfiguration(new MergeIntentEntityConfiguration());
    }
}

internal sealed record WebhookResponse(int StatusCode, string Body);

/// <summary>One process lifetime: DI-built services over the shared file-backed <c>noe.db</c>.</summary>
internal sealed class PrFlowStack : IAsyncDisposable
{
    private readonly ServiceProvider _services;
    private int _disposed;

    private PrFlowStack(ServiceProvider services, PrFlowHarness harness)
    {
        _services = services;
        Writer = services.GetRequiredService<MainSqliteWriterActor>();
        Queue = services.GetRequiredService<SqliteQueueEngine>();
        Ledger = services.GetRequiredService<SqliteExecutionLedger>();
        Authority = services.GetRequiredService<AnchorAuthorityLog>();
        Bus = services.GetRequiredService<NoeEventBus>();
        Policy = services.GetRequiredService<IPolicyEngine>();
        RoundStore = services.GetRequiredService<IVerificationRoundStore>();
        Rounds = services.GetRequiredService<VerificationRoundCoordinator>();
        Evidence = services.GetRequiredService<IEvidenceRunner>();
        Cas = services.GetRequiredService<AttachmentCasStore>();
        App = services.GetRequiredService<GitHubAppClient>();
        Merge = services.GetRequiredService<NoeMergeExecutor>();
        CurrentTerm = services.GetRequiredService<Func<AuthorityTerm>>();
        CallLedger = new ObservedLedger(Ledger);
        Executor = new DurableHandlerExecutor(CallLedger, Queue, Policy, new SqliteHandlerRegistryStore(Writer, harness.Clock),
            new SqliteHandlerRunStore(Writer), new SqliteWaitSubscriptionStore(Writer), harness.Bridge, null,
            new SqliteLedgerCallReader(Writer),
            new DurableEventsOptions { Storage = DurableEventsStorage.Sqlite, RetryAfter = TimeSpan.Zero, CurrentTerm = CurrentTerm },
            harness.Clock);
        Inbox = new GitHubInboxStore(Writer, Ledger, Queue, CurrentTerm);
        Ingress = new GitHubWebhookIngress(harness.IngressOptions, new StaticGitHubWebhookSecretSource(harness.IngressOptions.WebhookSecrets),
            new GitHubPayloadStore(harness.IngressOptions), Inbox, new GitHubEventNormalizer(harness.IngressOptions), harness.Clock);
    }

    public MainSqliteWriterActor Writer { get; }

    public SqliteQueueEngine Queue { get; }

    public SqliteExecutionLedger Ledger { get; }

    public ObservedLedger CallLedger { get; }

    public AnchorAuthorityLog Authority { get; }

    public NoeEventBus Bus { get; }

    public IPolicyEngine Policy { get; }

    public IVerificationRoundStore RoundStore { get; }

    public VerificationRoundCoordinator Rounds { get; }

    public IEvidenceRunner Evidence { get; }

    public AttachmentCasStore Cas { get; }

    public GitHubAppClient App { get; }

    public NoeMergeExecutor Merge { get; }

    public DurableHandlerExecutor Executor { get; }

    public GitHubInboxStore Inbox { get; }

    public GitHubWebhookIngress Ingress { get; }

    public Func<AuthorityTerm> CurrentTerm { get; }

    public static async Task<PrFlowStack> OpenAsync(PrFlowHarness harness)
    {
        var services = new ServiceCollection()
            .AddSingleton<TimeProvider>(harness.Clock)
            .AddNoeSqliteWriters(harness.DataDirectory, new SqliteWriterOptions { MaxBatchDelay = TimeSpan.Zero })
            .AddNoeAuthorityModeA(new ModeAOptions(PrFlowHarness.Anchor, NodeRole.Anchor, PrFlowHarness.Anchor,
                peer => peer == PrFlowHarness.Anchor ? NodeRole.Anchor : null,
                OnForcedRecovery: PrFlowHarness.QuarantineDispatchedEffects))
            .AddNoeQueueEngine(o => o.LeaseOwner = "t10-host")
            .AddNoeEventBus()
            .AddNoeLedger()
            .AddSingleton<IProjectRepositoryLocator>(harness.Repositories)
            .AddSingleton<IAdminPolicyStore>(harness.Admin)
            .AddSingleton<IHandlerManifestStore>(harness.Manifests)
            .AddSingleton<IRoundPolicyContextStore>(harness.RoundContexts)
            .AddNoePolicy()
            .AddSingleton<IVerificationRoundStore>(sp => new SqliteVerificationRoundStore(
                sp.GetRequiredService<ISqliteWriteExecutor>(), sp.GetRequiredService<SqliteExecutionLedger>(),
                unit => new SqliteRoundRows(unit)))
            .AddNoeVerificationReducer()
            .AddNoeJournals(o => o.DataDirectory = Path.Combine(harness.DataDirectory, "journals"))
            .AddNoeEvidenceRunner()
            .AddSingleton(_ => new GitHubAppClient(
                new HttpClient(new FakeGitHubHandler(harness.GitHub)),
                new GitHubAppClientOptions
                {
                    ApiBase = new Uri("https://api.github.com"),
                    AppId = PrFlowHarness.AppId.ToString(CultureInfo.InvariantCulture),
                    InstallationId = PrFlowHarness.InstallationId,
                },
                new StaticGitHubAppPrivateKeySource(PrFlowHarness.PrivateKey), harness.Clock))
            .AddSingleton<IGitHubAppClient>(sp => sp.GetRequiredService<GitHubAppClient>())
            .AddSingleton<IFreezeStateProvider>(harness.Freeze)
            .AddSingleton<IMergeContextProvider>(sp => new HarnessMergeContexts(
                sp.GetRequiredService<GitHubAppClient>(), harness.Git.Path, harness.Thread))
            .AddNoeGitHubMerge(builder => builder.ConfigurePrimaryHttpMessageHandler(() => new FakeGitHubHandler(harness.GitHub)))
            .BuildServiceProvider();
        try
        {
            var writer = services.GetRequiredService<MainSqliteWriterActor>();
            await services.GetRequiredService<LedgerSchemaInitializer>().InitializeAsync();
            await writer.ExecuteAsync(async (unit, ct) =>
            {
                await QueueSchemaInitializer.InitializeAsync(unit.Connection, unit.Transaction, ct);
                using var exists = unit.Connection.CreateCommand();
                exists.Transaction = unit.Transaction;
                exists.CommandText = "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'merge_intents'";
                if (Convert.ToInt64(exists.ExecuteScalar(), CultureInfo.InvariantCulture) == 0)
                {
                    using var create = unit.Connection.CreateCommand();
                    create.Transaction = unit.Transaction;
                    create.CommandText = PrFlowHarness.MergeIntentsCreateScript;
                    create.ExecuteNonQuery();
                }

                SqliteRoundRows.EnsureSchema(unit);
                return true;
            });
            await new DurableEventsSchemaInitializer(writer).InitializeAsync();
            await services.GetRequiredService<AnchorAuthorityLog>().InitializeAsync();
            var stack = new PrFlowStack(services, harness);
            await stack.Inbox.EnsureSchemaAsync();
            return stack;
        }
        catch
        {
            await services.DisposeAsync();
            throw;
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 1)
            return;
        await _services.DisposeAsync();
    }
}

/// <summary>Durable verification_rounds mapping (JSON rows) for G02b's SQLite store hook, in the writer's transaction.</summary>
internal sealed class SqliteRoundRows(IWriteUnit unit) : ISqliteVerificationRoundRows
{
    public static void EnsureSchema(IWriteUnit unit)
    {
        using var command = unit.Connection.CreateCommand();
        command.Transaction = unit.Transaction;
        command.CommandText = """
            CREATE TABLE IF NOT EXISTS t10_verification_rounds (
                round_key TEXT PRIMARY KEY, project_id TEXT NOT NULL, repository_id TEXT NOT NULL,
                pr_number INTEGER NOT NULL, round_json TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS t10_verification_latest (
                project_id TEXT NOT NULL, repository_id TEXT NOT NULL, pr_number INTEGER NOT NULL, round_key TEXT NOT NULL,
                PRIMARY KEY (project_id, repository_id, pr_number));
            """;
        command.ExecuteNonQuery();
    }

    public VerificationRound? Get(RoundKey key)
    {
        using var command = Command("SELECT round_json FROM t10_verification_rounds WHERE round_key = $k", ("$k", key.Value));
        return command.ExecuteScalar() is string json
            ? JsonSerializer.Deserialize<VerificationRound>(json, NoeJsonConventions.Options)
            : null;
    }

    public VerificationRound? Latest(ProjectId projectId, string repositoryId, int prNumber)
    {
        using var command = Command(
            "SELECT round_key FROM t10_verification_latest WHERE project_id = $p AND repository_id = $r AND pr_number = $n",
            ("$p", projectId.Value), ("$r", repositoryId), ("$n", prNumber));
        return command.ExecuteScalar() is string key ? Get(new RoundKey(key)) : null;
    }

    public void Save(VerificationRound round)
    {
        var snapshot = round.Snapshot;
        using (var upsert = Command("""
            INSERT INTO t10_verification_rounds (round_key, project_id, repository_id, pr_number, round_json)
            VALUES ($k, $p, $r, $n, $j)
            ON CONFLICT(round_key) DO UPDATE SET round_json = excluded.round_json
            """, ("$k", snapshot.RoundKey.Value), ("$p", snapshot.ProjectId.Value), ("$r", snapshot.RepositoryId),
            ("$n", snapshot.PrNumber), ("$j", JsonSerializer.Serialize(round, NoeJsonConventions.Options))))
        {
            upsert.ExecuteNonQuery();
        }

        using var latest = Command("""
            INSERT INTO t10_verification_latest (project_id, repository_id, pr_number, round_key) VALUES ($p, $r, $n, $k)
            ON CONFLICT(project_id, repository_id, pr_number) DO UPDATE SET round_key = excluded.round_key
            """, ("$p", snapshot.ProjectId.Value), ("$r", snapshot.RepositoryId), ("$n", snapshot.PrNumber), ("$k", snapshot.RoundKey.Value));
        latest.ExecuteNonQuery();
    }

    private System.Data.Common.DbCommand Command(string sql, params (string Name, object Value)[] args)
    {
        var command = unit.Connection.CreateCommand();
        command.Transaction = unit.Transaction;
        command.CommandText = sql;
        foreach (var (name, value) in args)
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = name;
            parameter.Value = value;
            command.Parameters.Add(parameter);
        }

        return command;
    }
}

/// <summary>Forwards to the real ledger and signals completed handler calls (deterministic crash points, no polling).</summary>
internal sealed class ObservedLedger(SqliteExecutionLedger inner) : IExecutionLedger
{
    private readonly object _gate = new();
    private readonly List<(int Count, TaskCompletionSource Signal)> _waiters = [];
    private int _completed;

    public int CompletedCalls => Volatile.Read(ref _completed);

    public Task WhenCompletedCallsAsync(int count)
    {
        lock (_gate)
        {
            if (_completed >= count)
                return Task.CompletedTask;
            var signal = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            _waiters.Add((count, signal));
            return signal.Task;
        }
    }

    public ValueTask<EffectRecord> PlanAsync(EffectIntent intent, CancellationToken ct) => inner.PlanAsync(intent, ct);

    public ValueTask<EffectRecord> MarkDispatchedAsync(EffectId id, AuthorityTerm term, CancellationToken ct) => inner.MarkDispatchedAsync(id, term, ct);

    public ValueTask<EffectRecord> ConfirmAsync(EffectId id, ExternalReceipt receipt, CancellationToken ct) => inner.ConfirmAsync(id, receipt, ct);

    public ValueTask<EffectRecord> FailAsync(EffectId id, EffectFailure failure, CancellationToken ct) => inner.FailAsync(id, failure, ct);

    public ValueTask<EffectRecord> MarkOutcomeUnknownAsync(EffectId id, string reason, CancellationToken ct) => inner.MarkOutcomeUnknownAsync(id, reason, ct);

    public ValueTask<ReconcileResult> ReconcileAsync(EffectId id, CancellationToken ct) => inner.ReconcileAsync(id, ct);

    public IAsyncEnumerable<EffectRecord> ListUnsettledAsync(CancellationToken ct) => inner.ListUnsettledAsync(ct);

    public ValueTask<Noe.Contracts.Policy.CallReplay> BeginCallAsync(Noe.Primitives.CallIdentity identity, Noe.Contracts.Policy.StoredValidation validation, bool resumable, CancellationToken ct) =>
        inner.BeginCallAsync(identity, validation, resumable, ct);

    public async ValueTask CompleteCallAsync(Noe.Primitives.CallIdentity identity, Noe.Contracts.Policy.CallResult result, CancellationToken ct)
    {
        await inner.CompleteCallAsync(identity, result, ct);
        List<TaskCompletionSource> ready = [];
        lock (_gate)
        {
            _completed++;
            ready.AddRange(_waiters.Where(w => w.Count <= _completed).Select(w => w.Signal));
            _waiters.RemoveAll(w => w.Count <= _completed);
        }

        foreach (var signal in ready)
            signal.TrySetResult();
    }
}

/// <summary>The V03 effect bridge: records every call; an optional hook runs before the effect (crash points).</summary>
internal sealed class HarnessBridge(PrFlowHarness harness) : IEventHostBridge
{
    private readonly ConcurrentQueue<HostCall> _calls = new();

    public Func<HostCall, Task>? BeforeEffect { get; set; }

    public IReadOnlyList<HostCall> Calls => [.. _calls];

    public IReadOnlyList<HostCall> Step(string stepKey) => [.. _calls.Where(c => c.StepKey == stepKey)];

    public async ValueTask<JsonNode?> InvokeAsync(HostCall call, CancellationToken cancellationToken)
    {
        _calls.Enqueue(call);
        if (BeforeEffect is { } hook)
            await hook(call);
        return await harness.InvokeEffectAsync(call, cancellationToken);
    }
}

internal sealed class HarnessFreeze : IFreezeStateProvider
{
    public bool Frozen { get; set; }

    public ValueTask<bool> IsLocallyFrozenAsync(ProjectId project, CancellationToken ct) => ValueTask.FromResult(Frozen);

    public ValueTask<bool> IsAuthoritativelyFrozenAsync(ProjectId project, CancellationToken ct) => ValueTask.FromResult(Frozen);
}

/// <summary>Host-owned merge context: the App bypass decision is read from live branch protection and rulesets.</summary>
internal sealed class HarnessMergeContexts(GitHubAppClient app, string repositoryPath, ThreadId thread) : IMergeContextProvider
{
    public async ValueTask<MergeContext> GetAsync(ProjectId project, GitHubPullRequestState pullRequest,
        string? headRepository, string headRef, CancellationToken ct)
    {
        var report = await app.InspectBranchProtectionAsync(pullRequest.Repository, pullRequest.BaseRef, ct);
        bool? bypass = report.BypassUnknown ? null : report.AppCanBypass;
        return new MergeContext(PrFlowHarness.Workspace, bypass, headRef.StartsWith("noe/", StringComparison.Ordinal), false,
            [thread], repositoryPath);
    }
}

/// <summary>Deterministic LLM: fixed ports per role; Coding commits real files on the topic branch.</summary>
internal sealed class FakeLlm(LocalGitRepo git)
{
    private readonly ConcurrentQueue<(ContractRole Role, string Prompt)> _calls = new();

    public IReadOnlyDictionary<string, string?> CodingFiles { get; set; } = new Dictionary<string, string?>();

    public string CodingMessage { get; set; } = "Implement the work item";

    public GitRevision? CodedHead { get; private set; }

    public string ReviewPort { get; set; } = "pass";

    /// <summary>Awaited inside a run before it answers (crash points "while the model is thinking").</summary>
    public Func<ContractRole, Task>? WhileRunning { get; set; }

    public IReadOnlyList<(ContractRole Role, string Prompt)> Calls => [.. _calls];

    public int Count(ContractRole role) => _calls.Count(c => c.Role == role);

    public DelegateBranchRunner CreateRunner() => new(async (ctx, _) =>
    {
        var role = ctx.Branch.Role;
        _calls.Enqueue((role, ctx.Prompt));
        if (WhileRunning is { } hook)
            await hook(role);
        return role switch
        {
            ContractRole.Pm => Port("Plan ready.", """{"port": "ready", "summary": "Implement the change", "plan": ["edit", "test"]}"""),
            ContractRole.Coding => await CodeAsync(),
            ContractRole.Qa => Port("QA passed.", """{"port": "pass", "summary": "checks ok", "findings": [], "proposedTests": []}"""),
            ContractRole.Review => ReviewPort == "pass"
                ? Port("Review passed.", """{"port": "pass", "summary": "no blocking issues", "findings": []}""")
                : Port("Review found an issue.", """{"port": "rework", "summary": "issue", "problem": "Missing test.", "findings": ["a"]}"""),
            _ => new BranchRunResult("ok", OutputPort: "pass"),
        };
    });

    private async Task<BranchRunResult> CodeAsync()
    {
        CodedHead = await git.CommitAsync(PrFlowHarness.TopicBranch, CodingFiles, CodingMessage, createFrom: PrFlowHarness.BaseBranch);
        var changed = JsonSerializer.Serialize(CodingFiles.Keys);
        return Port("Coded.", $$"""{"port": "pr_ready", "summary": "{{CodingMessage}}", "changedFiles": {{changed}}, "testsRun": []}""");
    }

    private static BranchRunResult Port(string text, string json) => new($"{text}\n```json\n{json}\n```\n");
}

/// <summary>A real Git repository on disk. The root checkout stays detached; branches move through linked worktrees.</summary>
internal sealed class LocalGitRepo(string root, string path)
{
    private readonly GitProcessRunner _git = new();

    public string Path => path;

    public async Task<string> RunInAsync(string workingDirectory, params string[] arguments)
    {
        var result = await _git.RunAsync(workingDirectory, arguments);
        if (result.ExitCode != 0)
            throw new InvalidOperationException($"git {string.Join(' ', arguments)} failed ({result.ExitCode}): {result.Stderr}");
        return result.Stdout.TrimEnd('\r', '\n');
    }

    public Task<string> GitAsync(params string[] arguments) => RunInAsync(path, arguments);

    public async Task<string?> TryRevParseAsync(string name)
    {
        var result = await _git.RunAsync(path, ["rev-parse", "--verify", "--quiet", name]);
        return result.ExitCode == 0 ? result.Stdout.Trim() : null;
    }

    public async Task<GitRevision> InitAsync(IReadOnlyDictionary<string, string?> files)
    {
        Directory.CreateDirectory(path);
        await GitAsync("init", "-b", PrFlowHarness.BaseBranch);
        await GitAsync("config", "user.name", "Noe T10");
        await GitAsync("config", "user.email", "t10@example.invalid");
        await GitAsync("config", "commit.gpgSign", "false");
        await GitAsync("config", "core.autocrlf", "false");
        Write(path, files);
        await GitAsync("add", "-A");
        await GitAsync("commit", "-m", "trusted base");
        var head = await GitAsync("rev-parse", "HEAD");
        await GitAsync("update-ref", $"refs/remotes/origin/{PrFlowHarness.BaseBranch}", head);
        await GitAsync("switch", "--detach", head);
        return new GitRevision(head);
    }

    public async Task<GitRevision> CommitAsync(string branch, IReadOnlyDictionary<string, string?> files, string message, string? createFrom = null)
    {
        var worktree = NewWorktreePath();
        if (createFrom is null)
            await GitAsync("worktree", "add", worktree, branch);
        else
            await GitAsync("worktree", "add", "-b", branch, worktree, createFrom);
        try
        {
            Write(worktree, files);
            await RunInAsync(worktree, "add", "-A");
            await RunInAsync(worktree, "commit", "-m", message);
            return new GitRevision(await RunInAsync(worktree, "rev-parse", "HEAD"));
        }
        finally
        {
            await GitAsync("worktree", "remove", "--force", worktree);
        }
    }

    /// <summary>GitHub's update-branch: merge the base into the PR branch.</summary>
    public async Task<GitRevision> MergeIntoAsync(string branch, string from)
    {
        var worktree = NewWorktreePath();
        await GitAsync("worktree", "add", worktree, branch);
        try
        {
            await RunInAsync(worktree, "merge", "--no-ff", "--no-edit", "-m", $"Merge branch '{from}' into {branch}", from);
            return new GitRevision(await RunInAsync(worktree, "rev-parse", "HEAD"));
        }
        finally
        {
            await GitAsync("worktree", "remove", "--force", worktree);
        }
    }

    /// <summary>GitHub's squash merge onto the base; the local remote-tracking ref mirrors the new base.</summary>
    public async Task<GitRevision> SquashMergeAsync(string target, string source, string message)
    {
        var worktree = NewWorktreePath();
        await GitAsync("worktree", "add", worktree, target);
        try
        {
            await RunInAsync(worktree, "merge", "--squash", source);
            await RunInAsync(worktree, "commit", "-m", message);
            var commit = await RunInAsync(worktree, "rev-parse", "HEAD");
            await GitAsync("update-ref", $"refs/remotes/origin/{target}", commit);
            return new GitRevision(commit);
        }
        finally
        {
            await GitAsync("worktree", "remove", "--force", worktree);
        }
    }

    public async Task<IReadOnlyList<string>> ChangedPathsAsync(GitRevision @base, GitRevision head) =>
        (await GitAsync("diff", "--name-only", $"{@base.Value}...{head.Value}"))
            .Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

    public async Task<IReadOnlyList<string>> WorktreesAsync() =>
        [.. (await GitAsync("worktree", "list", "--porcelain")).Split('\n').Where(l => l.StartsWith("worktree ", StringComparison.Ordinal))];

    public async Task<int> CommitCountAsync(string branch) =>
        int.Parse(await GitAsync("rev-list", "--count", branch), CultureInfo.InvariantCulture);

    private string NewWorktreePath() => System.IO.Path.Combine(root, "wt-" + Guid.NewGuid().ToString("N")[..10]);

    private static void Write(string directory, IReadOnlyDictionary<string, string?> files)
    {
        foreach (var (file, content) in files)
        {
            var full = System.IO.Path.Combine(directory, file);
            if (content is null)
            {
                File.Delete(full);
                continue;
            }

            Directory.CreateDirectory(System.IO.Path.GetDirectoryName(full)!);
            File.WriteAllText(full, content);
        }
    }
}

internal sealed record MergePut(string Sha, string Method, string? CommitMessage, string MergeCommitSha);

/// <summary>
/// In-process GitHub (REST + GraphQL) for one repository and one PR, backed by <see cref="LocalGitRepo"/>: merges,
/// update-branch and branch deletes are real Git operations. Base branch protection is strict with required checks and
/// the App is not a bypass actor.
/// </summary>
internal sealed class FakeGitHub(LocalGitRepo git, TimeProvider clock)
{
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly ConcurrentQueue<string> _requests = new();
    private readonly ConcurrentQueue<string> _unexpected = new();
    private readonly ConcurrentQueue<MergePut> _puts = new();
    private readonly ConcurrentQueue<string> _updates = new();
    private readonly ConcurrentQueue<string> _deletes = new();
    private readonly ConcurrentQueue<string> _comments = new();
    private long _nextComment = 1000;

    public int Number { get; private set; } = PrFlowHarness.PrNumber;

    public string Title { get; private set; } = "";

    public string HeadRef { get; private set; } = PrFlowHarness.TopicBranch;

    public string HeadSha { get; private set; } = "";

    public string BaseSha { get; private set; } = "";

    public string MainTip { get; private set; } = "";

    public string State { get; private set; } = "open";

    public bool Merged { get; private set; }

    public string? MergeCommitSha { get; private set; }

    public string MergeableState { get; private set; } = "clean";

    public string? RemoteTip { get; private set; }

    /// <summary>Runs after GitHub accepted and performed the merge, before the response leaves (crash/lost response).</summary>
    public Func<MergePut, Task>? AfterMergeAccepted { get; set; }

    public IReadOnlyList<string> Requests => [.. _requests];

    public IReadOnlyList<string> Unexpected => [.. _unexpected];

    public IReadOnlyList<MergePut> MergePuts => [.. _puts];

    public IReadOnlyList<string> UpdateBranchCalls => [.. _updates];

    public IReadOnlyList<string> RefDeletes => [.. _deletes];

    public IReadOnlyList<string> Comments => [.. _comments];

    public void SetMainTip(string sha)
    {
        MainTip = sha;
        BaseSha = sha;
    }

    public void OpenPullRequest(int number, string headRef, string head, string title)
    {
        Number = number;
        HeadRef = headRef;
        HeadSha = head;
        RemoteTip = head;
        Title = title;
        BaseSha = MainTip;
        State = "open";
        MergeableState = "clean";
    }

    /// <summary>Another PR landed on the base: the PR is now behind and its live base moves.</summary>
    public async Task<GitRevision> AdvanceBaseAsync(string file, string content)
    {
        var tip = await git.CommitAsync(PrFlowHarness.BaseBranch, new Dictionary<string, string?> { [file] = content }, $"land {file}");
        await git.GitAsync("update-ref", $"refs/remotes/origin/{PrFlowHarness.BaseBranch}", tip.Value);
        MainTip = tip.Value;
        BaseSha = tip.Value;
        MergeableState = "behind";
        return tip;
    }

    internal async Task<HttpResponseMessage> HandleAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var path = request.RequestUri!.AbsolutePath;
        var method = request.Method.Method;
        _requests.Enqueue($"{method} {path}");
        var body = request.Content is null ? null : await request.Content.ReadAsStringAsync(ct);
        var repo = $"/repos/{PrFlowHarness.Repository}";

        if (method == "POST" && path == $"/app/installations/{PrFlowHarness.InstallationId}/access_tokens")
            return Json(HttpStatusCode.Created, new { token = "ghs_t10installationtoken0000000001", expires_at = clock.GetUtcNow().AddHours(1) });
        if (method == "GET" && path == $"{repo}/pulls/{Number}")
            return Json(HttpStatusCode.OK, PullJson());
        if (method == "GET" && path == $"{repo}/branches/{PrFlowHarness.BaseBranch}/protection")
            return Json(HttpStatusCode.OK, new
            {
                required_status_checks = new { strict = true, contexts = new[] { "noe/proof-of-work" } },
                required_pull_request_reviews = new
                {
                    required_approving_review_count = 0,
                    bypass_pull_request_allowances = new { apps = new[] { new { id = 999 } } },
                },
            });
        if (method == "GET" && path == $"{repo}/rules/branches/{PrFlowHarness.BaseBranch}")
            return Json(HttpStatusCode.OK, new object[]
            {
                new
                {
                    type = "required_status_checks", ruleset_id = 5,
                    parameters = new { strict_required_status_checks_policy = true, required_status_checks = new[] { new { context = "noe/proof-of-work" } } },
                },
            });
        if (method == "GET" && path == $"{repo}/rulesets/5")
            return Json(HttpStatusCode.OK, new
            {
                id = 5, enforcement = "active", current_user_can_bypass = "never",
                bypass_actors = new[] { new { actor_type = "Integration", actor_id = 999, bypass_mode = "always" } },
            });
        if (method == "GET" && path.StartsWith($"{repo}/commits/", StringComparison.Ordinal) && path.EndsWith("/check-runs", StringComparison.Ordinal))
            return Json(HttpStatusCode.OK, new { total_count = 0, check_runs = Array.Empty<object>() });
        if (method == "PUT" && path == $"{repo}/pulls/{Number}/merge")
            return await MergeAsync(body!);
        if (method == "PUT" && path == $"{repo}/pulls/{Number}/update-branch")
            return await UpdateBranchAsync(body!);
        if (method == "POST" && path == $"{repo}/issues/{Number}/comments")
        {
            var text = JsonNode.Parse(body!)!["body"]!.GetValue<string>();
            _comments.Enqueue(text);
            return Json(HttpStatusCode.Created, new { id = Interlocked.Increment(ref _nextComment), body = text });
        }

        if (method == "GET" && path == $"{repo}/git/ref/heads/{HeadRef}")
            return RemoteTip is null
                ? new HttpResponseMessage(HttpStatusCode.NotFound)
                : Json(HttpStatusCode.OK, new { @ref = $"refs/heads/{HeadRef}", @object = new { sha = RemoteTip, type = "commit" } });
        if (method == "POST" && path == "/graphql")
            return await GraphQlAsync(body!);

        _unexpected.Enqueue($"{method} {path}");
        return new HttpResponseMessage(HttpStatusCode.NotFound) { Content = new StringContent("""{"message":"Not Found"}""") };
    }

    private object PullJson() => new
    {
        number = Number,
        state = State,
        draft = false,
        merged = Merged,
        mergeable = true,
        mergeable_state = Merged ? "unknown" : MergeableState,
        merge_commit_sha = MergeCommitSha,
        node_id = "PR_t10",
        maintainer_can_modify = false,
        html_url = $"https://github.com/{PrFlowHarness.Repository}/pull/{Number}",
        user = new { login = PrFlowHarness.BotLogin },
        head = new { sha = HeadSha, @ref = HeadRef, repo = new { full_name = PrFlowHarness.Repository } },
        @base = new { sha = BaseSha, @ref = PrFlowHarness.BaseBranch },
    };

    private async Task<HttpResponseMessage> MergeAsync(string body)
    {
        var request = JsonNode.Parse(body)!;
        var sha = request["sha"]!.GetValue<string>();
        var method = request["merge_method"]!.GetValue<string>();
        var message = request["commit_message"]?.GetValue<string>();
        MergePut put;
        await _gate.WaitAsync();
        try
        {
            if (Merged)
                return Json(HttpStatusCode.MethodNotAllowed, new { message = "Pull Request is not mergeable" });
            if (sha != HeadSha)
                return Json(HttpStatusCode.Conflict, new { message = "Head branch was modified. Review and try the merge again." });
            if (MergeableState == "behind")
                return Json(HttpStatusCode.MethodNotAllowed, new { message = "Base branch was modified. Review and try the merge again." });
            var commit = await git.SquashMergeAsync(PrFlowHarness.BaseBranch, HeadRef, $"{Title} (#{Number})\n\n{message}");
            Merged = true;
            State = "closed";
            MergeCommitSha = commit.Value;
            MainTip = commit.Value;
            put = new MergePut(sha, method, message, commit.Value);
            _puts.Enqueue(put);
        }
        finally
        {
            _gate.Release();
        }

        if (AfterMergeAccepted is { } hook)
            await hook(put);
        return Json(HttpStatusCode.OK, new { sha = put.MergeCommitSha, merged = true, message = "Pull Request successfully merged" });
    }

    private async Task<HttpResponseMessage> UpdateBranchAsync(string body)
    {
        var expected = JsonNode.Parse(body)!["expected_head_sha"]!.GetValue<string>();
        _updates.Enqueue(expected);
        await _gate.WaitAsync();
        try
        {
            if (expected != HeadSha)
                return Json(HttpStatusCode.UnprocessableEntity, new { message = "expected head sha didn't match current head ref." });
            var head = await git.MergeIntoAsync(HeadRef, PrFlowHarness.BaseBranch);
            HeadSha = head.Value;
            RemoteTip = head.Value;
            BaseSha = MainTip;
            MergeableState = "clean";
            return Json(HttpStatusCode.Accepted, new { message = "Updating pull request branch." });
        }
        finally
        {
            _gate.Release();
        }
    }

    private async Task<HttpResponseMessage> GraphQlAsync(string body)
    {
        var payload = JsonNode.Parse(body)!;
        var query = payload["query"]!.GetValue<string>();
        if (query.TrimStart().StartsWith("query", StringComparison.Ordinal))
        {
            return Json(HttpStatusCode.OK, new
            {
                data = new
                {
                    repository = new
                    {
                        id = "R_t10",
                        deleteBranchOnMerge = false,
                        defaultBranchRef = new { name = PrFlowHarness.BaseBranch },
                        pullRequest = new
                        {
                            id = "PR_t10",
                            headRefName = HeadRef,
                            headRefOid = HeadSha,
                            headRepository = new { nameWithOwner = PrFlowHarness.Repository },
                            baseRefName = PrFlowHarness.BaseBranch,
                            baseRefOid = BaseSha,
                            reviewDecision = (string?)null,
                            merged = Merged,
                            mergeCommit = Merged ? new { oid = MergeCommitSha } : null,
                            mergeQueueEntry = (object?)null,
                        },
                    },
                },
            });
        }

        if (!query.Contains("updateRefs", StringComparison.Ordinal))
        {
            _unexpected.Enqueue("graphql " + query);
            return Json(HttpStatusCode.OK, new { errors = new[] { new { message = "unsupported" } } });
        }

        var input = payload["variables"]!["input"]!;
        var update = input["refUpdates"]![0]!;
        var before = update["beforeOid"]!.GetValue<string>();
        _deletes.Enqueue(before);
        await _gate.WaitAsync();
        try
        {
            if (update["name"]!.GetValue<string>() != $"refs/heads/{HeadRef}" || RemoteTip != before)
                return Json(HttpStatusCode.OK, new { errors = new[] { new { message = "ref changed" } } });
            RemoteTip = null;
        }
        finally
        {
            _gate.Release();
        }

        return Json(HttpStatusCode.OK, new { data = new { updateRefs = new { clientMutationId = input["clientMutationId"]!.GetValue<string>() } } });
    }

    private static HttpResponseMessage Json(HttpStatusCode status, object value) =>
        new(status) { Content = new StringContent(JsonSerializer.Serialize(value), Encoding.UTF8, "application/json") };
}

internal sealed class FakeGitHubHandler(FakeGitHub github) : HttpMessageHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
        github.HandleAsync(request, cancellationToken);
}
