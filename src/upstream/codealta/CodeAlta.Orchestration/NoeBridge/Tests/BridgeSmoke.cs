#:property PublishAot=false
#:project ../../CodeAlta.Orchestration.csproj
// NOE: C08b standalone smoke test. Uses a local executor, no credentials or provider network.
using CodeAlta.Agent;
using CodeAlta.Agent.Runtime;
using CodeAlta.Catalog;
using CodeAlta.Orchestration.Hosting;
using CodeAlta.Orchestration.NoeBridge;
using CodeAlta.Plugins;
using CodeAlta.Plugins.Abstractions;
using static CodeAlta.Orchestration.NoeBridge.NoeSessionCommandStatus;

var root = Directory.CreateTempSubdirectory("noe-c08b-").FullName;
var session = Guid.NewGuid().ToString("D");
var provider = new ModelProviderDescriptor(new("test"), "Test") { DefaultModelId = "offline" };
var executor = new TestExecutor();
var hook = new TestHook();
var disabledClock = new TestTime();
using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(45));
var token = timeout.Token;
int assertions = 0;
void Check(bool condition, string label)
{
    if (!condition) throw new InvalidOperationException(label);
    assertions++;
}
try
{
    var archive = new StatisticsArchiveStore(root);
    await archive.SaveAsync(session, [1, 2, 3], null, token);
    var marker = Path.GetDirectoryName(archive.DatabasePath) + ".initialized";
    var originalArchive = File.ReadAllBytes(archive.DatabasePath);
    var originalMarker = File.ReadAllBytes(marker);
    var catalog = new CatalogOptions { GlobalRoot = root };
    await using var database = ApplicationDatabase.Create(catalog);
    var resumes = new SessionResumeStore(database);
    var pending = new SessionResumeRecord(session, "resume", DateTimeOffset.UtcNow.AddMinutes(-1), "test", 2, "test:offline", "limit");
    Check(await resumes.SaveAsync(pending, token), "seed resume");
    int statistics = 0;
    var definition = new BuiltInPluginDefinition
    {
        Id = "statistics", DisplayName = "Statistics",
        Factory = () => { statistics++; throw new InvalidOperationException("Statistics was started"); },
    };
    new CodeAltaConfigStore(catalog).SaveGlobalModelTiers(new([], [new("test", "offline", [])], []),
        new(true, true, false) { Resume = true });
    var options = new CodeAltaHostOptions
    {
        GlobalRoot = root, CurrentProjectPath = root, ReadsUserHome = false, IsHeadless = true,
        ApplicationDatabase = database, SessionLeaseOwner = "test", FollowExternalSessions = true,
        PluginBuiltIns = [definition, definition with { Id = "disabled", EnabledByDefault = false }],
        NoeBridge = new() { CompactionHook = hook }, TimeProvider = disabledClock,
        ConfigureModelProviders = registry => registry.RegisterOrReplace(provider, () => new AgentModelProviderRuntime(provider,
            new() { ProtocolFamily = "test", ProviderKey = "test", DisplayName = "Test", TransportKind = AgentTransportKind.OpenAIResponses },
            executor)),
    };
    await using (var host = await CodeAltaHost.CreateAsync(options, token))
    {
        var bridge = host.NoeBridge ?? throw new InvalidOperationException("Missing bridge");
        Check(statistics == 0, "statistics and unrelated disabled plugins never constructed");
        host.RuntimeService.SetShownSessions([session]);
        host.RuntimeService.SetShownSessions([]);
        Check(!host.RuntimeService.TakesSessionLeases && host.ExternalSessions is null, "coordination off");
        Check(host.Commands.PendingResumes.Count == 0, "resume not armed");
        Check((await bridge.ExportPendingResumesAsync(token)).Single() == pending, "overdue resume exported");
        async Task<NoeSessionCommandResult> Submit(NoeSessionCommand payload, NoeSessionCommandStatus expected, string? id = null)
        {
            var envelope = new NoeSessionCommandEnvelope(id ?? Guid.NewGuid().ToString("D"), session, 7, payload);
            var result = await bridge.SubmitAsync(envelope, token);
            Console.WriteLine($"{payload} => {result.Status} {result.Code}");
            Check(result.Status == expected, $"{payload} failed with {result}");
            Check(result.SessionId == session && result.OwnerEpoch == 7 && result.CommandId == envelope.CommandId, "identity");
            return result;
        }
        await Submit(new NoeSessionCommand.Open(), NotFound);
        await Submit(new NoeSessionCommand.Send("no session"), NotFound);
        await Submit(new NoeSessionCommand.Start("missing"), NotFound);
        await Submit(new NoeSessionCommand.Start("test", Title: "Offline test"), Accepted);
        var state = await bridge.GetStateAsync(session, token);
        Check(state.Target is { RunId: null } && state.ProviderKey == "test", "opened");
        await Submit(new NoeSessionCommand.Start("test"), Failed);
        await Submit(new NoeSessionCommand.Send(" "), Failed);
        async Task<List<NoeSessionEvent>> Observe()
        {
            var events = new List<NoeSessionEvent>();
            await foreach (var item in bridge.SubscribeAsync(session, token)) events.Add(item);
            return events;
        }
        var first = Observe();
        var second = Observe();
        var send = await Submit(new NoeSessionCommand.Send("hello"), Accepted, "fixed");
        var replay = await Submit(new NoeSessionCommand.Send("hello"), Accepted, "fixed");
        Check(send.RunId is not null && send.RunId == replay.RunId && executor.Count == 1, "in-memory replay");
        await Submit(new NoeSessionCommand.Send("changed"), Failed, "fixed");
        await Submit(new NoeSessionCommand.Compact((await bridge.GetStateAsync(session, token)).Target!), Accepted);
        Check(hook.Manual == 1, "C08a manual hook");
        executor.Hold = true;
        var sending = bridge.SubmitAsync(new("held", session, 7, new NoeSessionCommand.Send("wait")), token);
        await executor.Started.Task.WaitAsync(token);
        var target = (await bridge.GetStateAsync(session, token)).Target!;
        Check(target.RunId is not null, "active run");
        await Submit(new NoeSessionCommand.Send("busy"), Busy);
        await Submit(new NoeSessionCommand.Close(), Busy);
        await Submit(new NoeSessionCommand.Compact(target), Busy);
        await Submit(new NoeSessionCommand.Steer(target, "change"), Accepted);
        await Submit(new NoeSessionCommand.Interrupt(target with { RunId = "wrong" }), NotFound);
        await Submit(new NoeSessionCommand.Interrupt(target), Accepted);
        await sending;
        await host.RuntimeService.WhenSettledAsync(session, token);
        await Submit(new NoeSessionCommand.Close(), Accepted);
        Check((await bridge.GetStateAsync(session, token)).Target is null, "detached");
        var events = await first;
        Check(events.Count > 0 && events.SequenceEqual(await second), "multicast");
        Check(events.All(e => e.SessionId == session && e.Cursor.RuntimeInstanceId == state.Cursor.RuntimeInstanceId)
            && events.Zip(events.Skip(1)).All(pair => pair.First.Cursor.Position < pair.Second.Cursor.Position), "ordered events");
        Check(events.Any(e => e.Kind == "contentCompleted" && e.Text == "answer"), "normalized content");
        Check(events.Any(e => e.Usage?.InputTokens == 123), "normalized usage");
        await Submit(new NoeSessionCommand.Open(), Accepted);
        Check((await bridge.GetStateAsync(session, token)).Target!.AttachmentGeneration != target.AttachmentGeneration, "reattached");
        await Submit(new NoeSessionCommand.Compact(target), NotFound);
        var quotaEvents = Observe();
        executor.Hold = false;
        executor.ExhaustQuota = true;
        await Submit(new NoeSessionCommand.Send("no quota left"), Failed);
        await host.RuntimeService.WhenSettledAsync(session, token);
        await Submit(new NoeSessionCommand.Close(), Accepted);
        Check((await quotaEvents).Any(e => e.Text?.Contains("no other model of the standard tier") == true), "quota fallback ran");
        Check(!disabledClock.Armed.Task.IsCompleted, "no timer for restored or newly exhausted sessions");
        await Submit(new NoeSessionCommand.Close(), NotFound);
        Check(host.Commands.PendingResumes.Count == 0, "no pending timers");
        Check((await bridge.ExportPendingResumesAsync(token)).Single() == pending, "resume unchanged");
        Check(!Directory.Exists(new SessionLeaseStore(catalog).LeasesDirectory), "no leases directory");
        Check(!Directory.Exists(new SessionMarkerStore(catalog).MarkersDirectory), "no markers directory");
    }
    Check((await resumes.ReadAllAsync(token)).Single() == pending, "resume retained");
    Check(originalArchive.SequenceEqual(File.ReadAllBytes(archive.DatabasePath)), "archive unchanged");
    Check(originalMarker.SequenceEqual(File.ReadAllBytes(marker)), "marker unchanged");
    // A default host, and a bridge host explicitly keeping upstream services, must both arm future resumes.
    Check(await resumes.SaveAsync(pending with { ResumeAt = DateTimeOffset.UtcNow.AddHours(1) }, token), "seed future resume");
    foreach (var optIn in new[] { false, true })
    {
        var time = new TestTime();
        await using var standard = await CodeAltaHost.CreateAsync(new()
        {
            GlobalRoot = root, CurrentProjectPath = root, ReadsUserHome = false, ApplicationDatabase = database,
            SessionLeaseOwner = "test", FollowExternalSessions = true, TimeProvider = time,
            PluginBuiltIns = [definition with { PluginType = typeof(TestPlugin), Factory = () => new TestPlugin() }],
            NoeBridge = optIn ? new()
            {
                DisableLocalSessionCoordination = false,
                DisableSessionResumeTimers = false,
                DisableStatisticsArchiveTimers = false,
            } : null,
        }, token);
        await time.Armed.Task.WaitAsync(token);
        Check((standard.NoeBridge is not null) == optIn, "bridge opt-in");
        Check(standard.RuntimeService.TakesSessionLeases && standard.ExternalSessions is not null, "local coordination enabled");
        Check(standard.Commands.PendingResumes.Single().ResumeId == pending.ResumeId, "resume restored");
        Check(standard.PluginRuntime.ActivePlugins.Any(plugin => plugin.Instance is TestPlugin), "statistics enabled");
        try
        {
            await using var unexpected = await CodeAltaHost.CreateAsync(new()
            {
                NoeBridge = new(), PrestartedPluginRuntime = standard.PluginRuntime, GlobalRoot = root,
            }, token);
            throw new InvalidOperationException("Accepted a borrowed Statistics worker");
        }
        catch (ArgumentException) { Check(standard.PluginRuntime.IsStarted, "borrowed plugin runtime retained"); }
    }
    Console.WriteLine($"C08b passed {assertions} checks.");
}
finally
{
    Directory.Delete(root, recursive: true);
}

sealed class TestExecutor : IModelProviderTurnExecutor
{
    public bool Hold;
    public bool ExhaustQuota;
    public int Count;
    public TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public async Task<AgentTurnResponse> ExecuteTurnAsync(AgentTurnRequest request, Func<AgentTurnDelta, CancellationToken, ValueTask> onUpdate,
        CancellationToken cancellationToken = default)
    {
        Interlocked.Increment(ref Count);
        if (ExhaustQuota)
            throw new AgentProviderFailureException("quota", new(AgentFailureKind.QuotaExhausted, DateTimeOffset.UtcNow.AddHours(2)));
        if (Hold)
        {
            Started.TrySetResult();
            await Task.Delay(Timeout.Infinite, cancellationToken);
        }
        return new()
        {
            AssistantMessage = new(AgentConversationRole.Assistant, [new AgentMessagePart.Text("answer")]),
            Usage = new(LastOperation: new(Model: "offline", InputTokens: 123, OutputTokens: 2)),
        };
    }
}

sealed class TestHook : IAgentCompactionHook
{
    public int Manual;
    public ValueTask<AgentPreparedCompaction?> BeforeCompactAsync(AgentCompactionHookContext context, CancellationToken cancellationToken)
    {
        if (context.Trigger == AgentCompactionHookTrigger.Manual) Interlocked.Increment(ref Manual);
        return ValueTask.FromResult<AgentPreparedCompaction?>(null);
    }
    public ValueTask AfterCompactAsync(AgentCompactionHookResult result, CancellationToken cancellationToken) => ValueTask.CompletedTask;
}

sealed class TestPlugin : PluginBase;

sealed class TestTime : TimeProvider
{
    public TaskCompletionSource Armed { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
    {
        Armed.TrySetResult();
        return base.CreateTimer(callback, state, dueTime, period);
    }
}
