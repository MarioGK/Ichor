using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Fleet;

namespace Noe.Web.Projections.Live;

public sealed partial class NoeToolCatalog
{
    private static bool HasReader(IServiceProvider sp, NoeToolContext _) =>
        sp.GetService<SqliteNoeProjectionReader>() is not null;

    private static bool HasTeamSubscriptions(IServiceProvider sp, NoeToolContext _) =>
        sp.GetService<INoeTeamSubscriptionService>() is not null;

    private static bool HasTeamDiscovery(IServiceProvider sp, NoeToolContext _) =>
        sp.GetService<INoeTeamSubscriptionService>() is TeamSubscriptionService;

    private static bool HasTeamAndMutator(IServiceProvider sp, NoeToolContext _) =>
        sp.GetService<INoeTeamSubscriptionService>() is not null && sp.GetService<LiveWorkspaceMutator>() is not null;

    private static bool HasFleetTelemetry(IServiceProvider sp, NoeToolContext _) =>
        sp.GetService<FleetTelemetryService>() is not null;

    private static bool HasFleetServers(IServiceProvider sp, NoeToolContext _) =>
        sp.GetService<WorkspaceFleetServers>() is not null;

    private static IEnumerable<OperationDescriptor> CreateSettingsOperations()
    {
        yield return new("settings.get", "Read the workspace's settings summary, including configured MCP servers.", EmptyObjectSchema, false, HasReader,
            static async (sp, _, viewer, _, ct) => await sp.GetRequiredService<SqliteNoeProjectionReader>().GetSettingsPageAsync(viewer.WorkspaceId, ct));
        yield return new("analytics.get", "Read workspace analytics for the last 30 days.", EmptyObjectSchema, false, HasReader,
            static async (sp, _, viewer, _, ct) =>
            {
                var end = DateTimeOffset.UtcNow;
                return await sp.GetRequiredService<SqliteNoeProjectionReader>().GetAnalyticsPageAsync(viewer.WorkspaceId, end.AddDays(-30), end, ct);
            });
        yield return new("events.list", "Read event and handler metadata for this project.", EmptyObjectSchema, false, HasReader,
            static async (sp, context, viewer, _, ct) =>
            {
                var page = await sp.GetRequiredService<SqliteNoeProjectionReader>().GetEventsPageAsync(viewer.WorkspaceId, context.Project, ct);
                return new
                {
                    Handlers = page.Handlers.Take(40),
                    RecentEvents = page.RecentEvents.Take(40).Select(row => new
                    {
                        row.EventId, row.EventType, row.Source, row.Routing, row.OccurredAt
                    }),
                    page.DeadLetterCount,
                    page.AutoDisabledCount
                };
            });
        yield return new("sandbox.list", "Read workspace sandbox status and resource totals.", EmptyObjectSchema, false, HasReader,
            static async (sp, _, viewer, _, ct) =>
            {
                var page = await sp.GetRequiredService<SqliteNoeProjectionReader>().GetSandboxesPageAsync(viewer.WorkspaceId, ct);
                return new
                {
                    page.MonthlyEstimatedSpendUsd,
                    page.MonthlyBudgetUsd,
                    page.TotalActiveCount,
                    page.TotalSleepingCount,
                    Sandboxes = page.Sandboxes.Take(50).Select(row => new
                    {
                        row.SandboxId, row.Name, row.Pool, row.State, row.Readiness,
                        row.Vcpus, row.MemoryGb, row.DiskGb, row.ActiveThreadCount, row.HasEvacuationBlock
                    })
                };
            });
        yield return new("audit.list", "Read recent workspace audit activity. Requires workspace owner.", EmptyObjectSchema, false, HasReader,
            static async (sp, _, viewer, _, ct) =>
            {
                if (viewer.Role != WorkspaceRole.Owner) throw new UnauthorizedAccessException();
                var rows = await sp.GetRequiredService<SqliteNoeProjectionReader>().GetAuditEntriesAsync(viewer.WorkspaceId, 50, ct);
                return rows.Select(row => new { row.EntryId, row.Action, row.OccurredAt }).ToArray();
            });
        yield return new("models.list", "List enabled providers and model IDs for the current workspace.", EmptyObjectSchema, false, HasTeamSubscriptions,
            static async (sp, _, viewer, _, ct) =>
            {
                var catalog = await sp.GetRequiredService<INoeTeamSubscriptionService>().GetTeamCatalogAsync(viewer, ct);
                return new { catalog.DefaultProviderKey, catalog.DefaultModelId, catalog.EnabledModels };
            });
        yield return new("models.refresh", "Refresh model discovery for the workspace's connected Codex account.", EmptyObjectSchema, true, HasTeamDiscovery,
            static async (sp, _, viewer, _, ct) => new
            {
                Refreshed = await ((TeamSubscriptionService)sp.GetRequiredService<INoeTeamSubscriptionService>()).DiscoverModelsAsync(viewer, force: true, ct)
            });
        yield return new("model.get", "Read the current thread's saved bot model preference.", EmptyObjectSchema, false, HasTeamAndMutator,
            static (sp, context, viewer, _, _) => Task.FromResult<object?>(sp.GetRequiredService<LiveWorkspaceMutator>().ReadBotModel(viewer.WorkspaceId, context.Thread)));
        yield return new("model.set", "Change the current bot's model and effort. Omit provider and model together to follow the workspace default.",
            """{"type":"object","properties":{"provider":{"type":"string","maxLength":100},"model":{"type":"string","maxLength":512},"effort":{"type":"string","enum":["low","medium","high","xhigh"]}},"required":["effort"],"additionalProperties":false}""",
            true, HasTeamAndMutator,
            static async (sp, context, viewer, input, ct) =>
            {
                var teams = sp.GetRequiredService<INoeTeamSubscriptionService>();
                var live = sp.GetRequiredService<LiveWorkspaceMutator>();
                var catalog = await teams.GetTeamCatalogAsync(viewer, ct);
                var choice = new BotModelChoice(ReadSettingString(input, "provider", 100),
                    ReadSettingString(input, "model", 512), ReadSettingString(input, "effort", 8)
                        ?? throw new LiveCommandException("effort_required"));
                var result = await live.SetBotModelAsync(viewer, context.Thread, choice, catalog, ct);
                return result.Saved;
            });
        yield return new("fleet.status", "Read aggregate fleet health, running threads and spend.", EmptyObjectSchema, false, HasFleetTelemetry,
            static async (sp, _, viewer, _, ct) =>
            {
                var fleet = await sp.GetRequiredService<FleetTelemetryService>().GetSnapshotAsync(viewer.WorkspaceId, ct);
                return new
                {
                    fleet.GeneratedAtUtc, fleet.TotalRunningThreads, fleet.TotalOnlineNodes,
                    fleet.TotalTodayUsd, fleet.TotalMonthUsd
                };
            });
        yield return new("fleet.servers", "List registered workspace fleet servers by name and connection type.", EmptyObjectSchema, false, HasFleetServers,
            static async (sp, _, viewer, _, ct) =>
                (await sp.GetRequiredService<WorkspaceFleetServers>().ListAsync(viewer, ct)).Take(50).Select(row => new { row.Id, row.Name, row.Kind }).ToArray());
        yield return new("fleet.register", "Register an operator-managed server. Requires workspace owner.",
            """{"type":"object","properties":{"name":{"type":"string","maxLength":100},"transport":{"type":"string","enum":["Tailscale","NetBird","Ssh"]},"host":{"type":"string","maxLength":253},"sshUser":{"type":"string","maxLength":64},"port":{"type":"integer","minimum":1,"maximum":65535}},"required":["name","transport","host"],"additionalProperties":false}""",
            true, HasFleetServers,
            static async (sp, _, viewer, input, ct) =>
            {
                var fleet = sp.GetRequiredService<WorkspaceFleetServers>();
                var name = ReadSettingString(input, "name", 100) ?? throw new LiveCommandException("name_required");
                var host = ReadSettingString(input, "host", 253) ?? throw new LiveCommandException("host_required");
                if (!Enum.TryParse<FleetConnectionKind>(ReadSettingString(input, "transport", 16), out var transport)
                    || !Enum.IsDefined(transport))
                    throw new LiveCommandException("invalid_transport");
                var port = input.TryGetProperty("port", out var number) ? number.GetInt32() : 22;
                var server = await fleet.AddAsync(viewer, name, transport, host,
                    ReadSettingString(input, "sshUser", 64), port, ct);
                return new { server.Id, server.Name, server.Kind };
            });
        yield return new("fleet.remove", "Remove a server registration. Requires workspace owner.",
            """{"type":"object","properties":{"id":{"type":"string","maxLength":32}},"required":["id"],"additionalProperties":false}""",
            true, HasFleetServers,
            static async (sp, _, viewer, input, ct) => new
            {
                Removed = await sp.GetRequiredService<WorkspaceFleetServers>().RemoveAsync(viewer, ReadSettingString(input, "id", 32)
                    ?? throw new LiveCommandException("registration_id_required"), ct)
            });
    }

    private static string? ReadSettingString(JsonElement input, string name, int limit)
    {
        if (input.ValueKind != JsonValueKind.Object)
            throw new LiveCommandException("invalid_arguments");
        if (!input.TryGetProperty(name, out var element)) return null;
        if (element.ValueKind != JsonValueKind.String || element.GetString() is not { Length: > 0 } value
            || value.Length > limit || value.Any(char.IsControl) || string.IsNullOrWhiteSpace(value))
            throw new LiveCommandException("invalid_arguments");
        return value;
    }
}
