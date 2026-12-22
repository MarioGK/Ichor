using System.Text.Json;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.State;

public sealed partial class NoeAppState
{
    public async Task ReloadSoulAsync(CancellationToken ct = default)
    {
        var generation = Volatile.Read(ref _loadGeneration);
        if (Viewer is not { } viewer || FocusedProject is not { } project || Svc<INoeBotIntelligenceService>() is not { } intel)
            return;

        var load = Interlocked.Increment(ref _soulLoad);
        try
        {
            var soul = await intel.GetSoulAsync(viewer, project.ProjectId, ct).ConfigureAwait(false);
            var routines = await intel.ListRoutinesAsync(viewer, project.ProjectId, ct).ConfigureAwait(false);
            var skills = await intel.ListSkillsAsync(viewer, project.ProjectId, ct).ConfigureAwait(false);
            lock (_gate)
            {
                if (generation != _loadGeneration || load != _soulLoad || project != FocusedProject || _disposed)
                    return;
                Soul = soul;
                Routines = routines;
                Skills = skills;
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Loading the Bot Soul failed.");
        }

        Notify(NoeStateArea.Soul);
    }

    /// <summary>The time zone of this browser, once it is known.</summary>
    internal string? TimeZoneId { get; set; }

    private async Task<AutoCaptureResult?> InspectBotSoulAsync(
        ViewerContext viewer,
        ProjectBotSummary project,
        string text,
        string entryId,
        LiveWorkspaceMutator? live,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(text) || Svc<INoeBotIntelligenceService>() is not { } intel)
            return null;

        try
        {
            var captures = await intel.InspectAndCaptureFromMessageAsync(viewer, project.ProjectId, text, ct, TimeZoneId).ConfigureAwait(false);
            if (captures.HasCaptures && live is not null)
            {
                var json = JsonSerializer.Serialize(new
                {
                    projectId = project.ProjectId.Value,
                    threadId = project.BotThreadId.Value,
                    blockId = entryId,
                    capturedRules = captures.CapturedRules.Select(static r => new { ruleId = r.RuleId, ruleText = r.RuleText, triggerPhrase = r.TriggerPhrase }),
                    createdRoutines = captures.CreatedRoutines.Select(static r => new { routineId = r.RoutineId, name = r.Name }),
                    createdSkills = captures.CreatedSkills.Select(static s => new { skillId = s.SkillId, name = s.Name, slug = s.Slug })
                });
                live.SaveCaptures(entryId, json);
            }

            return captures;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Soul auto-capture failed for {Entry}.", entryId);
            return null;
        }
    }

    private async Task ApplyCapturedRulesAsync(AutoCaptureResult captures, CancellationToken ct)
    {
        if (!captures.HasCaptures)
            return;

        foreach (var rule in captures.CapturedRules)
        {
            var entryId = "cap-" + rule.RuleId;
            if (HasEntry(entryId))
                continue;
            AppendEntry(new NoeStreamEntry(entryId, NoeStreamEntryKind.SoulCapture, _time.GetUtcNow(), Rule: rule));
        }

        await ReloadSoulAsync(ct).ConfigureAwait(false);
    }

    public async Task UndoCaptureAsync(string ruleId, CancellationToken ct = default)
    {
        if (Viewer is null || FocusedProject is null || Svc<INoeBotIntelligenceService>() is not { } intel)
            return;

        try
        {
            if (!await intel.DeleteRuleAsync(Viewer, FocusedProject.ProjectId, ruleId, ct).ConfigureAwait(false))
                return;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Undoing a captured rule failed.");
            ShowToast("error", "Rule not removed", "You may not have permission to change this bot. Ask an owner or try again.");
            return;
        }

        RemoveEntry("cap-" + ruleId);
        ShowToast("info", "Rule removed from Bot Soul", null);
        await ReloadSoulAsync(ct).ConfigureAwait(false);
    }

    private void ApplySoulCaptured(JsonElement payload, DateTimeOffset at)
    {
        var rules = new List<BotSoulRule>();
        if (payload.TryGetProperty("rules", out var array) && array.ValueKind == JsonValueKind.Array)
        {
            foreach (var element in array.EnumerateArray())
            {
                if (ParseRule(element, at) is { } rule)
                    rules.Add(rule);
            }
        }
        else if (ParseRule(payload, at) is { } single)
        {
            rules.Add(single);
        }

        foreach (var rule in rules)
        {
            var entryId = "cap-" + rule.RuleId;
            if (HasEntry(entryId))
                continue;
            AppendEntry(new NoeStreamEntry(entryId, NoeStreamEntryKind.SoulCapture, at, Rule: rule));
        }

        _ = ReloadSoulAsync(_lifetime.Token);
    }

    private BotSoulRule? ParseRule(JsonElement element, DateTimeOffset at)
    {
        var id = Str(element, "ruleId", "id");
        var text = Str(element, "ruleText", "text");
        if (id is null || text is null || FocusedProject is null)
            return null;

        return new BotSoulRule(id, FocusedProject.ProjectId, Str(element, "triggerPhrase") ?? string.Empty, text,
            BotRuleSource.AutoCaptured, Pinned: false, Enabled: true, at, at);
    }
}
