using System.Text.Json;
using CodeAlta.Agent;
using CodeAlta.Agent.Runtime;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Execution.Admission;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using NSubstitute;

namespace Noe.CodeAlta.Bridge.Tests;

public sealed class AudioAttachmentTests : IDisposable
{
    private readonly string _root = Directory.CreateTempSubdirectory().FullName;
    private readonly ThreadId _thread = ThreadId.New();
    private readonly ICommandAdmissionService _admission = Substitute.For<ICommandAdmissionService>();
    private readonly IExecutionEventSink _sink = Substitute.For<IExecutionEventSink>();
    private readonly Executor _executor = new();

    public void Dispose() => Directory.Delete(_root, true);

    private ServiceProvider Services(bool audio = true)
    {
        _sink.IngestAsync(Arg.Any<ProviderSession>(), Arg.Any<ProviderEvent>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(NoeResult<long>.Success(1)));
        var descriptor = new ModelProviderDescriptor(new("test"), "Test");
        return new ServiceCollection().AddSingleton(_admission).AddSingleton(_sink).AddNoeCodeAltaBridge(new()
        {
            DataDir = _root, DefaultProvider = "test", EnvironmentLookup = _ => null,
            ConfigureModelProviders = registry => registry.RegisterOrReplace(descriptor,
                () => new AgentModelProviderRuntime(descriptor, new()
                {
                    ProtocolFamily = "test", ProviderKey = "test", DisplayName = "Test",
                    TransportKind = AgentTransportKind.OpenAIChatCompletions, Profile = new() { SupportsAudioInput = audio }
                }, _executor))
        }).BuildServiceProvider();
    }

    private AdmittedCommand Command(params string[] paths)
    {
        var command = ThreadCommand.Create(CommandId.New(), _thread, new(7), ThreadCommandKind.Turn,
            DeliveryMode.Queue, true, JsonSerializer.Serialize(new CodeAltaCommandPayload(AudioFilePaths: paths),
                NoeJsonConventions.Options), DateTimeOffset.UtcNow);
        return new(command, new(7), new(3), command.Lane, 1, null, command.IssuedAt);
    }

    [Fact]
    public async Task AdmissionPreservesLegacyTextPayloadAndCarriesServerResolvedPaths()
    {
        await using var services = Services();
        var dispatcher = services.GetRequiredService<CodeAltaSessionDispatcher>();
        var payloads = new List<string>();
        _admission.When(x => x.AdmitAsync(Arg.Any<ThreadCommand>(), default))
            .Do(call => payloads.Add(call.Arg<ThreadCommand>().PayloadJson));
        await dispatcher.RunPromptAsync(new(_thread, new(7), "hello"));
        await dispatcher.RunPromptAsync(new(_thread, new(7), "hello", AudioFilePaths: []));
        await dispatcher.RunPromptAsync(new(_thread, new(7), "", AudioFilePaths: ["/voice.wav"]));
        Assert.DoesNotContain("audioFilePaths", payloads[0]);
        Assert.Equal(payloads[0], payloads[1]);
        Assert.Equal(["/voice.wav"], JsonSerializer.Deserialize<CodeAltaCommandPayload>(payloads[2], NoeJsonConventions.Options)!.AudioFilePaths);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task TransportAndCatalogMustBothAdvertiseAudio(bool transport)
    {
        await using var services = Services(transport);
        var audio = services.GetRequiredService<CodeAltaAudioCapabilityService>();
        Assert.Equal(("test", "speech", transport), await audio.GetActiveAsync(null));
        Assert.Equal(transport, audio.CheckModelSupportsAudio("test", "speech"));
        Assert.False(audio.CheckModelSupportsAudio("test", "text"));
        Assert.False(audio.CheckModelSupportsAudio(null, "speech"));
        Assert.False(audio.CheckModelSupportsAudio("test", "unlisted"));
    }

    [Fact]
    public async Task OwnedSendDeliversAudioAndPumpsEventsWithOriginalIdentity()
    {
        await using var services = Services();
        var path = Path.Combine(_root, "clip.wav");
        var bytes = Convert.FromHexString("524946462600000057415645666D74201000000001000100803E0000007D00000200100064617461020000000000");
        await File.WriteAllBytesAsync(path, bytes);
        var command = Command(path);
        var result = await services.GetRequiredService<CodeAltaSessionDispatcher>().SubmitAsync(command, default);
        Assert.True(result.Status == SessionBridgeStatus.Accepted, result.ToString());
        Assert.Equal(command.Command.CommandId.Value, result.CommandId);
        Assert.Equal(7, result.OwnerEpoch);
        Assert.NotNull(result.RunId);
        Assert.Contains(_executor.Request!.Conversation.SelectMany(m => m.Parts),
            part => part is AgentMessagePart.Data { MediaType: "audio/wav" } data && data.Base64Data == Convert.ToBase64String(bytes));
        await _sink.Received().IngestAsync(Arg.Any<ProviderSession>(), Arg.Any<ProviderEvent>(), Arg.Any<CancellationToken>());
        Assert.True((await services.GetRequiredService<CodeAltaAudioCapabilityService>().GetActiveAsync(_thread)).SupportsAudio);
    }

    [Fact]
    public async Task StaleEpochAndInvalidFilesNeverReachProvider()
    {
        await using var services = Services();
        var dispatcher = services.GetRequiredService<CodeAltaSessionDispatcher>();
        var path = Path.Combine(_root, "missing.wav");
        Assert.Equal("stale_epoch", (await dispatcher.SubmitAsync(Command(path) with { OwnerEpoch = new(8) }, default)).Code);
        Assert.Equal("invalid_audio_attachment", (await dispatcher.SubmitAsync(Command(path), default)).Code);
        await File.WriteAllTextAsync(path, "an impostor");
        Assert.Equal("invalid_audio_attachment", (await dispatcher.SubmitAsync(Command(path), default)).Code);
        Assert.Null(_executor.Request);
    }

    private sealed class Executor : IModelProviderTurnExecutor, IModelProviderModelCatalog
    {
        public AgentTurnRequest? Request { get; private set; }

        public Task<IReadOnlyList<AgentModelInfo>> ListModelsAsync(ModelProviderRuntimeDescriptor provider, CancellationToken cancellationToken = default)
            => Task.FromResult<IReadOnlyList<AgentModelInfo>>([
                new("speech", Capabilities: new Dictionary<string, object?> { ["inputModalities"] = new[] { "audio" } }),
                new("text", Capabilities: new Dictionary<string, object?> { ["audioInput"] = false })]);

        public Task<AgentTurnResponse> ExecuteTurnAsync(AgentTurnRequest request,
            Func<AgentTurnDelta, CancellationToken, ValueTask> onUpdate, CancellationToken cancellationToken = default)
        {
            Request = request;
            return Task.FromResult(new AgentTurnResponse
            {
                AssistantMessage = new(AgentConversationRole.Assistant, [new AgentMessagePart.Text("ok")])
            });
        }
    }
}
