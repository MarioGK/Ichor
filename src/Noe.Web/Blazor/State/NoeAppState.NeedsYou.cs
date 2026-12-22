using System.Text.Json;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.State;

public sealed partial class NoeAppState
{
    public async Task<bool> AnswerNeedsYouAsync(RequestId requestId, string answer, CancellationToken ct = default)
    {
        if (Viewer is null || string.IsNullOrWhiteSpace(answer))
            return false;

        bool ok = false;
        try
        {
            if (Svc<INoeNeedsYouResponder>() is { } responder)
                ok = await responder.AnswerAsync(Viewer, requestId, answer.Trim(), ct).ConfigureAwait(false);
            else if (Svc<ISeededDemoMutator>() is { } demo)
                ok = demo.TryAnswerNeedsYou(requestId, Viewer.UserId, answer.Trim(), out _, out _);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Answering Needs You failed.");
        }

        Close(requestId, ok, "Answer sent", "Answer not delivered");
        return ok;
    }

    /// <summary>Store the secret that a bot asked for.</summary>
    public async Task<bool> SaveSecretAsync(RequestId requestId, string value, CancellationToken ct = default)
    {
        if (Viewer is null || string.IsNullOrEmpty(value) || Svc<INoeNeedsYouResponder>() is not { } responder)
            return false;

        bool ok = false;
        try
        {
            ok = await responder.SaveSecretAsync(Viewer, requestId, value, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning("Saving a requested secret failed ({Kind}).", ex.GetType().Name);
        }

        Close(requestId, ok, "Secret saved", "Secret not saved");
        return ok;
    }

    private void Close(RequestId requestId, bool ok, string done, string failed)
    {
        if (ok)
        {
            RemoveEntry("ny-" + requestId.Value);
            NeedsYouCount = Math.Max(0, NeedsYouCount - 1);
            if (Sidebar is not null)
                Sidebar = Sidebar with { NeedsYou = [.. Sidebar.NeedsYou.Where(n => n.RequestId != requestId)] };
            ShowToast("success", done, null);
            Notify(NoeStateArea.NeedsYou);
        }
        else
        {
            ShowToast("error", failed, "Try again or open the thread.");
        }
    }

    private void MarkNeedsYouResolvedLocally(RequestId requestId)
    {
        RemoveEntry("ny-" + requestId.Value);
        if (Sidebar is not null && Sidebar.NeedsYou.Any(n => n.RequestId == requestId))
        {
            var remaining = Sidebar.NeedsYou.Where(n => n.RequestId != requestId).ToArray();
            Sidebar = Sidebar with { NeedsYou = remaining };
            NeedsYouCount = remaining.Count(static n => n.State is NeedsYouState.Open or NeedsYouState.Claimed);
            Notify(NoeStateArea.NeedsYou);
        }
    }

    /// <summary>A bot asked, or somebody answered, while this chat is open.</summary>
    private void SyncRequests()
    {
        lock (_gate)
        {
            NoeStreamEntry[] wanted = FocusedProject is { } project ? [.. RequestEntries(project)] : [];
            var shown = _stream.Where(static e => e.Kind == NoeStreamEntryKind.NeedsYou).ToArray();
            if (shown.Length == wanted.Length && shown.All(s => wanted.Any(w => w.EntryId == s.EntryId && w.NeedsYou == s.NeedsYou)))
                return;
            CommitStreamingEntryLocked();
            var added = wanted.ExceptBy(shown.Select(static e => e.EntryId), static e => e.EntryId);
            SetStreamLocked(Trim([.. _stream.Where(e => e.Kind != NoeStreamEntryKind.NeedsYou || wanted.Any(w => w.EntryId == e.EntryId))
                .Select(e => wanted.FirstOrDefault(w => w.EntryId == e.EntryId) ?? e).Concat(added)]));
        }

        Notify(NoeStateArea.Stream);
    }

    private void ApplyNeedsYou(JsonElement payload)
    {
        // Live summaries can include historical approval requests, which the Inbox no longer shows.
        if (Svc<INoeProjectionReader>() is not SqliteNoeProjectionReader &&
            payload.TryGetProperty("count", out var count) && count.TryGetInt32(out var value))
        {
            NeedsYouCount = Math.Max(0, value);
            Notify(NoeStateArea.NeedsYou);
            return;
        }

        _ = RefreshShellAsync();
    }
}
