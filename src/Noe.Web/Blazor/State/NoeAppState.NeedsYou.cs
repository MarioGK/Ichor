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

        if (ok)
        {
            RemoveEntry("ny-" + requestId.Value);
            NeedsYouCount = Math.Max(0, NeedsYouCount - 1);
            if (Sidebar is not null)
                Sidebar = Sidebar with { NeedsYou = [.. Sidebar.NeedsYou.Where(n => n.RequestId != requestId)] };
            ShowToast("success", "Answer sent", null);
            Notify(NoeStateArea.NeedsYou);
        }
        else
        {
            ShowToast("error", "Answer not delivered", "Try again or open the thread.");
        }

        return ok;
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
