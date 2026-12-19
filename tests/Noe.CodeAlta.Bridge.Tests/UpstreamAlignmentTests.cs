using CodeAlta.Agent;
using CodeAlta.Agent.Runtime;
using CodeAlta.Orchestration.NoeBridge;
using CodeAlta.Orchestration.Runtime;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Ui;
using Noe.Contracts.Providers;
using Noe.Contracts.Ui;
using Noe.Execution.Admission;
using Noe.Primitives;
using NSubstitute;

namespace Noe.CodeAlta.Bridge.Tests;

public sealed class UpstreamAlignmentTests : IDisposable
{
    private readonly string _root = Directory.CreateTempSubdirectory("noe-alignment-").FullName;
    private readonly INoeTeamSubscriptionService _subscriptions = Substitute.For<INoeTeamSubscriptionService>();
    private readonly WorkspaceId _a = new("team-a");
    private readonly WorkspaceId _b = new("team-b");

    public void Dispose() => Directory.Delete(_root, true);

    private CodeAltaTeamRuntimePool Pool()
    {
        // The same provider key must resolve against each team's own model visibility and catalog.
        Configure(_a, "gpt-audio");
        Configure(_b, "gpt-5");
        return new(new() { DataDir = _root, EnvironmentLookup = _ => null }, _subscriptions);
    }

    private void Configure(WorkspaceId team, string? model)
    {
        IReadOnlyList<ResolvedTeamProviderConfig> providers = model is null ? [] :
            [new(team.Value, team, "api", "openai-chat", TeamSubscriptionKind.ApiKey,
                "offline-key", null, model, [model])];
        _subscriptions.ResolveTeamProvidersAsync(team, Arg.Any<CancellationToken>()).Returns(Task.FromResult(providers));
    }

    [Fact]
    public async Task TeamCatalogsAndActiveCapabilitiesStayIsolatedAfterSubscriptionRemoval()
    {
        await using var pool = Pool();
        using var b = await pool.GetHostAsync(_b);
        await using var servicesB = await BridgeAsync(b, new());
        var audioB = servicesB.GetRequiredService<CodeAltaAudioCapabilityService>();
        Assert.Equal(("api", "gpt-5", false), await audioB.GetActiveAsync(null));
        Assert.False(pool.GetAudioSupport(_b, "api", "gpt-5"));
        var session = await StartSessionAsync(b);
        var target = (await b.Host.NoeBridge!.GetStateAsync(session)).Target;
        Assert.NotNull(target);

        using (var a = await pool.GetHostAsync(_a))
        {
            Assert.NotSame(a.Host, b.Host);
            await using var servicesA = await BridgeAsync(a, new());
            var audioA = servicesA.GetRequiredService<CodeAltaAudioCapabilityService>();
            Assert.Equal(("api", "gpt-audio", true), await audioA.GetActiveAsync(null));
            Assert.True(pool.GetAudioSupport(_a, "api", "gpt-audio"));
            Assert.Null(pool.GetAudioSupport(_b, "api", "gpt-audio"));
            Assert.False(audioB.CheckModelSupportsAudio("api", "gpt-audio"));
            Assert.True((await pool.GetTeamReadinessAsync(_a)).SupportsAudioInput);
            Assert.False((await pool.GetTeamReadinessAsync(_b)).SupportsAudioInput);
        }

        Configure(_a, null);
        await pool.InvalidateTeamAsync(_a).WaitAsync(TimeSpan.FromSeconds(15));
        Assert.False((await pool.GetTeamReadinessAsync(_a)).ChatReady);
        Assert.Null(pool.GetAudioSupport(_a, "api", "gpt-audio"));
        using var stillB = await pool.GetHostAsync(_b);
        Assert.Same(b.Host, stillB.Host);
        Assert.Equal(target, (await stillB.Host.NoeBridge!.GetStateAsync(session)).Target);
        Assert.False(pool.GetAudioSupport(_b, "api", "gpt-5"));
        Assert.Equal(("api", "gpt-5", false), await audioB.GetActiveAsync(null));
    }

    [Fact]
    public async Task AdmittedAudioMatchesPublicOwnedSendIncludingAttachmentOrder()
    {
        await using var pool = Pool();
        using var team = await pool.GetHostAsync(_a);
        var executor = new OfflineExecutor();
        await using var services = await BridgeAsync(team, executor);
        var first = await WriteWaveAsync("first.wav", 1);
        var second = await WriteWaveAsync("second.wav", 2);
        const string prompt = "Compare the recordings.";

        var session = await StartSessionAsync(team);
        var owned = team.Host.Commands.AdmitSend(new OwnedTextSendRequest(Guid.NewGuid().ToString("D"), session, prompt)
        {
            Attachments = [new AgentInputItem.File(second), new AgentInputItem.File(first)]
        });
        Assert.Equal(OwnedSessionCommandAdmissionKind.Accepted, owned.Kind);
        Assert.Equal(OwnedSessionCommandOutcome.Completed, (await owned.Receipt!.Completion).Outcome);
        var expected = AudioParts(Assert.Single(executor.Turns));
        Assert.Equal([Convert.ToBase64String(await File.ReadAllBytesAsync(second)),
            Convert.ToBase64String(await File.ReadAllBytesAsync(first))], expected);
        executor.Turns.Clear();

        var id = CommandId.New();
        var request = new CodeAltaPromptRequest(ThreadId.New(), new(7), prompt, CommandId: id,
            AudioFilePaths: [second, first]);
        var result = await DispatchAsync(services, request);
        Assert.True(result.Status == SessionBridgeStatus.Accepted, result.ToString());
        Assert.Equal(id.Value, result.CommandId);
        var turn = Assert.Single(executor.Turns);
        Assert.Equal("gpt-audio", turn.ModelId);
        Assert.Equal(result.RunId, turn.RunId.Value);
        Assert.Equal(expected, AudioParts(turn));
        Assert.Contains(turn.Conversation.SelectMany(m => m.Parts), p => p is AgentMessagePart.Text { Value: prompt });
        Assert.Equal(("api", "gpt-audio", true),
            await services.GetRequiredService<CodeAltaAudioCapabilityService>().GetActiveAsync(request.ThreadId));

        static string[] AudioParts(AgentTurnRequest turn) => turn.Conversation.SelectMany(m => m.Parts)
            .OfType<AgentMessagePart.Data>().Where(p => p.MediaType == "audio/wav").Select(p => p.Base64Data).ToArray();
    }

    [Theory]
    [InlineData("missing.wav")]
    [InlineData("malformed.wav")]
    [InlineData("wrong.mp3")]
    public async Task InvalidSecondAttachmentRejectsWholePromptBeforeSessionCreation(string name)
    {
        await using var pool = Pool();
        using var team = await pool.GetHostAsync(_a);
        var executor = new OfflineExecutor();
        await using var services = await BridgeAsync(team, executor);
        var valid = await WriteWaveAsync("valid.wav", 1);
        var bad = Path.Combine(_root, name);
        if (name == "malformed.wav") await File.WriteAllTextAsync(bad, "not audio");
        if (name == "wrong.mp3") File.Copy(valid, bad);
        var request = new CodeAltaPromptRequest(ThreadId.New(), new(7), "", AudioFilePaths: [valid, bad]);
        var result = await DispatchAsync(services, request);
        Assert.Equal(SessionBridgeStatus.Failed, result.Status);
        Assert.Equal("invalid_audio_attachment", result.Code);
        Assert.Null(result.RunId);
        Assert.Empty(executor.Turns);
        Assert.Null(await services.GetRequiredService<CodeAltaThreadSessionStore>().GetAsync(request.ThreadId));
    }

    private async Task<string> WriteWaveAsync(string name, byte sample)
    {
        var bytes = Convert.FromHexString("524946462600000057415645666D74201000000001000100803E0000007D00000200100064617461020000000000");
        bytes[^2] = sample;
        var path = Path.Combine(_root, name);
        await File.WriteAllBytesAsync(path, bytes);
        return path;
    }

    private static async Task<string> StartSessionAsync(CodeAltaTeamRuntimePool.TeamHostLease team)
    {
        var session = Guid.NewGuid().ToString("D");
        var start = await team.Host.NoeBridge!.SubmitAsync(new(Guid.NewGuid().ToString("D"), session, 7,
            new NoeSessionCommand.Start("api")));
        Assert.Equal(NoeSessionCommandStatus.Accepted, start.Status);
        return session;
    }

    private static async Task<SessionBridgeResult> DispatchAsync(ServiceProvider services, CodeAltaPromptRequest request)
    {
        var dispatcher = services.GetRequiredService<CodeAltaSessionDispatcher>();
        var decision = await dispatcher.RunPromptAsync(request);
        return await dispatcher.SubmitAsync(Assert.IsType<AdmittedCommand>(decision.Command), default);
    }

    private static async Task<ServiceProvider> BridgeAsync(CodeAltaTeamRuntimePool.TeamHostLease team, OfflineExecutor executor)
    {
        // The dispatcher owns a separate hosted runtime. Give both hosts the team's real descriptors
        // and substitute only model discovery and turn execution to keep the tests offline.
        var host = team.Host;
        var descriptor = Assert.Single(host.ModelProviderRegistry.ListProviders());
        var runtime = Assert.IsAssignableFrom<IAgentModelProviderRuntime>(
            await host.ModelProviderRegistry.GetOrCreateRuntimeAsync(descriptor.ProviderId));
        var transport = runtime.RuntimeDescriptor;
        void Register(ModelProviderRegistry registry) => registry.RegisterOrReplace(descriptor,
            () => new AgentModelProviderRuntime(descriptor, transport, executor));
        Register(host.ModelProviderRegistry);
        await host.ModelProviderInitializationService.GetModelsAsync(descriptor.ProviderId);

        var admission = Substitute.For<ICommandAdmissionService>();
        admission.AdmitAsync(Arg.Any<ThreadCommand>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            var command = call.Arg<ThreadCommand>();
            var admitted = new AdmittedCommand(command, command.ExpectedOwnerEpoch, new(3), command.Lane, 1, null, command.IssuedAt);
            return ValueTask.FromResult(new AdmissionDecision(AdmissionOutcome.Admitted, command.CommandId,
                command.ExpectedOwnerEpoch, admitted, null, null));
        });
        var sink = Substitute.For<IExecutionEventSink>();
        sink.IngestAsync(Arg.Any<ProviderSession>(), Arg.Any<ProviderEvent>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(NoeResult<long>.Success(1)));
        return new ServiceCollection().AddSingleton(admission).AddSingleton(sink).AddNoeCodeAltaBridge(new()
        {
            DataDir = Path.Combine(host.CatalogOptions.StateRoot, "bridge"),
            EnvironmentLookup = _ => null, ConfigureModelProviders = Register
        }).BuildServiceProvider();
    }

    private sealed class OfflineExecutor : IModelProviderTurnExecutor, IModelProviderModelCatalog
    {
        public List<AgentTurnRequest> Turns { get; } = [];

        public Task<IReadOnlyList<AgentModelInfo>> ListModelsAsync(ModelProviderRuntimeDescriptor provider,
            CancellationToken cancellationToken = default) => Task.FromResult<IReadOnlyList<AgentModelInfo>>([
                new("gpt-audio", Capabilities: new Dictionary<string, object?> { ["audioInput"] = true }),
                new("gpt-5", Capabilities: new Dictionary<string, object?> { ["audioInput"] = false })]);

        public Task<AgentTurnResponse> ExecuteTurnAsync(AgentTurnRequest request,
            Func<AgentTurnDelta, CancellationToken, ValueTask> onUpdate, CancellationToken cancellationToken = default)
        {
            Turns.Add(request);
            return Task.FromResult(new AgentTurnResponse
            {
                AssistantMessage = new(AgentConversationRole.Assistant, [new AgentMessagePart.Text("ok")])
            });
        }
    }
}
