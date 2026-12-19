using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Ui;
using Noe.Contracts.Providers;
using Noe.Contracts.Ui;
using Noe.Execution.Admission;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using NSubstitute;

namespace Noe.CodeAlta.Bridge.Tests;

public sealed class WorkspaceAgentDispatchTests
{
    [Fact]
    public async Task WorkspaceWithNoSubscriptionsDoesNotStartTheGlobalRuntime()
    {
        var workspace = new WorkspaceId("empty-workspace");
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var root = Directory.CreateTempSubdirectory("noe-empty-workspace-");
        try
        {
            var subscriptions = Substitute.For<INoeTeamSubscriptionService>();
            subscriptions.ResolveTeamProvidersAsync(workspace, Arg.Any<CancellationToken>())
                .Returns(Task.FromResult<IReadOnlyList<ResolvedTeamProviderConfig>>([]));
            var initializedGlobalRuntime = false;
            var observer = Substitute.For<ILiveSessionEventObserver>();
            await using var services = new ServiceCollection()
                .AddSingleton(subscriptions)
                .AddSingleton<CodeAltaTeamRuntimePool>()
                .AddSingleton(Substitute.For<IExecutionEventSink>())
                .AddSingleton(observer)
                .AddSingleton<ICodeAltaWorkspaceResolver>(new WorkspaceResolver(workspace, root.FullName))
                .AddNoeCodeAltaBridge(new()
                {
                    DataDir = root.FullName,
                    DefaultProvider = "openai",
                    DefaultModel = "gpt-5.4-mini",
                    EnvironmentLookup = name => name == "OPENAI_API_KEY" ? "test-global-token" : null,
                    ConfigureModelProviders = _ => initializedGlobalRuntime = true
                })
                .BuildServiceProvider();
            var command = Turn(ThreadId.New());
            var result = await services.GetRequiredService<CodeAltaSessionDispatcher>().SubmitAsync(command, timeout.Token);
            Assert.Equal(SessionBridgeStatus.Failed, result.Status);
            Assert.False(initializedGlobalRuntime);
            await observer.Received(1).OnEventAsync(Arg.Is<LiveSessionEvent>(item => item.Event.Kind == "error"),
                Arg.Any<CancellationToken>());
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task QueuedWorkspaceTurnCallsConfiguredProviderAndPublishesAssistantText()
    {
        var workspace = new WorkspaceId("qa-workspace");
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        var request = new TaskCompletionSource<(string Auth, string Body)>(TaskCreationOptions.RunContinuationsAsynchronously);
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var endpoint = builder.Build();
        endpoint.MapGet("/v1/models", () => Results.Json(new
        {
            @object = "list",
            data = new[] { new { id = "qa-model", @object = "model", created = 1, owned_by = "qa" } }
        }));
        endpoint.MapPost("/v1/chat/completions", async context =>
        {
            using var reader = new StreamReader(context.Request.Body);
            request.TrySetResult((context.Request.Headers.Authorization.ToString(), await reader.ReadToEndAsync()));
            context.Response.ContentType = "text/event-stream";
            await context.Response.WriteAsync("""
                data: {"id":"chatcmpl-qa","object":"chat.completion.chunk","created":1,"model":"qa-model","choices":[{"index":0,"delta":{"role":"assistant","content":"QA workspace reply"},"finish_reason":null}]}

                data: {"id":"chatcmpl-qa","object":"chat.completion.chunk","created":1,"model":"qa-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

                data: [DONE]


                """, context.RequestAborted);
        });
        await endpoint.StartAsync(timeout.Token);
        var root = Directory.CreateTempSubdirectory("noe-workspace-agent-");
        try
        {
            var checkout = Directory.CreateDirectory(Path.Combine(root.FullName, "checkout")).FullName;
            var subscriptions = Substitute.For<INoeTeamSubscriptionService>();
            subscriptions.ResolveTeamProvidersAsync(workspace, Arg.Any<CancellationToken>())
                .Returns(Task.FromResult<IReadOnlyList<ResolvedTeamProviderConfig>>([
                    new("qa", workspace, "qa", "openai-chat", TeamSubscriptionKind.OpenAiCompatibleEndpoint,
                        "test-workspace-token", endpoint.Urls.Single() + "/v1", "qa-model", ["qa-model"])
                ]));
            var sink = Substitute.For<IExecutionEventSink>();
            sink.IngestAsync(Arg.Any<ProviderSession>(), Arg.Any<ProviderEvent>(), Arg.Any<CancellationToken>())
                .Returns(ValueTask.FromResult(NoeResult<long>.Success(1)));
            var observer = Substitute.For<ILiveSessionEventObserver>();
            await using var services = new ServiceCollection()
                .AddSingleton(subscriptions)
                .AddSingleton<CodeAltaTeamRuntimePool>()
                .AddSingleton(sink)
                .AddSingleton(observer)
                .AddSingleton<ICodeAltaWorkspaceResolver>(new WorkspaceResolver(workspace, checkout))
                .AddNoeCodeAltaBridge(new() { DataDir = root.FullName, EnvironmentLookup = _ => null })
                .BuildServiceProvider();
            var dispatcher = services.GetRequiredService<CodeAltaSessionDispatcher>();
            var thread = ThreadId.New();
            var command = Turn(thread);
            var result = await dispatcher.SubmitAsync(command, timeout.Token);
            Assert.True(result.Status == SessionBridgeStatus.Accepted, result.ToString());
            Assert.NotNull(result.RunId);
            var session = await services.GetRequiredService<CodeAltaThreadSessionStore>().GetAsync(thread, timeout.Token);
            Assert.Equal(checkout, session?.WorkingDirectory);
            var received = await request.Task.WaitAsync(timeout.Token);
            Assert.Equal("Bearer test-workspace-token", received.Auth);
            using var json = JsonDocument.Parse(received.Body);
            Assert.Equal("qa-model", json.RootElement.GetProperty("model").GetString());
            Assert.Contains("Reply with the QA message", received.Body);
            await sink.Received().IngestAsync(Arg.Is<ProviderSession>(session => session.ThreadId == thread),
                Arg.Is<ProviderEvent>(item => (item as ProviderEvent.TextDelta) != null && ((ProviderEvent.TextDelta)item).Text.Contains("QA workspace reply")),
                Arg.Any<CancellationToken>());
            await observer.Received(1).OnTurnSettledAsync(Arg.Is<ProviderSession>(session => session.ThreadId == thread),
                command.Command.CommandId, Arg.Any<CancellationToken>());
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    private static AdmittedCommand Turn(ThreadId thread)
    {
        var command = ThreadCommand.Create(CommandId.New(), thread, new(1), ThreadCommandKind.Turn, DeliveryMode.Queue,
            true, JsonSerializer.Serialize(new CodeAltaCommandPayload(Prompt: "Reply with the QA message"), NoeJsonConventions.Options),
            DateTimeOffset.UtcNow);
        return new(command, new(1), new(1), command.Lane, 1, null, command.IssuedAt);
    }

    private sealed class WorkspaceResolver(WorkspaceId workspace, string checkout) : ICodeAltaWorkspaceResolver
    {
        public WorkspaceId? GetWorkspaceId(ThreadId thread) => workspace;
        public string? GetWorkingDirectory(ThreadId thread) => checkout;
    }
}
