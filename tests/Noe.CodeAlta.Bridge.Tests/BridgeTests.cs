using System.Collections.Concurrent;
using System.Text.Json;
using CodeAlta.Agent;
using CodeAlta.Agent.Runtime;
using CodeAlta.Catalog;
using CodeAlta.Orchestration.NoeBridge;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Providers;
using Noe.Agents.Orchestration;
using Noe.Compaction.Background;
using Noe.Contracts.Agents;
using Noe.Contracts.Policy;
using Noe.Contracts.Providers;
using Noe.Execution.Admission;
using Noe.Execution.Events;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Providers.Routing;
using Noe.Secrets.Crypto;
using Noe.Secrets.Service;
using NSubstitute;
using ProjectId = Noe.Primitives.ProjectId;
using static Noe.Execution.Admission.SessionBridgeStatus;

namespace Noe.CodeAlta.Bridge.Tests;

public sealed class BridgeTests : IDisposable
{
    private readonly string _root = Directory.CreateTempSubdirectory("noe-bridge-").FullName;
    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(45));
    private readonly Executor _executor = new();
    private readonly Recorder _events = new();
    private readonly ThreadId _thread = new("noe:thread:one");
    private readonly OwnerEpoch _epoch = new(7);
    private CancellationToken Token => _timeout.Token;

    public void Dispose()
    {
        _timeout.Dispose();
        Directory.Delete(_root, true);
    }

    private ServiceProvider Services(CodeAltaBridgeOptions? options = null, ICommandAdmissionService? admission = null,
        IExecutionEventSink? sink = null)
    {
        var services = new ServiceCollection();
        if (admission is not null) services.AddSingleton(admission);
        services.AddSingleton(sink ?? _events);
        services.AddSingleton<ILiveSessionEventObserver>(_events);
        services.AddNoeCodeAltaBridge(options ?? new()
        {
            DataDir = _root, DefaultProvider = "test", EnvironmentLookup = _ => null,
            ConfigureModelProviders = _executor.Register
        });
        return services.BuildServiceProvider(new ServiceProviderOptions { ValidateOnBuild = true, ValidateScopes = true });
    }

    private AdmittedCommand Command(ThreadCommandKind kind = ThreadCommandKind.Turn, string? text = "hello",
        NoeSessionTarget? target = null, string? model = null, DeliveryMode delivery = DeliveryMode.Queue, string? provider = null)
    {
        var payload = new CodeAltaCommandPayload(Text: text, ProviderId: provider, ModelId: model, Target: target);
        var command = ThreadCommand.Create(CommandId.New(), _thread, _epoch, kind, delivery, true,
            JsonSerializer.Serialize(payload, NoeJsonConventions.Options), DateTimeOffset.UtcNow);
        return new(command, _epoch, new(3), command.Lane, 1, null, command.IssuedAt);
    }

    [Theory]
    [InlineData("OPENAI_API_KEY", "openai", "gpt-5.4-mini")]
    [InlineData("ANTHROPIC_API_KEY", "anthropic", "claude-sonnet-4-6")]
    [InlineData("GOOGLE_API_KEY", "gemini", "gemini-2.5-flash")]
    [InlineData("GEMINI_API_KEY", "gemini", "gemini-2.5-flash")]
    [InlineData("XAI_API_KEY", "xai", "grok-4.3")]
    [InlineData("MISTRAL_API_KEY", "mistral", "mistral-small-latest")]
    [InlineData("ZAI_API_KEY", "zai", "glm-5")]
    [InlineData("DEEPSEEK_API_KEY", "deepseek", "deepseek-v4-flash")]
    [InlineData("OPENROUTER_API_KEY", "openrouter", "openrouter/auto")]
    public async Task BuiltInFirstTurnUsesTheConfiguredProviderWithoutAnExplicitModel(string variable, string key, string model)
    {
        await using var services = Services(new()
        {
            DataDir = _root, EnvironmentLookup = name => name == variable ? "offline-test-key" : null,
            // Keep the real in-memory descriptor. Replace only the executor to avoid external requests.
            ConfigureModelProviders = registry => _executor.Register(registry, Assert.Single(registry.ListProviders()))
        });
        var result = await services.GetRequiredService<ISessionBridgeDispatcher>().SubmitAsync(Command(), Token);
        Assert.True(result.Status == Accepted, result.ToString());
        var ready = services.GetRequiredService<CodeAltaRuntimeHostedService>().GetReadiness();
        Assert.True(ready.ChatReady);
        Assert.Equal(key, ready.DefaultProvider);
        Assert.Equal(model, ready.DefaultModel);
        Assert.Equal(model, _executor.Last!.ModelId);
        Assert.Equal(model, (await services.GetRequiredService<CodeAltaThreadSessionStore>().GetAsync(_thread, Token))!.ModelId);
    }

    [Theory]
    [InlineData("claude-code", "sonnet")]
    [InlineData("codex-cli", "codex-test")]
    [InlineData("openai-compatible", "local-chat")]
    public async Task CatalogProvidesFirstModelWhenDescriptorHasNone(string key, string model)
    {
        _executor.Models = [new(model), new("second")];
        await using var services = Services(new()
        {
            DataDir = _root, EnvironmentLookup = _ => null,
            ConfigureModelProviders = registry => _executor.Register(registry, new(new(key), key))
        });
        var result = await services.GetRequiredService<ISessionBridgeDispatcher>().SubmitAsync(Command(), Token);
        Assert.True(result.Status == Accepted, result.ToString());
        Assert.Equal(model, services.GetRequiredService<CodeAltaRuntimeHostedService>().GetReadiness().DefaultModel);
        Assert.Equal(model, _executor.Last!.ModelId);
    }

    [Fact]
    public async Task EmptyCatalogDoesNotMakeChatReadyAndRejectionReachesObserver()
    {
        await using var services = Services(new()
        {
            DataDir = _root, DefaultProvider = "empty", EnvironmentLookup = _ => null,
            ConfigureModelProviders = registry => _executor.Register(registry, new(new("empty"), "Empty"))
        });
        var result = await services.GetRequiredService<ISessionBridgeDispatcher>().SubmitAsync(Command(), Token);
        Assert.Equal(Failed, result.Status);
        Assert.False(services.GetRequiredService<CodeAltaRuntimeHostedService>().GetReadiness().ChatReady);
        Assert.Equal("error", Assert.Single(_events.Live).Event.Kind);
        Assert.Equal(0, _executor.Calls);
        var explicitModel = await services.GetRequiredService<ISessionBridgeDispatcher>().SubmitAsync(Command(model: "manual"), Token);
        Assert.Equal(Accepted, explicitModel.Status);
        Assert.Equal("manual", _executor.Last!.ModelId);
    }

    [Fact]
    public async Task FirstTurnPrefersTheProviderCatalogWhenTheFallbackIsNotOffered()
    {
        _executor.Models = [new("available-chat")];
        await using var services = Services(new()
        {
            DataDir = _root, EnvironmentLookup = name => name == "ZAI_API_KEY" ? "offline-test-key" : null,
            ConfigureModelProviders = registry => _executor.Register(registry, Assert.Single(registry.ListProviders()))
        });
        var result = await services.GetRequiredService<ISessionBridgeDispatcher>().SubmitAsync(Command(), Token);
        Assert.Equal(Accepted, result.Status);
        Assert.Equal("available-chat", _executor.Last!.ModelId);
        Assert.Equal("available-chat", services.GetRequiredService<CodeAltaRuntimeHostedService>().GetReadiness().DefaultModel);
    }

    [Fact]
    public async Task EnvironmentDefaultsSelectTheRequestedProviderAndModel()
    {
        await using var services = Services(new()
        {
            DataDir = _root,
            EnvironmentLookup = name => name switch
            {
                "OPENAI_API_KEY" or "GOOGLE_API_KEY" => "offline-test-key",
                "NOE_DEFAULT_PROVIDER" => "google-genai",
                "NOE_DEFAULT_MODEL" => " custom-model ",
                _ => null
            },
            ConfigureModelProviders = registry =>
            {
                foreach (var provider in registry.ListProviders()) _executor.Register(registry, provider);
            }
        });
        var result = await services.GetRequiredService<ISessionBridgeDispatcher>().SubmitAsync(Command(), Token);
        Assert.Equal(Accepted, result.Status);
        Assert.Equal("gemini", (await services.GetRequiredService<CodeAltaThreadSessionStore>().GetAsync(_thread, Token))!.ProviderId);
        Assert.Equal("custom-model", _executor.Last!.ModelId);
    }

    [Fact]
    public async Task HostedServiceStartsOnceAndStopsWithIsolatedPlugins()
    {
        await using var services = Services(new()
        {
            DataDir = _root, EnvironmentLookup = _ => null, ConfigureModelProviders = _executor.Register,
            EnableCodexCliPlugin = true, EnableGitPlugin = true, EnableMcpPlugin = true
        });
        var host = services.GetRequiredService<CodeAltaRuntimeHostedService>();
        Assert.Same(host, services.GetRequiredService<IHostedService>());
        Assert.False(host.GetReadiness().Started);
        await Task.WhenAll(host.StartAsync(Token), host.StartAsync(Token));
        Assert.True(host.GetReadiness().Started);
        Assert.Contains("test", host.GetReadiness().ConfiguredProviders);
        Assert.Contains("codex-cli", host.GetReadiness().ConfiguredProviders);
        Assert.Equal(0, host.GetReadiness().ActiveSessionCount);
        Assert.True(Directory.Exists(Path.Combine(_root, "codealta")));
        var dispatcher = services.GetRequiredService<ISessionBridgeDispatcher>();
        Assert.Empty(await dispatcher.ExportPendingResumesAsync(Token));
        var missingLogin = await dispatcher.SubmitAsync(Command(provider: "codex-cli", model: "test"), Token);
        Assert.Equal(Failed, missingLogin.Status);
        Assert.Contains("Sign in", missingLogin.Code);
        await host.StopAsync(Token);
        Assert.False(host.GetReadiness().Started);
    }

    [Fact]
    public async Task StreamsEventsAndReopensExactJournalAfterRestart()
    {
        string session;
        NoeSessionTarget target;
        await using (var services = Services())
        {
            var dispatcher = services.GetRequiredService<CodeAltaSessionDispatcher>();
            var original = Command();
            var result = await dispatcher.SubmitAsync(original, Token);
            Assert.True(result.Status == Accepted, result.ToString());
            Assert.NotNull(result.RunId);
            session = result.SessionId;
            Assert.Equal(original.Command.CommandId.Value, result.CommandId);
            Assert.Equal(_epoch.Value, result.OwnerEpoch);
            var mapping = await services.GetRequiredService<CodeAltaThreadSessionStore>().GetAsync(_thread, Token);
            Assert.Equal(session, mapping!.SessionId);
            Assert.Equal(result.RunId, mapping.LastRunId);
            Assert.Equal(mapping.WorkingDirectory, _executor.Last!.WorkingDirectory);
            Assert.Equal("offline", _executor.Last.ModelId);
            Assert.Equal(1, services.GetRequiredService<CodeAltaRuntimeHostedService>().GetReadiness().ActiveSessionCount);
            Assert.Equal("answer", string.Concat(_events.Sink.OfType<ProviderEvent.TextDelta>().Select(e => e.Text)));
            Assert.Contains(_events.Sink, e => e is ProviderEvent.ReasoningDelta { Text: "thinking" });
            Assert.Contains(_events.Sink, e => e is ProviderEvent.ToolCallStarted { ToolName: "local", ToolCallId: "tool" });
            Assert.Contains(_events.Sink, e => e is ProviderEvent.ToolCallCompleted { Outcome: ToolCallOutcome.Succeeded, ToolCallId: "tool" });
            Assert.Contains(_events.Sink, e => e is ProviderEvent.UsageUpdated { Usage.Input: 100, Usage.CacheRead: 23 });
            Assert.Contains(_events.Sink, e => e is ProviderEvent.TurnCompleted { Usage.CostUsd: 0.03m });
            Assert.Contains(_events.Live, e => e.Event is { Kind: "contentDelta", Text: "ans" });
            Assert.Contains(_events.Live, e => e.Event is { Kind: "contentCompleted", Text: "answer" });
            Assert.Equal(_events.Sink.ToArray(), _events.Live.Select(e => e.ProviderEvent).OfType<ProviderEvent>().ToArray());
            Assert.All(_events.Sink, e =>
            {
                Assert.Equal(result.RunId, e.RunId.Value);
                Assert.True(e.IsOwnedBy(_thread, _epoch));
            });
            var count = _events.Sink.Count;
            Assert.Equal(result, await dispatcher.SubmitAsync(original, Token));
            Assert.Equal(count, _events.Sink.Count);
            Assert.Equal(1, _executor.Calls);
            var source = services.GetRequiredService<ICompactionSessionSource>();
            var context = await source.GetCurrentAsync(_thread, Token);
            Assert.Equal(session, context!.Session.NativeSessionId.Value);
            Assert.Equal(new AuthorityTerm(3), context.AuthorityTerm);
            target = (await dispatcher.GetStateAsync(_thread, Token))!.Target!;
            Assert.Null(target.RunId);
            Assert.Equal(Accepted, (await dispatcher.SubmitAsync(Command(ThreadCommandKind.Compact, target: target), Token)).Status);
        }

        await using var restarted = Services();
        var reopened = restarted.GetRequiredService<CodeAltaSessionDispatcher>();
        Assert.Null(await restarted.GetRequiredService<ICompactionSessionSource>().GetCurrentAsync(_thread, Token));
        var second = await reopened.SubmitAsync(Command(text: "again"), Token);
        Assert.True(second.Status == Accepted, second.ToString());
        Assert.Equal(session, second.SessionId);
        Assert.Contains(_executor.Last!.Conversation, m => m.Role == AgentConversationRole.Assistant &&
            m.Parts.OfType<AgentMessagePart.Text>().Any(p => p.Value == "answer"));
        Assert.Equal(NotFound, (await reopened.SubmitAsync(Command(ThreadCommandKind.Compact, target: target), Token)).Status);
        Assert.Equal(Accepted, (await reopened.SubmitAsync(Command(ThreadCommandKind.Detach), Token)).Status);
        Assert.Null(await restarted.GetRequiredService<ICompactionSessionSource>().GetCurrentAsync(_thread, Token));
        Assert.Null((await reopened.GetStateAsync(_thread, Token))!.Target);
    }

    [Fact]
    public async Task ResumeReopensTheMappedJournalAndRejectsForeignSessionIds()
    {
        await using var services = Services();
        var dispatcher = services.GetRequiredService<CodeAltaSessionDispatcher>();
        var first = await dispatcher.SubmitAsync(Command(), Token);
        var store = services.GetRequiredService<CodeAltaThreadSessionStore>();
        Assert.Equal(_thread, await store.FindNoeThreadIdBySessionId(Guid.Parse(first.SessionId), Token));
        Assert.Null(await store.FindNoeThreadIdBySessionId(Guid.NewGuid(), Token));
        Assert.Equal(Accepted, (await dispatcher.SubmitAsync(Command(ThreadCommandKind.Detach), Token)).Status);

        AdmittedCommand Resume(string session)
        {
            var resume = new UpstreamResumeRecord(session, "resume-id", DateTimeOffset.UtcNow, "test", 1, "test:offline", "limit");
            var input = ThreadCommand.Create(UpstreamResumeImporter.CommandIdFor(session, resume.ResumeId), _thread, _epoch,
                ThreadCommandKind.Turn, DeliveryMode.Queue, false, JsonSerializer.Serialize(resume, NoeJsonConventions.Options), resume.ResumeAt);
            return new(input, _epoch, new(3), input.Lane, 1, null, input.IssuedAt);
        }
        Assert.Equal(NotFound, (await dispatcher.SubmitAsync(Resume(Guid.NewGuid().ToString("D")), Token)).Status);
        var completed = await dispatcher.SubmitAsync(Resume(first.SessionId), Token);
        Assert.True(completed.Status == Accepted, completed.ToString());
        Assert.Equal(first.SessionId, completed.SessionId);
        Assert.Equal(2, _executor.Calls);
        Assert.Contains(_executor.Last!.Conversation, m => m.Role == AgentConversationRole.Assistant);
        Assert.Contains(_executor.Last.Conversation.SelectMany(m => m.Parts).OfType<AgentMessagePart.Text>(),
            part => part.Value.Contains("[CodeAlta resume]"));
    }

    [Fact]
    public async Task PendingResumeUsesTheOwningNoeThreadForAdmissionAfterRestart()
    {
        string session;
        await using (var original = Services())
            session = (await original.GetRequiredService<ISessionBridgeDispatcher>().SubmitAsync(Command(), Token)).SessionId;
        var catalog = new CatalogOptions { GlobalRoot = Path.Combine(_root, "codealta") };
        await using (var db = ApplicationDatabase.Create(catalog))
        {
            var pending = new SessionResumeRecord(session, "scheduled", DateTimeOffset.UtcNow.AddMinutes(-1),
                "test", 1, "test:offline", "limit");
            Assert.True(await new SessionResumeStore(db).SaveAsync(pending, Token));
        }

        await using var restarted = Services();
        var dispatcher = restarted.GetRequiredService<ISessionBridgeDispatcher>();
        var resume = Assert.Single(await dispatcher.ExportPendingResumesAsync(Token));
        Assert.Equal(_thread.Value, resume.SessionId);
        var input = ThreadCommand.Create(UpstreamResumeImporter.CommandIdFor(resume.SessionId, resume.ResumeId),
            new(resume.SessionId), _epoch, ThreadCommandKind.Turn, DeliveryMode.Queue, false,
            JsonSerializer.Serialize(resume, NoeJsonConventions.Options), resume.ResumeAt);
        var result = await dispatcher.SubmitAsync(new(input, _epoch, new(3), input.Lane, 1, null, input.IssuedAt), Token);
        Assert.Equal(Accepted, result.Status);
        Assert.Equal(session, result.SessionId);
        Assert.Equal(resume, Assert.Single(await dispatcher.ExportPendingResumesAsync(Token)));
    }

    [Fact]
    public async Task RequestedModelAndRunReachTheExecutionKernel()
    {
        var attempts = new InMemoryRunAttemptStore();
        var facts = new InMemoryRunFactStore();
        await using var sink = new ExecutionEventSink(attempts, new RunFactRecorder(facts), new OwnerEpochTracker());
        await using var services = Services(sink: sink);
        var dispatcher = services.GetRequiredService<CodeAltaSessionDispatcher>();
        var sent = await dispatcher.SubmitAsync(Command(model: "alternate"), Token);
        Assert.True(sent.Status == Accepted, sent.ToString());
        Assert.Equal("alternate", _executor.Last!.ModelId);
        Assert.Equal("alternate", (await dispatcher.GetStateAsync(_thread, Token))!.ModelId);
        var attempt = await attempts.GetLatestAsync(new(sent.RunId!), Token);
        Assert.Equal(RunStatus.Completed, attempt!.Attempt.Status);
        Assert.Equal(0.03m, attempt.Attempt.Usage.CostUsd);
        Assert.Equal("alternate", Assert.Single(await facts.QueryAsync(RunFactQuery.All, Token)).Fact.ModelId);
        Assert.Equal(1, attempt.ToolCallCount);
        var context = await services.GetRequiredService<ICompactionSessionSource>().GetCurrentAsync(_thread, Token);
        Assert.NotNull(context);
        Assert.True(context.Cursor > 0);
    }

    [Fact]
    public async Task LiveSteerAndInterruptRequireTheExactTarget()
    {
        await using var services = Services();
        var dispatcher = services.GetRequiredService<CodeAltaSessionDispatcher>();
        _executor.Hold = true;
        var pending = dispatcher.SubmitAsync(Command(), Token);
        await _executor.Started.Task.WaitAsync(Token);
        var target = (await dispatcher.GetStateAsync(_thread, Token))!.Target!;
        Assert.NotNull(target.RunId);
        Assert.Equal(Busy, (await dispatcher.SubmitAsync(Command(), Token)).Status);
        Assert.Equal(Failed, (await dispatcher.SubmitAsync(Command(ThreadCommandKind.Cancel), Token)).Status);
        var wrong = target with { AttachmentGeneration = target.AttachmentGeneration + 1 };
        Assert.Equal(NotFound, (await dispatcher.SubmitAsync(Command(ThreadCommandKind.Interrupt, target: wrong), Token)).Status);
        Assert.Equal(NotFound, (await dispatcher.SubmitAsync(Command(ThreadCommandKind.Cancel, target: target with { RunId = "stale" }), Token)).Status);
        var steer = await dispatcher.SubmitAsync(Command(text: "adjust", target: target, delivery: DeliveryMode.Steer), Token);
        Assert.Equal(Accepted, steer.Status);
        Assert.Equal(target.RunId, steer.RunId);
        Assert.Equal(Accepted, (await dispatcher.SubmitAsync(Command(ThreadCommandKind.Interrupt, target: target), Token)).Status);
        await pending.WaitAsync(Token);
        Assert.True(_executor.Stopped.Task.IsCompleted);
        Assert.Null((await dispatcher.GetStateAsync(_thread, Token))!.Target!.RunId);
    }

    [Fact]
    public async Task BranchUsesIsolatedSessionAndCancelsRunningExecutor()
    {
        await using var services = Services();
        var runner = services.GetRequiredService<IBranchRunner>();
        var route = FlashRouter.CreateDefault().Route(new());
        route = route with { Wire = route.Wire with { Endpoint = "test", Model = "offline" } };
        var spec = new FanOutBranchSpec("review", SpecialistRole.Review, "review", "review this",
            FanOutIsolation.Fresh, null, [], [], false, 1);
        var context = new BranchRunContext(RequestId.New(), WorkItemId.New(), ProjectId.New(), spec, ThreadId.New(),
            _root, null, route, new([], [], [], 0), spec.Prompt, false, 1, 1, _epoch, 1, null);
        var runtime = services.GetRequiredService<CodeAltaRuntimeHostedService>();
        var mappings = services.GetRequiredService<CodeAltaThreadSessionStore>();
        var compaction = services.GetRequiredService<ICompactionSessionSource>();
        for (var i = 0; i < 5; i++)
        {
            var branch = context with { ThreadId = ThreadId.New() };
            var completed = await runner.RunAsync(branch, Token);
            Assert.True(completed.Succeeded, completed.ErrorMessage);
            Assert.Equal(0, runtime.GetReadiness().ActiveSessionCount);
            Assert.Null(await compaction.GetCurrentAsync(branch.ThreadId, Token));
            Assert.NotNull((await mappings.GetAsync(branch.ThreadId, Token))?.LastRunId);
        }
        var answer = await runner.RunAsync(context, Token);
        Assert.True(answer.Succeeded, answer.ErrorMessage);
        Assert.Equal("answer", answer.OutputText);
        Assert.Equal(123, answer.InputTokens);
        Assert.Equal(0.03m, answer.CostUsd);
        Assert.NotNull(answer.RunId);
        Assert.Equal(_root, _executor.Last!.WorkingDirectory);
        Assert.False((await runner.RunAsync(context with { Depth = 100 }, Token)).Succeeded);
        var capped = context with { ThreadId = ThreadId.New(), RoutingDecision = route with { Limits = new(1, null, true, null) } };
        var exceeded = await runner.RunAsync(capped, Token);
        Assert.False(exceeded.Succeeded);
        Assert.Equal(2, exceeded.OutputTokens);
        Assert.Equal(0.03m, exceeded.CostUsd);
        using var cancel = CancellationTokenSource.CreateLinkedTokenSource(Token);
        _executor.Hold = true;
        var child = context with { ThreadId = ThreadId.New() };
        var running = runner.RunAsync(child, cancel.Token);
        await _executor.Started.Task.WaitAsync(Token);
        cancel.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => running.WaitAsync(Token));
        Assert.True(_executor.Stopped.Task.IsCompleted);
        var store = services.GetRequiredService<CodeAltaThreadSessionStore>();
        Assert.Equal(0, runtime.GetReadiness().ActiveSessionCount);
        Assert.NotEqual((await store.GetAsync(child.ThreadId, Token))!.SessionId, (await store.GetAsync(context.ThreadId, Token))!.SessionId);
    }

    [Fact]
    public async Task RejectedEpochDoesNotReachProjectionsOrLeaveTheExecutorRunning()
    {
        var sink = Substitute.For<IExecutionEventSink>();
        sink.IngestAsync(Arg.Any<ProviderSession>(), Arg.Any<ProviderEvent>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(NoeResult<long>.Failure(NoeErrorCode.StaleEpoch, "expired")));
        await using var services = Services(sink: sink);
        _executor.Hold = true;
        var dispatcher = services.GetRequiredService<CodeAltaSessionDispatcher>();
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => dispatcher.SubmitAsync(Command(), Token));
        Assert.Contains("StaleEpoch", error.Message);
        Assert.DoesNotContain(_events.Live, item => item.ProviderEvent is not null);
        Assert.Null((await dispatcher.GetStateAsync(_thread, Token))!.Target!.RunId);
    }

    [Fact]
    public async Task ProviderFailureIsReportedWithoutExposingExceptionPayloads()
    {
        await using var services = Services();
        _executor.Fail = true;
        var result = await services.GetRequiredService<ISessionBridgeDispatcher>().SubmitAsync(Command(), Token);
        Assert.Equal(Failed, result.Status);
        Assert.DoesNotContain("private-error", result.ToString());
        Assert.Contains(_events.Sink, e => e is ProviderEvent.TurnFailed { Failure: ProviderFailureKind.Authentication });
        Assert.DoesNotContain(_events.Sink, e => e is ProviderEvent.TurnCompleted);
        Assert.DoesNotContain(_events.Live, e => e.Event.Text?.Contains("private-error") == true);
    }

    [Fact]
    public async Task MissingCredentialsFailBeforeCreatingASession()
    {
        await using var services = Services(new() { DataDir = _root, DefaultProvider = "openai", EnvironmentLookup = _ => null });
        var dispatcher = services.GetRequiredService<ISessionBridgeDispatcher>();
        var response = await dispatcher.SubmitAsync(Command(), Token);
        Assert.Equal(Failed, response.Status);
        Assert.Contains("OPENAI_API_KEY", response.Code);
        Assert.Null(await services.GetRequiredService<CodeAltaThreadSessionStore>().GetAsync(_thread, Token));
        Assert.Equal("error", Assert.Single(_events.Live).Event.Kind);
    }

    [Fact]
    public async Task HelperEnqueuesThroughAdmissionOnly()
    {
        var service = Substitute.For<ICommandAdmissionService>();
        var id = CommandId.New();
        var rejected = new AdmissionDecision(AdmissionOutcome.RejectedNotOwner, id, _epoch, null, null, "NotOwner");
        service.AdmitAsync(Arg.Any<ThreadCommand>(), Token).Returns(ValueTask.FromResult(rejected));
        await using var services = Services(admission: service);
        var dispatcher = services.GetRequiredService<CodeAltaSessionDispatcher>();
        var result = await dispatcher.RunPromptAsync(new(_thread, _epoch, "hello", CommandId: id), Token);
        Assert.Same(rejected, result);
        await service.Received(1).AdmitAsync(Arg.Is<ThreadCommand>(c => c.CommandId == id && c.ThreadId == _thread &&
            c.Kind == ThreadCommandKind.Turn && c.PayloadJson.Contains("hello") && c.Delivery == DeliveryMode.Queue), Token);
        Assert.False(services.GetRequiredService<CodeAltaRuntimeHostedService>().GetReadiness().Started);
    }

    [Fact]
    public async Task VaultPrecedesEnvironmentAndSecretsStayOutOfDiagnosticsAndStorage()
    {
        var policy = Substitute.For<IPolicyEngine>();
        policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new Decision(true)));
        using var keys = new VaultKeyRing(VaultKeyMaterial.Generate(), TimeProvider.System);
        using var vault = new VaultService(keys, policy: policy);
        var written = await vault.WriteAsync(new(PrincipalKind.System), SecretScope.Provider, "openai",
            "OPENAI_API_KEY", "private-vault-sentinel"u8.ToArray(), Token);
        Assert.True(written.IsSuccess);
        var names = new List<string>();
        await using (var services = Services(new()
        {
            DataDir = _root, Vault = vault,
            EnvironmentLookup = key =>
            {
                names.Add(key);
                return key is "GOOGLE_API_KEY" or "ANTHROPIC_API_KEY" or "MISTRAL_API_KEY" or "XAI_API_KEY" or "ZAI_API_KEY"
                    ? "private-env-sentinel" : null;
            }
        }))
        {
            var host = services.GetRequiredService<CodeAltaRuntimeHostedService>();
            await host.StartAsync(Token);
            var snapshot = host.GetReadiness();
            Assert.Equal(["anthropic", "gemini", "mistral", "openai", "xai", "zai"], snapshot.ConfiguredProviders.Order());
            Assert.DoesNotContain("OPENAI_API_KEY", names);
            Assert.DoesNotContain("sentinel", JsonSerializer.Serialize(snapshot));
        }
        foreach (var path in Directory.EnumerateFiles(_root, "*", SearchOption.AllDirectories))
            Assert.True(File.ReadAllBytes(path).AsSpan().IndexOf("sentinel"u8) < 0, path);
    }

    private sealed class Recorder : IExecutionEventSink, ILiveSessionEventObserver
    {
        internal readonly ConcurrentQueue<ProviderEvent> Sink = new();
        internal readonly ConcurrentQueue<LiveSessionEvent> Live = new();

        public ValueTask<NoeResult<long>> IngestAsync(ProviderSession session, ProviderEvent providerEvent, CancellationToken ct)
        {
            Sink.Enqueue(providerEvent);
            return ValueTask.FromResult(NoeResult<long>.Success(providerEvent.Sequence));
        }

        public ValueTask OnEventAsync(LiveSessionEvent item, CancellationToken ct)
        {
            Live.Enqueue(item);
            return ValueTask.CompletedTask;
        }

        public ValueTask RecordAttemptAsync(RunAttempt attempt, CancellationToken ct) => throw new NotSupportedException();
        public ValueTask RecordFactAsync(RunFact fact, CancellationToken ct) => throw new NotSupportedException();
    }

    private sealed class Executor : IModelProviderTurnExecutor, IModelProviderModelCatalog
    {
        public bool Hold;
        public bool Fail;
        public int Calls;
        public AgentTurnRequest? Last;
        public TaskCompletionSource Started { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Stopped { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        internal IReadOnlyList<AgentModelInfo> Models { get; set; } = [];

        public Task<IReadOnlyList<AgentModelInfo>> ListModelsAsync(ModelProviderRuntimeDescriptor provider,
            CancellationToken cancellationToken = default) => Task.FromResult(Models);

        internal void Register(ModelProviderRegistry registry) =>
            Register(registry, new(new("test"), "Test") { DefaultModelId = "offline" });

        internal void Register(ModelProviderRegistry registry, ModelProviderDescriptor descriptor)
        {
            registry.RegisterOrReplace(descriptor, () => new AgentModelProviderRuntime(descriptor, new()
            {
                ProtocolFamily = "test", ProviderKey = descriptor.ProviderId.Value, DisplayName = descriptor.DisplayName,
                TransportKind = AgentTransportKind.OpenAIResponses
            }, this));
        }

        public async Task<AgentTurnResponse> ExecuteTurnAsync(AgentTurnRequest request,
            Func<AgentTurnDelta, CancellationToken, ValueTask> onUpdate, CancellationToken cancellationToken = default)
        {
            Interlocked.Increment(ref Calls);
            Last = request;
            if (Fail) throw new AgentProviderFailureException("private-error", new(AgentFailureKind.Auth));
            if (Hold)
            {
                Started.TrySetResult();
                try { await Task.Delay(Timeout.Infinite, cancellationToken); }
                finally { Stopped.TrySetResult(); }
            }
            await onUpdate(new() { Kind = AgentContentKind.Reasoning, ContentId = "reason", Text = "thinking" }, cancellationToken);
            await onUpdate(new() { Kind = AgentContentKind.Assistant, ContentId = "answer", Text = "ans" }, cancellationToken);
            await onUpdate(new() { Kind = AgentContentKind.Assistant, ContentId = "answer", Text = "wer" }, cancellationToken);
            return new()
            {
                AssistantMessage = new(AgentConversationRole.Assistant, [new AgentMessagePart.Text("answer")]),
                ProviderActivities =
                [
                    new(AgentActivityKind.ToolCall, "tool", 0, AgentActivityPhase.Started, "local", null, null),
                    new(AgentActivityKind.ToolCall, "tool", 0, AgentActivityPhase.Completed, "local", null, null)
                ],
                Usage = new(new(125, 8192, 2), new(Model: "offline", InputTokens: 123, OutputTokens: 2, CacheReadTokens: 23, Cost: 0.03))
            };
        }
    }
}
