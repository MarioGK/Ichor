using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using Noe.Web.Streaming;

namespace Noe.Web.Blazor.State;

public sealed partial class NoeAppState
{
    private const int TranscriptPage = 100;

    /// <summary>Rows kept in memory. It grows with every page of older messages the reader asks for.</summary>
    private int _streamLimit = MaxStreamEntries;

    /// <summary>Whether the conversation has messages older than the ones in <see cref="Stream"/>.</summary>
    public bool HasEarlierMessages { get; private set; }

    /// <summary>Adds the page of messages before the oldest one shown.</summary>
    public async Task LoadEarlierMessagesAsync(CancellationToken ct = default)
    {
        if (!HasEarlierMessages || FocusedProject is not { } project || Svc<INoeProjectionReader>() is not { } reader)
            return;
        var generation = Volatile.Read(ref _loadGeneration);
        try
        {
            var page = await reader.GetChatPageAsync(project.ProjectId, project.BotThreadId,
                Stream.Min(static e => e.Seq), TranscriptPage, ct).ConfigureAwait(false);
            if (page is null)
                return;
            lock (_gate)
            {
                if (generation != _loadGeneration || _disposed)
                    return;
                CommitStreamingEntryLocked();
                NoeStreamEntry[] merged = [.. page.Blocks.OrderBy(static b => b.Seq).Select(ToEntry).Concat(_stream)
                    .DistinctBy(static e => e.EntryId).OrderBy(static e => e.At)];
                _streamLimit = Math.Max(_streamLimit, merged.Length + TranscriptPage);
                SetStreamLocked(merged);
                HasEarlierMessages = page.HasMoreHistory;
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Loading earlier messages failed.");
            ShowToast("error", "Earlier messages not loaded", "Try again in a moment.");
            return;
        }

        Notify(NoeStateArea.Stream);
    }

    private static NoeStreamEntry ToEntry(MessageBlockProjection b) => new(
        b.BlockId, NoeStreamEntryKind.Message, b.CreatedAt, b.AuthorRole, b.AuthorLabel,
        b.ContentMarkdown, b.IsStreaming, b.IsAside, VoiceTier: b.VoiceTier, AudioUrl: b.AudioUrl, Seq: b.Seq);

    private async Task LoadTranscriptAsync(ProjectBotSummary project, long generation, CancellationToken ct)
    {
        if (Svc<INoeProjectionReader>() is not { } reader)
            return;

        try
        {
            var before = Stream;
            var beforeLoad = before.ToHashSet(ReferenceEqualityComparer.Instance);
            var beforeText = before.Where(static e => e.IsStreaming)
                .ToDictionary(static e => e.EntryId, static e => e.ContentMarkdown, StringComparer.Ordinal);
            var page = await reader.GetChatPageAsync(project.ProjectId, project.BotThreadId, limit: TranscriptPage, ct: ct).ConfigureAwait(false);
            if (page is null)
                return;

            var entries = page.Blocks
                .OrderBy(static b => b.Seq)
                .Select(ToEntry)
                .ToList();

            foreach (var request in NeedsYou.Where(n => n.ThreadId == project.BotThreadId
                && n.State is NeedsYouState.Open or NeedsYouState.Claimed))
            {
                entries.Add(new NoeStreamEntry("ny-" + request.RequestId.Value, NoeStreamEntryKind.NeedsYou, request.CreatedAt, NeedsYou: request));
            }

            lock (_gate)
            {
                if (generation != _loadGeneration || _disposed)
                    return;
                CommitStreamingEntryLocked();
                LatestPow = page.LatestPow;
                Crew = page.Crew;
                ChangedFiles = page.SidePane?.ChangedFiles ?? [];
                // Keep deltas and locally sent blocks received while the snapshot was loading.
                var entryById = entries.ToDictionary(static e => e.EntryId, StringComparer.Ordinal);
                var changed = _stream.Where(e => !beforeLoad.Contains(e)
                    || (e.AudioUrl is not null && (!entryById.TryGetValue(e.EntryId, out var loaded) || loaded.AudioUrl is null)))
                    .Select(e => e.IsStreaming && entryById.TryGetValue(e.EntryId, out var loaded)
                        ? e with { ContentMarkdown = MergeStreamed(loaded.ContentMarkdown, beforeText.GetValueOrDefault(e.EntryId), e.ContentMarkdown) }
                        : e);
                // A reload keeps the older pages the reader opened, unless so much arrived that a gap would open.
                var first = entries.Min(static e => e.Seq);
                NoeStreamEntry[] older = _stream.Any(e => e.Seq is not null && entryById.ContainsKey(e.EntryId))
                    ? [.. _stream.Where(e => e.Seq < first)] : [];
                if (older.Length == 0)
                    HasEarlierMessages = page.HasMoreHistory;
                SetStreamLocked(Trim([.. older.Concat(changed).Concat(entries).DistinctBy(static e => e.EntryId)
                    .OrderBy(static e => e.At)]));
                IsTranscriptFromCache = false;
            }

            TouchTranscriptCache();
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Loading the Project Bot transcript failed.");
        }

        Notify(NoeStateArea.Stream);
    }

    /// <summary>
    /// Joins a stored partial reply with the deltas that arrived while it loaded. The recorder stores a delta before it
    /// publishes it, so the two usually overlap: keeping either side alone loses text, and concatenating repeats it.
    /// </summary>
    internal static string MergeStreamed(string? stored, string? before, string? current)
    {
        stored ??= string.Empty;
        current ??= string.Empty;
        if (current.StartsWith(stored, StringComparison.Ordinal))
            return current;

        var arrived = before is not null && current.StartsWith(before, StringComparison.Ordinal) ? current[before.Length..] : current;
        for (var overlap = Math.Min(stored.Length, arrived.Length); overlap > 0; overlap--)
        {
            if (stored.AsSpan().EndsWith(arrived.AsSpan(0, overlap), StringComparison.Ordinal))
                return string.Concat(stored, arrived.AsSpan(overlap));
        }

        return stored + arrived;
    }

    internal bool BotHasActiveRun => Viewer is { } viewer && FocusedProject is { } project &&
        Svc<INoeLiveChatDispatcher>()?.HasActiveRun(viewer.WorkspaceId, project.BotThreadId) == true;

    public async Task<NoeSendResult> SendMessageAsync(
        string text,
        IReadOnlyList<NoeComposerAttachment>? attachments = null,
        string? voiceTier = null,
        string mode = "send",
        CancellationToken ct = default,
        NoeTurnSelection? turn = null,
        string? queuedBlockId = null)
    {
        var body = ComposeBody(text, attachments);
        var audio = attachments?.Where(static a => a.Kind == "audio").ToArray() ?? [];
        var audioUrl = audio.FirstOrDefault()?.PlaybackUrl;
        var images = attachments?.Where(static a => a.Kind == "image").ToArray() ?? [];
        if (queuedBlockId is null && string.IsNullOrWhiteSpace(body) && audio.Length == 0 && images.Length == 0)
            return new NoeSendResult(false, "Type a message or attach a file first.");
        if (Viewer is not { } viewer || FocusedProject is not { } project)
            return new NoeSendResult(false, "Open a Project Bot first.");

        var token = Linked(ct, out var cts);
        using var lifetime = cts;
        var messageId = "msg-" + Guid.CreateVersion7().ToString("N");
        var at = _time.GetUtcNow();
        bool isQueue = mode is "queue" or "queued";
        bool isAside = mode == "aside";
        AutoCaptureResult? captures = null;
        try
        {
            var dispatcher = Svc<INoeLiveChatDispatcher>();
            if (dispatcher is not null && await LiveDispatch.ReadyAsync(dispatcher, viewer.WorkspaceId, token).ConfigureAwait(false))
            {
                if (viewer.Role == WorkspaceRole.Viewer)
                    return SendFailed("You need collaborator access to send messages.");

                if (Svc<LiveWorkspaceMutator>() is { } live && Svc<LiveDispatch>() is { } dispatch)
                {
                    // Validate the composer's model/effort/mode before anything is persisted, so a rejected
                    // choice leaves the text in the composer and no pending turn behind.
                    if (turn is null && queuedBlockId is null && !isAside && BotModel is { } saved)
                        turn = new(saved.Provider, saved.Model, saved.Effort);
                    var (options, invalid) = await ValidateTurnAsync(viewer, turn, token).ConfigureAwait(false);
                    if (invalid is not null)
                        return SendFailed(invalid);
                    // The same durable path as /cmd/threads/{threadId}/messages. SubmitAsync reads the
                    // current primary repo_path and resolves workspace-owned snippets for admission.
                    var voiceSnippetIds = audio.Length == 0 ? null : audio.Select(static a => a.Id).ToArray();
                    var files = await ResolveComposerImagesAsync(viewer.WorkspaceId, viewer.UserId, project.BotThreadId, images, token).ConfigureAwait(false);
                    if (files is null)
                        return SendFailed("An image could not be verified. Remove it and paste it again.");
                    var posted = live.Post(viewer, project.BotThreadId.Value, messageId, messageId, mode, body,
                        isAside, queuedBlockId, files, true, options with { VoiceSnippetIds = voiceSnippetIds, VoiceTier = voiceTier });
                    body = posted.Text;
                    if (queuedBlockId is not null)
                    {
                        isAside = posted.Aside;
                        (audioUrl, voiceTier) = live.PostedAudio(viewer, project.BotThreadId, posted.BlockId);
                    }
                    var command = messageId;
                    messageId = posted.BlockId;
                    at = posted.At;
                    bool isBotTurn = posted.Fresh && !isQueue && mode != "steer" && !posted.Aside && posted.Thread.Holder is null && posted.Thread.Kind == ThreadKind.Bot;
                    if (isBotTurn)
                    {
                        captures = await InspectBotSoulAsync(viewer, project, queuedBlockId is null ? text : posted.Prompt, messageId, live, token).ConfigureAwait(false);
                        await TriageMissionIfDetectedAsync(viewer, project, posted.Prompt, posted.AutoTriage, messageId, token).ConfigureAwait(false);
                    }
                    if (!isQueue && Svc<NoeStreamPublisher>() is { } publisher)
                    {
                        try
                        {
                            await LiveTranscriptRecorder.PublishMessageAsync(publisher, posted.Thread,
                                new(project.BotThreadId.Value, messageId, posted.Seq, "user", viewer.DisplayName, posted.Text,
                                    at, project.Slug, IsAside: posted.Aside, ClientCommandId: command),
                                token, posted.Aside ? viewer.UserId : null).ConfigureAwait(false);
                        }
                        catch (Exception ex) when (ex is not OperationCanceledException)
                        {
                            // A notification failure must not prevent delivery of the committed turn.
                            _logger.LogWarning(ex, "Could not publish chat block {BlockId}.", messageId);
                        }
                    }
                    if (!isQueue && !posted.Aside && posted.Thread.Holder is null)
                        await dispatch.SubmitAsync(project.BotThreadId.Value, messageId, token).ConfigureAwait(false);
                }
                else
                {
                    if (isQueue || queuedBlockId is not null)
                        return SendFailed("Queued drafts require the live message store.");
                    if (images.Length > 0)
                        return SendFailed("This host cannot deliver image attachments. Your draft is still in the composer.");
                    if (audio.Length > 0)
                        return SendFailed("This host cannot deliver voice snippets.");
                    if (!isQueue && !isAside)
                    {
                        captures = await InspectBotSoulAsync(viewer, project, text, messageId, live: null, token).ConfigureAwait(false);
                        await TriageMissionIfDetectedAsync(viewer, project, body, autoTriage: null, messageId, token).ConfigureAwait(false);
                    }
                    var repoPath = Workboard?.Repositories.FirstOrDefault(static r => r.IsPrimary)?.LocalPath;
                    var result = await dispatcher.DispatchUserMessageAsync(new LiveChatTurnRequest(
                        viewer.WorkspaceId.Value, project.ProjectId.Value, project.Slug, project.BotThreadId.Value,
                        viewer.UserId.Value, viewer.DisplayName, body, messageId, messageId, repoPath, mode), token).ConfigureAwait(false);
                    if (!result.Accepted)
                        return SendFailed(result.Error ?? "The Project Bot didn't accept the message.");
                }
            }
            else if (!isQueue && queuedBlockId is null && Svc<ISeededDemoMutator>() is { } demo)
            {
                if (images.Length > 0)
                    return SendFailed("Image attachments require a live chat provider. Your draft is still in the composer.");
                if (audio.Length > 0)
                    return SendFailed("Voice snippets require a live chat provider.");
                var block = demo.AppendMessage(project.ProjectId, project.BotThreadId, "user", viewer.DisplayName, body, isAside);
                messageId = block.BlockId;
                at = block.CreatedAt;
                if (!isQueue && !isAside)
                {
                    captures = await InspectBotSoulAsync(viewer, project, text, messageId, live: null, token).ConfigureAwait(false);
                    await TriageMissionIfDetectedAsync(viewer, project, body, autoTriage: null, messageId, token).ConfigureAwait(false);
                }
            }
            else
            {
                return SendFailed("No model is ready for this workspace. Check Settings → Models.");
            }
        }
        catch (LiveCommandException ex) when (queuedBlockId is not null && ex.Message == "not_queued")
        {
            return SendFailed("This draft is no longer queued.");
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Sending a message failed.");
            return SendFailed(queuedBlockId is null
                ? "Sending failed. Your text is still in the composer."
                : "Could not send the queued draft.");
        }

        if (Viewer != viewer || FocusedProject != project)
            return new NoeSendResult(true, null, captures);
        if (isQueue || queuedBlockId is not null)
            Notify(NoeStateArea.QueuedDrafts);
        if (isQueue)
            return new NoeSendResult(true);
        AppendEntry(new NoeStreamEntry(messageId, NoeStreamEntryKind.Message, at, "user", viewer.DisplayName,
            body, IsAside: isAside, VoiceTier: voiceTier, AudioUrl: audioUrl));
        TouchTranscriptCache();
        if (captures is { HasCaptures: true })
            await ApplyCapturedRulesAsync(captures, token).ConfigureAwait(false);
        return new NoeSendResult(true, null, captures);
    }

    /// <summary>Maps a composer selection onto <see cref="LiveTurnOptions"/>. Effort and mode are allowlisted; a pinned
    /// model must be enabled in the viewer's workspace catalog (using the fresh cached catalog when available).
    /// The dispatcher re-checks the model at admission time.</summary>
    private async Task<(LiveTurnOptions Options, string? Error)> ValidateTurnAsync(
        ViewerContext viewer, NoeTurnSelection? turn, CancellationToken ct)
    {
        if (turn is null)
            return (new LiveTurnOptions(), null);

        string? effort, interaction;
        try
        {
            effort = LiveTurnOptions.Effort(turn.ReasoningEffort);
            interaction = LiveTurnOptions.Mode(turn.InteractionMode);
        }
        catch (LiveCommandException)
        {
            return (new LiveTurnOptions(), "That reasoning effort or mode isn't supported.");
        }

        string? provider = string.IsNullOrWhiteSpace(turn.ProviderKey) ? null : turn.ProviderKey.Trim().ToLowerInvariant();
        string? model = string.IsNullOrWhiteSpace(turn.ModelId) ? null : turn.ModelId.Trim();
        if (provider is not null || model is not null)
        {
            if (!IsCatalogFreshFor(viewer.WorkspaceId, out var catalog) && Svc<INoeTeamSubscriptionService>() is { } teams)
            {
                try
                {
                    catalog = await teams.GetTeamCatalogAsync(viewer, ct).ConfigureAwait(false);
                    lock (_gate)
                    {
                        if (viewer == Viewer && (Catalog is null || Catalog.TeamId != catalog.TeamId || Catalog.Revision <= catalog.Revision))
                            SetCatalogLocked(catalog);
                    }
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    _logger.LogDebug(ex, "Team catalog unavailable; using the cached catalog for model validation.");
                }
            }

            // No catalog at all (projection-only host): nothing to check here; LiveDispatch re-checks when one exists.
            if (catalog is not null && (catalog.TeamId != viewer.WorkspaceId || !LiveTurnOptions.IsEnabled(catalog, provider, model)))
                return (new LiveTurnOptions(), $"“{model ?? provider}” isn't enabled for this team. Pick another model.");
        }

        return (new LiveTurnOptions(provider, model, ReasoningEffort: effort, InteractionMode: interaction), null);
    }

    private NoeSendResult SendFailed(string error)
    {
        ShowToast("error", "Message not sent", error);
        return new NoeSendResult(false, error);
    }

    private static string ComposeBody(string text, IReadOnlyList<NoeComposerAttachment>? attachments)
    {
        if (attachments is not { Count: > 0 })
            return text.Trim();

        var builder = new StringBuilder(text.Trim());
        foreach (var attachment in attachments)
        {
            if (attachment.Kind != "audio" && !string.IsNullOrEmpty(attachment.Text))
            {
                var fence = NoeLanguages.FromPath(attachment.Name) is var lang and not "plaintext" ? lang : string.Empty;
                builder.Append(CultureInfo.InvariantCulture, $"\n\n`{attachment.Name}`\n```{fence}\n{attachment.Text.TrimEnd()}\n```");
            }
        }

        return builder.ToString().Trim();
    }

    [GeneratedRegex(@"^(?:[-*+•]|\d+[.)])\s+")]
    private static partial Regex StepMarker();

    [GeneratedRegex(@"^(?:please\s+)?(?:add|build|change|check|create|debug|delete|deploy|document|drop|fix|implement|investigate|merge|migrate|push|refactor|release|remove|research|review|rotate|run|test|update|verify|write|corrija|crie|adicione|implemente|revise|teste|atualize)\b",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex TaskVerb();

    // Mirrors LiveCommands.MissionPrompt: keeps conversation, standing instructions and checked items out of worker assignments.
    internal static string? DetectMissionPrompt(string prompt, bool? autoTriage = null)
    {
        if (autoTriage == false || string.IsNullOrWhiteSpace(prompt))
            return null;
        if (autoTriage == true)
            return prompt;

        List<string> steps = [];
        string? heading = null;
        bool fenced = false;
        foreach (var line in prompt.Split(['\r', '\n', ';'], StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
        {
            if (line.StartsWith("~~~", StringComparison.Ordinal) || line.StartsWith("```", StringComparison.Ordinal))
            {
                fenced = !fenced;
                continue;
            }
            if (fenced || line.StartsWith('>') || line.EndsWith('?'))
                continue;
            var marker = StepMarker().Match(line);
            string task = line[marker.Length..].Trim();
            if (task.StartsWith("[x]", StringComparison.OrdinalIgnoreCase))
                continue;
            bool checkbox = task.StartsWith("[ ]", StringComparison.Ordinal);
            if (checkbox)
                task = task[3..].Trim();
            if (task.Length == 0 || !RuleIntentDetector.Scan(task).IsEmpty)
                continue;
            if (steps.Count == 0 && line.EndsWith(':'))
            {
                heading = line;
                continue;
            }
            if (marker.Success || checkbox || TaskVerb().IsMatch(task))
                steps.Add(task);
        }

        if (steps.Count == 0)
            return null;
        if (heading is not null)
            steps.Insert(0, heading);
        return string.Join('\n', steps);
    }

    /// <summary>Stop / steer / compact the Project Bot's current turn.</summary>
    public async Task<bool> ControlAsync(string action, string? text = null, CancellationToken ct = default)
    {
        var project = FocusedProject;
        var viewer = Viewer;
        if (viewer is null || viewer.Role == WorkspaceRole.Viewer || project is null ||
            !Projects.Any(p => p.ProjectId == project.ProjectId && p.BotThreadId == project.BotThreadId))
            return false;

        if (Svc<NoeCircuitContext>() is { } circuit)
        {
            var current = await circuit.RefreshAndValidateAsync(ct).ConfigureAwait(false);
            if (current is null || current.WorkspaceId != viewer.WorkspaceId || current.UserId != viewer.UserId ||
                current.Role == WorkspaceRole.Viewer || Viewer != viewer || project != FocusedProject)
                return false;
        }

        if (Svc<INoeLiveChatDispatcher>() is not { IsConfigured: true } dispatcher)
        {
            ShowToast("info", "Not connected", "Bot controls need a live runtime on this host.");
            return false;
        }

        try
        {
            if (action == "stop")
                action = "interrupt";
            var ok = await dispatcher.ControlThreadAsync(new(viewer.WorkspaceId, viewer.UserId), project.BotThreadId.Value, action, text, ct).ConfigureAwait(false);
            ShowToast(ok ? "success" : "warning", ok ? action switch
            {
                "interrupt" => "Stopped",
                "compact" => "Compaction started",
                _ => "Steering sent"
            } : "Control rejected", null);
            return ok;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Control {Action} failed.", action);
            ShowToast("error", "Control failed", null);
            return false;
        }
    }
}
