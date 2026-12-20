using System.Diagnostics;
using System.Net;
using System.Reflection;
using System.Security.Claims;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Rendering;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.AspNetCore.Components.Web.HtmlRendering;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NSubstitute;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Blazor.Pages;
using Noe.Web.Fleet;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;

namespace Noe.Web.Tests.Blazor;

/// <summary>
/// <see cref="FleetDashboard"/> on a live host: it reads and writes <see cref="FleetTelemetryService"/> directly for the
/// circuit's re-validated viewer (no HTTP to its own URL), never shows the preview baseline, enforces the owner or
/// collaborator role on writes and reports every outcome in the form status.
/// </summary>
public sealed class FleetDashboardLiveHostTests : IAsyncDisposable
{
    private static readonly UserId Alice = new("usr-alice");
    private static readonly WorkspaceId Home = new("ws-home");
    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("noe-fleet-ui-");
    private readonly InMemoryIdentityStore _identity = new();
    private readonly SessionId _session = SessionId.New();
    private readonly NoeRealtimeBroker _broker = new();
    private readonly SqliteLiveWorkspaceStore _store;
    private readonly FleetTelemetryService _fleet;

    public FleetDashboardLiveHostTests()
    {
        _store = new(Path.Combine(_dir.FullName, "live.db"));
        _fleet = new(_store, _broker);
    }

    public async ValueTask DisposeAsync()
    {
        await _broker.DisposeAsync();
        _store.Dispose();
        _dir.Delete(true);
    }

    [Fact]
    public async Task LiveHostRendersServiceSnapshotForValidatedViewerWithoutPreview()
    {
        await _fleet.RecordSpendAsync(Home, new("t3 code", "openai", "gpt-live", 3.25m, 100, 50));
        await _fleet.RecordSpendAsync(new WorkspaceId("ws-other"), new("agent37", "anthropic", "other-team-model", 9m, 1, 1));
        await using var services = await CreateServicesAsync(WorkspaceRole.Owner);
        await using var page = await RenderAsync(services);

        var html = await page.HtmlAsync();
        Assert.Contains("data-mode=\"live\"", html);
        Assert.Contains("Live telemetry", html);
        Assert.Contains("gpt-live", html);
        Assert.Contains("$3.25", html);
        Assert.DoesNotContain("other-team-model", html);
        Assert.DoesNotContain("Preview baseline", html);
        Assert.DoesNotContain("data-server=\"mariogk-desktop\"", html);
    }

    [Fact]
    public async Task LiveHostWithoutValidViewerShowsSignInMessageAndNeverPreview()
    {
        await using var services = await CreateServicesAsync(WorkspaceRole.Owner, signedIn: false);
        await using var page = await RenderAsync(services);

        var html = await page.HtmlAsync();
        Assert.Contains("data-mode=\"unavailable\"", html);
        Assert.Contains("Sign in again to see fleet telemetry", html);
        Assert.DoesNotContain("Preview baseline", html);
        Assert.DoesNotContain("data-server=\"alpha\"", html);
        Assert.Matches(@"<button type=""submit"" class=""[^""]*noe-fleet__submit""[^>]*\sdisabled[\s=>]", html);
    }

    [Fact]
    public async Task OwnerLogsSpendThroughServiceAndSeesConfirmation()
    {
        await using var services = await CreateServicesAsync(WorkspaceRole.Owner);
        await using var page = await RenderAsync(services);

        await page.SubmitSpendAsync();

        Assert.Equal("success", page.Field<string>("_submitStatusKind"));
        Assert.Equal("Logged $0.50 for Agent37 (claude-opus-4-6).", page.Field<string>("_submitStatus"));
        var row = Assert.Single((await _fleet.GetSnapshotAsync(Home)).SpendBySource);
        Assert.Equal(("agent37", "claude-opus-4-6", 0.50m), (row.Source, row.Model, row.MonthUsd));
        Assert.Contains("Source ID <strong>agent37</strong>", await page.HtmlAsync());
    }

    [Fact]
    public async Task ReadOnlyViewerCannotLogSpend()
    {
        await using var services = await CreateServicesAsync(WorkspaceRole.Viewer);
        await using var page = await RenderAsync(services);

        await page.SubmitSpendAsync();

        Assert.Equal("error", page.Field<string>("_submitStatusKind"));
        Assert.Equal("Only owners and collaborators can log spend.", page.Field<string>("_submitStatus"));
        Assert.Empty((await _fleet.GetSnapshotAsync(Home)).SpendBySource);
    }

    [Fact]
    public async Task RevokedSessionFailsClosedOnWrite()
    {
        await using var services = await CreateServicesAsync(WorkspaceRole.Owner);
        await using var page = await RenderAsync(services);
        await _identity.ExecuteAsync(tx =>
        {
            var record = tx.FindSession(_session)!;
            tx.PutSession(record with { Session = record.Session with { RevokedAt = DateTimeOffset.UtcNow } });
            return true;
        }, CancellationToken.None);

        await page.SubmitSpendAsync();

        Assert.Equal("error", page.Field<string>("_submitStatusKind"));
        Assert.Contains("Sign in again", page.Field<string>("_submitStatus"));
        Assert.Empty((await _fleet.GetSnapshotAsync(Home)).SpendBySource);
        Assert.Contains("data-mode=\"unavailable\"", await page.HtmlAsync());
    }

    [Fact]
    public async Task FleetUpdatedBurstRereadsServiceImmediatelyAndOnceMoreAfterCooldown()
    {
        await using var services = await CreateServicesAsync(WorkspaceRole.Owner);
        await using var page = await RenderAsync(services);
        await page.WaitForAsync(html => html.Contains("data-live=\"on\"", StringComparison.Ordinal), TimeSpan.FromSeconds(5));

        // A second service instance on the same store writes without publishing, so only the burst below
        // can make the page re-read the snapshot.
        var silent = new FleetTelemetryService(_store);
        await silent.RecordSpendAsync(Home, new("source-leading", "openai", "gpt", 1m, 1, 1));
        var timer = Stopwatch.StartNew();
        for (int i = 0; i < 20; i++)
            await _broker.PublishLocalAsync(new(0, FleetDashboard.FleetUpdatedEventName, Home, null, null, "{}", DateTimeOffset.UtcNow));

        await page.WaitForAsync(html => html.Contains("<strong>source-leading</strong>", StringComparison.Ordinal), TimeSpan.FromSeconds(2));
        await silent.RecordSpendAsync(Home, new("source-trailing", "openai", "gpt", 1m, 1, 1));
        await page.WaitForAsync(html => html.Contains("<strong>source-trailing</strong>", StringComparison.Ordinal), TimeSpan.FromSeconds(5));
        Assert.True(timer.Elapsed >= TimeSpan.FromMilliseconds(1450), $"Trailing refresh came after {timer.Elapsed}.");
    }

    [Fact]
    public async Task RealtimeEventPayloadIsNeverRenderedDirectly()
    {
        await using var services = await CreateServicesAsync(WorkspaceRole.Owner);
        await using var page = await RenderAsync(services);
        await page.WaitForAsync(html => html.Contains("data-live=\"on\"", StringComparison.Ordinal), TimeSpan.FromSeconds(5));

        await _broker.PublishLocalAsync(new(0, FleetDashboard.FleetUpdatedEventName, Home, null, null,
            """{"servers":[{"hostname":"forged-node","runningThreads":99}]}""", DateTimeOffset.UtcNow));
        await new FleetTelemetryService(_store).RecordSpendAsync(Home, new("source-after-event", "google", "gemini", 1m, 1, 1));
        await _broker.PublishLocalAsync(new(0, FleetDashboard.FleetUpdatedEventName, Home, null, null, "{}", DateTimeOffset.UtcNow));

        await page.WaitForAsync(html => html.Contains("<strong>source-after-event</strong>", StringComparison.Ordinal), TimeSpan.FromSeconds(5));
        Assert.DoesNotContain("forged-node", await page.HtmlAsync());
    }

    private async Task<ServiceProvider> CreateServicesAsync(WorkspaceRole role, bool signedIn = true)
    {
        var now = DateTimeOffset.UtcNow;
        await _identity.ExecuteAsync(tx =>
        {
            tx.PutUser(new(new(Alice, "Alice", "alice", "#112233", now), null));
            tx.PutWorkspace(new(Home, "Home", Alice, "#112233", now));
            tx.PutMember(new(Home, Alice, role, null, now));
            tx.PutSession(new(
                new(_session, Alice, "device-alice", now, now, now.AddHours(1), Sha256Digest.New()),
                Sha256Digest.New(), now.AddHours(2)));
            return true;
        }, CancellationToken.None);

        var http = Substitute.For<IHttpContextAccessor>();
        http.HttpContext = new DefaultHttpContext
        {
            User = signedIn
                ? new ClaimsPrincipal(new ClaimsIdentity(
                [
                    new Claim(ClaimTypes.NameIdentifier, Alice.Value),
                    new Claim("noe:workspace", Home.Value),
                    new Claim("noe:session_id", _session.Value),
                ], "test"))
                : new ClaimsPrincipal(new ClaimsIdentity()),
        };
        return new ServiceCollection()
            .AddLogging()
            .AddSingleton<IIdentityStore>(_identity)
            .AddSingleton(http)
            .AddSingleton(_fleet)
            .AddSingleton<INoeRealtimeBroker>(_broker)
            .AddScoped<NoeCircuitContext>()
            .AddBlueprintTestServices()
            .BuildServiceProvider();
    }

    private static async Task<Page> RenderAsync(ServiceProvider services)
    {
        var scope = services.CreateAsyncScope();
        var renderer = new HtmlRenderer(scope.ServiceProvider, services.GetRequiredService<ILoggerFactory>());
        FleetDashboard? dashboard = null;
        var root = await renderer.Dispatcher.InvokeAsync(() => renderer.RenderComponentAsync<Capture>(
            ParameterView.FromDictionary(new Dictionary<string, object?>
            {
                [nameof(Capture.Captured)] = (Action<FleetDashboard>)(d => dashboard = d)
            })));
        return new Page(scope, renderer, root, dashboard ?? throw new InvalidOperationException("Dashboard not rendered."));
    }

    private sealed class Capture : ComponentBase
    {
        [Parameter] public Action<FleetDashboard> Captured { get; set; } = default!;

        protected override void BuildRenderTree(RenderTreeBuilder builder)
        {
            builder.OpenComponent<FleetDashboard>(0);
            builder.AddComponentReferenceCapture(1, r => Captured((FleetDashboard)r));
            builder.CloseComponent();
        }
    }

    private sealed class Page(AsyncServiceScope scope, HtmlRenderer renderer, HtmlRootComponent root, FleetDashboard dashboard)
        : IAsyncDisposable
    {
        public Task<string> HtmlAsync() => renderer.Dispatcher.InvokeAsync(() => WebUtility.HtmlDecode(root.ToHtmlString()));

        public T Field<T>(string name) =>
            (T)typeof(FleetDashboard).GetField(name, BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(dashboard)!;

        // The form's submit handler, invoked on the dispatcher as the browser event would be.
        public Task SubmitSpendAsync() => renderer.Dispatcher.InvokeAsync(async () =>
        {
            var submit = typeof(FleetDashboard).GetMethod("SubmitSpendAsync", BindingFlags.Instance | BindingFlags.NonPublic)!;
            await (Task)submit.Invoke(dashboard, null)!;
            typeof(ComponentBase).GetMethod("StateHasChanged", BindingFlags.Instance | BindingFlags.NonPublic)!
                .Invoke(dashboard, null);
        });

        public async Task WaitForAsync(Func<string, bool> condition, TimeSpan timeout)
        {
            var timer = Stopwatch.StartNew();
            string html;
            while (!condition(html = await HtmlAsync()))
            {
                if (timer.Elapsed > timeout)
                    Assert.Fail($"Condition not met within {timeout}. Last render:\n{html}");
                await Task.Delay(20);
            }
        }

        public async ValueTask DisposeAsync()
        {
            await renderer.DisposeAsync();
            await scope.DisposeAsync();
        }
    }
}
