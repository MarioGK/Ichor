using System.Collections.Concurrent;
using System.Net;
using System.Text;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Host.Agents;
using Noe.Host.Agents.Providers;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Web.Projections.Live;
using Xunit;

namespace Noe.UnitTests.Host;

public sealed class MultiAccountLoadBalancingTests : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-multi-acct-");
    private readonly WorkspaceId _workspace = new("ws-multi");

    public void Dispose()
    {
        try { _root.Delete(recursive: true); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private NativeCliAccountHomes CreateHomes() =>
        new(ws => Path.Combine(_root.FullName, "agents", ws.Value));

    [Fact]
    public void NativeCliAccountHomes_IsolatesMultipleAccountsAndDeletesCleanly()
    {
        var homes = CreateHomes();
        var legacy = homes.EnsureHome(_workspace, NativeCliKind.Codex);
        var acct1 = homes.EnsureHome(_workspace, NativeCliKind.Codex, "acct-1");
        var acct2 = homes.EnsureHome(_workspace, NativeCliKind.Codex, "acct-2");

        Assert.NotEqual(legacy, acct1);
        Assert.NotEqual(acct1, acct2);

        File.WriteAllText(Path.Combine(acct1, "auth.json"), """{"tokens":{"access_token":"t1"}}""");
        Assert.False(homes.HasLogin(_workspace, NativeCliKind.Codex));
        Assert.True(homes.HasLogin(_workspace, NativeCliKind.Codex, "acct-1"));
        Assert.False(homes.HasLogin(_workspace, NativeCliKind.Codex, "acct-2"));

        File.WriteAllText(Path.Combine(acct2, "auth.json"), """{"tokens":{"access_token":"t2"}}""");
        Assert.True(homes.HasLogin(_workspace, NativeCliKind.Codex, "acct-2"));

        // Reject traversal or invalid account IDs.
        Assert.Throws<ArgumentException>(() => homes.Home(_workspace, NativeCliKind.Codex, "../escape"));
        Assert.Throws<ArgumentException>(() => homes.Home(_workspace, NativeCliKind.Codex, "a/b"));
        Assert.Throws<ArgumentException>(() => homes.Home(_workspace, NativeCliKind.Codex, ".hidden"));

        // Deleting acct-1 removes only acct-1 and leaves acct-2 and legacy intact.
        homes.DeleteAccountHome(_workspace, NativeCliKind.Codex, "acct-1");
        Assert.False(homes.HasLogin(_workspace, NativeCliKind.Codex, "acct-1"));
        Assert.True(homes.HasLogin(_workspace, NativeCliKind.Codex, "acct-2"));
        Assert.True(Directory.Exists(legacy));
    }

    [Fact]
    public void LoadBalancer_RoundRobinSpreadsWeightedTrafficAndConcurrentRequests()
    {
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 22, 12, 0, 0, TimeSpan.Zero));
        var lb = new NoeAccountLoadBalancer(clock);
        var a = MakeProvider("sub-1", "codex", TeamSubscriptionKind.CodexCli, "codex-cli", weight: 2, accountId: "a1");
        var b = MakeProvider("sub-2", "codex-2", TeamSubscriptionKind.CodexCli, "codex-cli", weight: 1, accountId: "a2");
        IReadOnlyList<NoeTeamModelProvider> pool = [a, b];

        // Sequential weighted round-robin: 2:1 ratio.
        var picked = new List<string>();
        for (int i = 0; i < 6; i++)
        {
            using var lease = lb.Acquire(_workspace, pool, TeamLoadBalanceStrategy.RoundRobin, affinityKey: null);
            Assert.NotNull(lease);
            picked.Add(lease!.Provider.ProviderKey);
        }
        Assert.Equal(4, picked.Count(p => p == "codex"));
        Assert.Equal(2, picked.Count(p => p == "codex-2"));

        // Concurrent requests spread across idle accounts first.
        using var lease1 = lb.Acquire(_workspace, pool, TeamLoadBalanceStrategy.RoundRobin, affinityKey: null);
        using var lease2 = lb.Acquire(_workspace, pool, TeamLoadBalanceStrategy.RoundRobin, affinityKey: null);
        Assert.NotEqual(lease1!.Provider.SubscriptionId, lease2!.Provider.SubscriptionId);
    }

    [Fact]
    public void LoadBalancer_FillFirstUsesPriorityAndSpillsOverOnCooldown()
    {
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 22, 12, 0, 0, TimeSpan.Zero));
        var lb = new NoeAccountLoadBalancer(clock);
        var secondary = MakeProvider("sub-2", "claude-2", TeamSubscriptionKind.ClaudeCodeCli, "claude-code", priority: 10, accountId: "c2");
        var primary = MakeProvider("sub-1", "claude", TeamSubscriptionKind.ClaudeCodeCli, "claude-code", priority: 0, accountId: "c1");
        IReadOnlyList<NoeTeamModelProvider> pool = [secondary, primary];

        using (var first = lb.Acquire(_workspace, pool, TeamLoadBalanceStrategy.FillFirst, null))
            Assert.Equal("claude", first!.Provider.ProviderKey);

        // Rate-limit primary -> immediately spills over to secondary.
        lb.RecordFailure(_workspace, primary, new NoeModelException(NoeModelErrorKind.RateLimited, "429", TimeSpan.FromMinutes(2)));
        using (var second = lb.Acquire(_workspace, pool, TeamLoadBalanceStrategy.FillFirst, null))
            Assert.Equal("claude-2", second!.Provider.ProviderKey);

        // Advance past cooldown -> primary automatically recovers and resumes taking traffic.
        clock.Advance(TimeSpan.FromMinutes(3));
        using (var recovered = lb.Acquire(_workspace, pool, TeamLoadBalanceStrategy.FillFirst, null))
            Assert.Equal("claude", recovered!.Provider.ProviderKey);
    }

    [Fact]
    public void LoadBalancer_QuotaAwareRoutesToHigherHeadroomAndRespectsSessionAffinity()
    {
        var now = new DateTimeOffset(2026, 12, 22, 12, 0, 0, TimeSpan.Zero);
        var clock = new FakeTimeProvider(now);
        var lb = new NoeAccountLoadBalancer(clock);
        var a = MakeProvider("sub-1", "claude", TeamSubscriptionKind.ClaudeCodeCli, "claude-code", accountId: "c1");
        var b = MakeProvider("sub-2", "claude-2", TeamSubscriptionKind.ClaudeCodeCli, "claude-code", accountId: "c2");
        IReadOnlyList<NoeTeamModelProvider> pool = [a, b];

        // Account A has 15% remaining; Account B has 85% remaining -> picks B.
        lb.UpdateQuota(_workspace, "sub-1", "claude",
            [new WorkspaceRateWindow("claude", "All models", "5-hour", 85, now.AddHours(3), now, TimeSpan.FromHours(5))]);
        lb.UpdateQuota(_workspace, "sub-2", "claude-2",
            [new WorkspaceRateWindow("claude", "All models", "5-hour", 15, now.AddHours(3), now, TimeSpan.FromHours(5))]);

        using (var lease = lb.Acquire(_workspace, pool, TeamLoadBalanceStrategy.QuotaAware, "sess-1"))
        {
            Assert.Equal("claude-2", lease!.Provider.ProviderKey);
            lb.RecordSuccess(_workspace, lease.Provider, "sess-1");
        }

        // Now Account A has 82% remaining and Account B has 76% remaining (within 6 pts):
        // sess-1 keeps affinity on B for warm prompt cache, while a new session sess-2 picks A!
        lb.UpdateQuota(_workspace, "sub-1", "claude",
            [new WorkspaceRateWindow("claude", "All models", "5-hour", 18, now.AddHours(3), now, TimeSpan.FromHours(5))]);
        lb.UpdateQuota(_workspace, "sub-2", "claude-2",
            [new WorkspaceRateWindow("claude", "All models", "5-hour", 24, now.AddHours(3), now, TimeSpan.FromHours(5))]);

        using (var sticky = lb.Acquire(_workspace, pool, TeamLoadBalanceStrategy.QuotaAware, "sess-1"))
            Assert.Equal("claude-2", sticky!.Provider.ProviderKey);

        using (var fresh = lb.Acquire(_workspace, pool, TeamLoadBalanceStrategy.QuotaAware, "sess-2"))
            Assert.Equal("claude", fresh!.Provider.ProviderKey);

        // ContextOverflow does not cool down an account.
        lb.RecordFailure(_workspace, a, new NoeModelException(NoeModelErrorKind.ContextOverflow, "too long"));
        var status = lb.GetStatus(_workspace).Single(s => s.SubscriptionId == "sub-1");
        Assert.Equal("ready", status.State);
        Assert.Null(status.CooldownUntil);
    }

    [Fact]
    public async Task AgentEngine_FailsOverAcrossAccountsInSamePoolWithoutMixingDifferentPools()
    {
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 22, 12, 0, 0, TimeSpan.Zero));
        var lb = new NoeAccountLoadBalancer(clock);
        var model = new ScriptedMultiAccountClient();
        // Account #1 rate-limited, Account #2 quota-exhausted, Account #3 succeeds!
        model.FailNext("codex", new NoeModelException(NoeModelErrorKind.RateLimited, "429", TimeSpan.FromMinutes(5)));
        model.FailNext("codex-2", new NoeModelException(NoeModelErrorKind.QuotaExhausted, "plan limit"));
        model.ReplyWith("codex-3", "Answered by account 3");

        var teams = new StaticTeamService([
            new ResolvedTeamProviderConfig("s1", _workspace, "codex", "codex-cli", TeamSubscriptionKind.CodexCli, null, null, "gpt-5.4", ["gpt-5.4"], "a1", Priority: 0, Weight: 1, TeamLoadBalanceStrategy.FillFirst, "Codex #1"),
            new ResolvedTeamProviderConfig("s2", _workspace, "codex-2", "codex-cli", TeamSubscriptionKind.CodexCli, null, null, "gpt-5.4", ["gpt-5.4"], "a2", Priority: 1, Weight: 1, TeamLoadBalanceStrategy.FillFirst, "Codex #2"),
            new ResolvedTeamProviderConfig("s3", _workspace, "codex-3", "codex-cli", TeamSubscriptionKind.CodexCli, null, null, "gpt-5.4", ["gpt-5.4"], "a3", Priority: 2, Weight: 1, TeamLoadBalanceStrategy.FillFirst, "Codex #3"),
            // Different kind (pay-as-you-go API key) with same model ID must NOT be mixed into Codex CLI pool!
            new ResolvedTeamProviderConfig("s4", _workspace, "openai", "openai-responses", TeamSubscriptionKind.ApiKey, "sk-test", null, "gpt-5.4", ["gpt-5.4"], null, Priority: 0, Weight: 1, TeamLoadBalanceStrategy.FillFirst, "OpenAI API"),
        ]);

        var store = new NoeAgentSessionStore(Path.Combine(_root.FullName, "sessions"));
        var compactor = new NoeAgentCompactor(store, model, loadBalancer: lb);
        var loop = new NoeAgentLoop(model, new NoeAgentTools(new NoOpRedactor()), store, compactor, lb);
        var engine = new NoeAgentEngine(teams, model, store, loop, compactor, loadBalancer: lb);

        var workDir = Directory.CreateDirectory(Path.Combine(_root.FullName, "repo")).FullName;
        var result = await engine.RunAsync(new(_workspace, new ThreadId("thr-1"), "run-1",
            [NoeChatMessage.UserText("hello")], workDir, "codex", "gpt-5.4"), CancellationToken.None);

        Assert.True(result.Succeeded);
        Assert.Equal("Answered by account 3", result.Outcome!.Output);
        Assert.Equal(["codex", "codex-2", "codex-3"], model.SeenProviderKeys);
        // Verify FailFastOnRateLimit was true while siblings remained and false on the last account.
        Assert.Equal([true, true, false], model.SeenFailFastFlags);
        Assert.DoesNotContain("openai", model.SeenProviderKeys);

        // Next turn skips cooled-down codex and codex-2 and goes straight to codex-3!
        model.SeenProviderKeys.Clear();
        model.ReplyWith("codex-3", "Direct to account 3");
        var second = await engine.RunAsync(new(_workspace, new ThreadId("thr-1"), "run-2",
            [NoeChatMessage.UserText("next")], workDir, "codex", "gpt-5.4"), CancellationToken.None);
        Assert.True(second.Succeeded);
        Assert.Equal(["codex-3"], model.SeenProviderKeys);
    }

    [Fact]
    public async Task AgentEngine_ApiKeyAndCompatibleEndpointPoolsLoadBalanceAndIsolateByBaseUrl()
    {
        var lb = new NoeAccountLoadBalancer();
        var model = new ScriptedMultiAccountClient();
        model.FailNext("zai", new NoeModelException(NoeModelErrorKind.Auth, "key revoked"));
        model.ReplyWith("zai-2", "From GLM #2");

        var teams = new StaticTeamService([
            new ResolvedTeamProviderConfig("z1", _workspace, "zai", "openai-chat", TeamSubscriptionKind.OpenAiCompatibleEndpoint, "key-1", "https://api.z.ai/api/coding/paas/v4/", "glm-4.7", ["glm-4.7"], null, Priority: 0, Weight: 1, TeamLoadBalanceStrategy.FillFirst, "GLM #1"),
            new ResolvedTeamProviderConfig("z2", _workspace, "zai-2", "openai-chat", TeamSubscriptionKind.OpenAiCompatibleEndpoint, "key-2", "https://api.z.ai/api/coding/paas/v4", "glm-4.7", ["glm-4.7"], null, Priority: 1, Weight: 1, TeamLoadBalanceStrategy.FillFirst, "GLM #2"),
            new ResolvedTeamProviderConfig("vllm", _workspace, "local-vllm", "openai-chat", TeamSubscriptionKind.OpenAiCompatibleEndpoint, "key-3", "https://vllm.local/v1", "glm-4.7", ["glm-4.7"], null, Priority: 0, Weight: 1, TeamLoadBalanceStrategy.FillFirst, "Local vLLM"),
        ]);

        var store = new NoeAgentSessionStore(Path.Combine(_root.FullName, "sessions-ep"));
        var compactor = new NoeAgentCompactor(store, model, loadBalancer: lb);
        var loop = new NoeAgentLoop(model, new NoeAgentTools(new NoOpRedactor()), store, compactor, lb);
        var engine = new NoeAgentEngine(teams, model, store, loop, compactor, loadBalancer: lb);

        var workDir = Directory.CreateDirectory(Path.Combine(_root.FullName, "repo-ep")).FullName;
        var result = await engine.RunAsync(new(_workspace, new ThreadId("thr-ep"), "run-ep",
            [NoeChatMessage.UserText("hi")], workDir, "zai", "glm-4.7"), CancellationToken.None);

        Assert.True(result.Succeeded);
        Assert.Equal("From GLM #2", result.Outcome!.Output);
        Assert.Equal(["zai", "zai-2"], model.SeenProviderKeys);
        Assert.DoesNotContain("local-vllm", model.SeenProviderKeys);
    }

    [Fact]
    public async Task AgentEngine_DoesNotFailOverAfterStreamingStarted()
    {
        var lb = new NoeAccountLoadBalancer();
        var model = new ScriptedMultiAccountClient();
        model.StreamThenFail("claude", "partial text", new NoeModelException(NoeModelErrorKind.Transient, "dropped"));
        model.ReplyWith("claude-2", "should not duplicate");

        var teams = new StaticTeamService([
            new ResolvedTeamProviderConfig("c1", _workspace, "claude", "claude-code", TeamSubscriptionKind.ClaudeCodeCli, null, null, "sonnet", ["sonnet"], "a1", Priority: 0, Weight: 1, TeamLoadBalanceStrategy.FillFirst),
            new ResolvedTeamProviderConfig("c2", _workspace, "claude-2", "claude-code", TeamSubscriptionKind.ClaudeCodeCli, null, null, "sonnet", ["sonnet"], "a2", Priority: 1, Weight: 1, TeamLoadBalanceStrategy.FillFirst),
        ]);

        var store = new NoeAgentSessionStore(Path.Combine(_root.FullName, "sessions-stream"));
        var compactor = new NoeAgentCompactor(store, model, loadBalancer: lb);
        var loop = new NoeAgentLoop(model, new NoeAgentTools(new NoOpRedactor()), store, compactor, lb) { RetryDelays = [] };
        var engine = new NoeAgentEngine(teams, model, store, loop, compactor, loadBalancer: lb);

        var workDir = Directory.CreateDirectory(Path.Combine(_root.FullName, "repo-stream")).FullName;
        var result = await engine.RunAsync(new(_workspace, new ThreadId("thr-s"), "run-s",
            [NoeChatMessage.UserText("hi")], workDir, "claude", "sonnet"), CancellationToken.None);

        Assert.False(result.Succeeded);
        Assert.Equal(["claude"], model.SeenProviderKeys);
    }

    [Fact]
    public async Task TeamSubscriptionService_MultiAccountLifecycleDefaultHandoverAndStrategyPersistence()
    {
        var dbPath = Path.Combine(_root.FullName, "teams.db");
        var liveStore = new SqliteLiveWorkspaceStore(dbPath);
        var subStore = new LiveTeamSubscriptionStore(liveStore);
        var identity = new InMemoryIdentityStore();
        var sessions = new IdentitySessionService(identity, Options.Create(new IdentitySessionOptions()), TimeProvider.System);
        var deletedHomes = new List<(WorkspaceId, TeamSubscriptionKind, string)>();
        var discovery = new FakeCodexDiscovery();

        var service = new TeamSubscriptionService(subStore, identity, sessions,
            discovery: discovery,
            deleteCliHome: (ws, kind, acc) => deletedHomes.Add((ws, kind, acc)));

        var seedUser = new ViewerContext(new("owner-1"), "Owner", "owner", new("initial"), WorkspaceRole.Owner);
        await identity.ExecuteAsync(tx =>
        {
            tx.PutUser(new(new(seedUser.UserId, seedUser.DisplayName, seedUser.Handle, "#6366f1", DateTimeOffset.UtcNow), null));
            return true;
        }, CancellationToken.None);
        var team = await service.CreateTeamAsync(seedUser, new("Team"));
        var viewer = seedUser with { WorkspaceId = team.TeamId };

        var first = await service.UpsertSubscriptionAsync(viewer, new("codex", "codex-cli", "Codex Personal",
            TeamSubscriptionKind.CodexCli, null, null, "auto", ["auto"], Enabled: true, UseAsFirstDefault: true, AccountId: "acct-one", Priority: 0, Weight: 2));
        var second = await service.UpsertSubscriptionAsync(viewer, new("codex-2", "codex-cli", "Codex Work",
            TeamSubscriptionKind.CodexCli, null, null, "auto", ["auto"], Enabled: true, UseAsFirstDefault: true, AccountId: "acct-two", Priority: 1, Weight: 1));

        // Discovery fails on acct-one, automatically succeeds via acct-two!
        Assert.True(await service.DiscoverModelsAsync(viewer, force: true));

        // Update load-balancing strategy to RoundRobin and verify persistence.
        var updated = await service.UpdateModelDefaultsAsync(viewer, new("codex", "gpt-5.4", LoadBalanceStrategy: TeamLoadBalanceStrategy.RoundRobin));
        Assert.Equal(TeamLoadBalanceStrategy.RoundRobin, updated.LoadBalanceStrategy);
        Assert.Equal("acct-one", updated.Subscriptions.Single(s => s.ProviderKey == "codex").AccountId);
        Assert.Equal(2, updated.Subscriptions.Single(s => s.ProviderKey == "codex").Weight);

        // Deleting primary default account transfers default to sibling codex-2 and invokes CLI home cleanup!
        Assert.True(await service.DeleteSubscriptionAsync(viewer, first.SubscriptionId));
        var afterDelete = await service.GetTeamCatalogAsync(viewer);
        Assert.Equal("codex-2", afterDelete.DefaultProviderKey);
        Assert.Equal("gpt-5.4", afterDelete.DefaultModelId);
        Assert.Equal(TeamLoadBalanceStrategy.RoundRobin, afterDelete.LoadBalanceStrategy);
        Assert.Single(deletedHomes);
        Assert.Equal((viewer.WorkspaceId, TeamSubscriptionKind.CodexCli, "acct-one"), deletedHomes[0]);
    }

    [Fact]
    public async Task MultiAccountQuota_GlmReadsAllAccountsAndQuotaAdviceRecommendsShift()
    {
        var now = new DateTimeOffset(2026, 12, 22, 12, 0, 0, TimeSpan.Zero);
        var clock = new FakeTimeProvider(now);
        var lb = new NoeAccountLoadBalancer(clock);
        var teams = new StaticTeamService([
            new ResolvedTeamProviderConfig("z1", _workspace, "zai", "openai-chat", TeamSubscriptionKind.OpenAiCompatibleEndpoint, "key-heavy", "https://api.z.ai/api/coding/paas/v4", "glm-4.7", ["glm-4.7"], DisplayName: "GLM Account 1"),
            new ResolvedTeamProviderConfig("z2", _workspace, "zai-2", "openai-chat", TeamSubscriptionKind.OpenAiCompatibleEndpoint, "key-fresh", "https://api.z.ai/api/coding/paas/v4", "glm-4.7", ["glm-4.7"], DisplayName: "GLM Account 2"),
        ]);

        var handler = new StubHttpHandler(req =>
        {
            var auth = req.Headers.TryGetValues("Authorization", out var vals) ? vals.FirstOrDefault() : "";
            var heavy = auth!.Contains("key-heavy", StringComparison.Ordinal);
            if (req.RequestUri!.AbsolutePath.Contains("subscription", StringComparison.Ordinal))
                return JsonResponse("""{"data":[{"status":"VALID","inCurrentPeriod":true,"productName":"GLM Pro"}]}""");
            var resetMs = now.AddDays(4).ToUnixTimeMilliseconds();
            var pct = heavy ? 92 : 10;
            return JsonResponse($$$"""{"data":{"limits":[{"type":"TOKENS_LIMIT","unit":6,"percentage":{{{pct}}},"nextResetTime":{{{resetMs}}}}]}}""");
        });

        var glm = new GlmWorkspaceRateLimits(teams, handler, clock, lb);
        var report = await glm.ReadReportAsync(_workspace, refresh: true, CancellationToken.None);

        Assert.Equal(2, report.Windows.Count);
        var accounts = QuotaAdvice.Accounts(report.Windows);
        Assert.Equal(2, accounts.Count);
        Assert.Contains(accounts, a => a.PoolLabel == "GLM Account 1");
        Assert.Contains(accounts, a => a.PoolLabel == "GLM Account 2");

        var useNext = QuotaAdvice.UseNext(accounts, QuotaPaceMode.Weekly, now);
        Assert.Equal("GLM Account 2", useNext["zai"].Account.PoolLabel);

        var advice = QuotaAdvice.Build(accounts, QuotaPaceMode.Weekly, now);
        Assert.Contains(advice.Shifts, s => s.From.Account.PoolLabel == "GLM Account 1" && s.To.Account.PoolLabel == "GLM Account 2");

        // Load balancer also received live quota updates for both accounts!
        var status = lb.GetStatus(_workspace);
        Assert.Equal(8.0, status.Single(s => s.SubscriptionId == "z1").QuotaRemainingPct);
        Assert.Equal(90.0, status.Single(s => s.SubscriptionId == "z2").QuotaRemainingPct);
    }

    private NoeTeamModelProvider MakeProvider(string subId, string key, TeamSubscriptionKind kind, string type,
        int priority = 0, int weight = 1, string? accountId = null, string? baseUrl = null) =>
        new(_workspace, key, type, kind, baseUrl, "m1", ["m1"], NoeModelCredential.None, true,
            subId, accountId, priority, weight);

    private sealed class FakeCodexDiscovery : ICodexModelDiscovery
    {
        public Task<IReadOnlyList<string>> DiscoverAsync(WorkspaceId workspace, CancellationToken ct) =>
            Task.FromException<IReadOnlyList<string>>(new InvalidOperationException("legacy missing"));

        public Task<IReadOnlyList<string>> DiscoverAsync(WorkspaceId workspace, string? accountId, CancellationToken ct) =>
            accountId == "acct-two"
                ? Task.FromResult<IReadOnlyList<string>>(["gpt-5.4", "gpt-5.3-codex"])
                : Task.FromException<IReadOnlyList<string>>(new InvalidOperationException("expired"));
    }

    private sealed class StaticTeamService(IReadOnlyList<ResolvedTeamProviderConfig> providers) : INoeTeamSubscriptionService
    {
        public Task<IReadOnlyList<ResolvedTeamProviderConfig>> ResolveTeamProvidersAsync(WorkspaceId teamId, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<ResolvedTeamProviderConfig>>(providers.Where(p => p.TeamId == teamId).ToArray());

        public Task<IReadOnlyList<TeamSummaryDto>> ListMyTeamsAsync(ViewerContext viewer, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<TeamSummaryDto> CreateTeamAsync(ViewerContext viewer, CreateTeamRequest request, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<TeamModelCatalogSnapshot> GetTeamCatalogAsync(ViewerContext viewer, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<TeamSubscriptionSummaryDto> UpsertSubscriptionAsync(ViewerContext viewer, UpsertTeamSubscriptionRequest request, string? subscriptionId = null, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<bool> DeleteSubscriptionAsync(ViewerContext viewer, string subscriptionId, CancellationToken ct = default) => throw new NotSupportedException();
        public Task<TeamModelCatalogSnapshot> UpdateModelDefaultsAsync(ViewerContext viewer, UpdateTeamModelDefaultsRequest request, CancellationToken ct = default) => throw new NotSupportedException();
    }

    private sealed class ScriptedMultiAccountClient : INoeModelClient
    {
        private readonly ConcurrentDictionary<string, Queue<Func<IAsyncEnumerable<NoeModelEvent>>>> _scripts = new(StringComparer.Ordinal);
        public List<string> SeenProviderKeys { get; } = [];
        public List<bool> SeenFailFastFlags { get; } = [];

        public void FailNext(string providerKey, NoeModelException ex) =>
            Enqueue(providerKey, () => ThrowImmediately(ex));

        public void StreamThenFail(string providerKey, string partial, NoeModelException ex) =>
            Enqueue(providerKey, () => EmitThenThrow(partial, ex));

        public void ReplyWith(string providerKey, string text) =>
            Enqueue(providerKey, () => EmitReply(text));

        private void Enqueue(string key, Func<IAsyncEnumerable<NoeModelEvent>> action) =>
            _scripts.GetOrAdd(key, _ => new()).Enqueue(action);

        public bool Supports(NoeModelEndpoint endpoint) => true;

        public IAsyncEnumerable<NoeModelEvent> StreamAsync(NoeModelRequest request, CancellationToken ct)
        {
            SeenProviderKeys.Add(request.Endpoint.ProviderKey);
            SeenFailFastFlags.Add(request.FailFastOnRateLimit);
            if (_scripts.TryGetValue(request.Endpoint.ProviderKey, out var queue) && queue.Count > 0)
                return queue.Dequeue()();
            return EmitReply("default");
        }

        private static async IAsyncEnumerable<NoeModelEvent> ThrowImmediately(NoeModelException ex)
        {
            await Task.Yield();
            throw ex;
#pragma warning disable CS0162
            yield break;
#pragma warning restore CS0162
        }

        private static async IAsyncEnumerable<NoeModelEvent> EmitThenThrow(string partial, NoeModelException ex)
        {
            await Task.Yield();
            yield return new NoeModelEvent.TextDelta(partial);
            throw ex;
        }

        private static async IAsyncEnumerable<NoeModelEvent> EmitReply(string text)
        {
            await Task.Yield();
            yield return new NoeModelEvent.TextDelta(text);
            yield return new NoeModelEvent.Completed(NoeStopReason.EndTurn);
        }
    }

    private sealed class StubHttpHandler(Func<HttpRequestMessage, HttpResponseMessage> respond) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(respond(request));
    }

    private static HttpResponseMessage JsonResponse(string json) =>
        new(HttpStatusCode.OK) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    private sealed class NoOpRedactor : ISecretRedactor
    {
        public ValueTask<string> RedactAsync(string input, CancellationToken ct) => ValueTask.FromResult(input);
    }
}
