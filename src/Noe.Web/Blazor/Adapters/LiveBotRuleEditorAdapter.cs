using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.Adapters;

/// <summary>
/// Live SQLite-backed <see cref="INoeBotRuleEditor"/> that pins/unpins and enables/disables Bot Soul rules in place
/// via <see cref="LiveBotSoulStore"/>, rejects read-only <see cref="WorkspaceRole.Viewer"/> callers, and publishes
/// <see cref="BotIntelligenceService.UpdatedEventName"/> when an <see cref="INoeRealtimeBroker"/> is registered.
/// </summary>
public sealed class LiveBotRuleEditorAdapter(
    LiveBotSoulStore soul,
    INoeRealtimeBroker? broker = null,
    TimeProvider? clock = null,
    ILogger<LiveBotRuleEditorAdapter>? logger = null) : INoeBotRuleEditor
{
    private readonly LiveBotSoulStore _soul = soul ?? throw new ArgumentNullException(nameof(soul));
    private readonly INoeRealtimeBroker? _broker = broker;
    private readonly TimeProvider _clock = clock ?? TimeProvider.System;
    private readonly ILogger<LiveBotRuleEditorAdapter> _logger = logger ?? NullLogger<LiveBotRuleEditorAdapter>.Instance;

    public async Task<BotSoulRule?> UpdateRuleAsync(
        ViewerContext viewer,
        ProjectId projectId,
        string ruleId,
        bool? pinned,
        bool? enabled,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        AuthorizeWrite(viewer);

        if (string.IsNullOrWhiteSpace(projectId.Value) || string.IsNullOrWhiteSpace(ruleId))
            return null;

        var updated = _soul.SetRuleState(viewer.WorkspaceId, projectId, ruleId, pinned, enabled, viewer.UserId.Value);
        if (updated is not null)
            await PublishUpdatedAsync(viewer.WorkspaceId, projectId, updated, ct).ConfigureAwait(false);

        return updated;
    }

    private static void AuthorizeWrite(ViewerContext viewer)
    {
        ArgumentNullException.ThrowIfNull(viewer);
        if (string.IsNullOrEmpty(viewer.WorkspaceId.Value) || string.IsNullOrEmpty(viewer.UserId.Value))
            throw new BotIntelligenceException("unauthenticated", 401);
        if (viewer.Role is not (WorkspaceRole.Owner or WorkspaceRole.Collaborator))
            throw new BotIntelligenceException("forbidden", 403);
    }

    private async Task PublishUpdatedAsync(WorkspaceId workspace, ProjectId projectId, BotSoulRule rule, CancellationToken ct)
    {
        if (_broker is null)
            return;

        try
        {
            using MemoryStream buffer = new();
            using (Utf8JsonWriter writer = new(buffer))
            {
                writer.WriteStartObject();
                writer.WriteString("kind", "rule.updated");
                writer.WriteString("projectId", projectId.Value);
                writer.WriteString("ruleId", rule.RuleId);
                writer.WriteBoolean("pinned", rule.Pinned);
                writer.WriteBoolean("enabled", rule.Enabled);
                writer.WriteEndObject();
            }

            string payload = Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
            await _broker.PublishLocalAsync(
                new NoeRealtimeEvent(0, BotIntelligenceService.UpdatedEventName, workspace, projectId, null, payload, _clock.GetUtcNow()),
                ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Publishing {Event} for project {ProjectId} failed", BotIntelligenceService.UpdatedEventName, projectId.Value);
        }
    }
}
