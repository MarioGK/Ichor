using System.Text.Json;
using static Noe.Compaction.Claude.TranscriptFailure;

namespace Noe.Compaction.Claude;

internal sealed partial class ClaudeTranscript
{
    // A copied row beyond the original cut can be an unadopted splice. Neither that
    // nor a user resume is compact-command plumbing, even with the original title.
    public void RequireUnused(Guid sourceId, Guid cut, string title, bool cleanup, bool requireSummary)
    {
        static void Check(bool valid) => Require(valid, FallbackReason.NotAnUnusedCompaction);
        Guid? previous = null;
        Guid? copiedCut = null;
        bool titled = false, command = false, synthetic = false, boundary = false, summary = false;
        bool enqueued = false, dequeued = false, prompt = false;
        var notifications = new List<string>();
        var copied = new HashSet<Guid>();
        foreach (var row in Rows)
        {
            Check(row.Type != "attachment");
            if (row.Sidechain)
                continue;
            if (row.ForkedFromSessionId is { } fromSession)
            {
                Check(copiedCut == null && row.Parent == previous && fromSession == sourceId);
                var original = row.ForkedFromMessageUuid!.Value;
                Check(copied.Add(original));
                if (original == cut)
                    copiedCut = row.Id;
                previous = row.Id;
                continue;
            }
            Check(copiedCut != null && !prompt);
            if (row.Type == "custom-title")
            {
                Check(!titled && row.CustomTitle == title);
                titled = true;
                continue;
            }
            Check(titled);
            if (row.Type == "queue-operation")
            {
                Check(!boundary);
                var value = row.QueueContent;
                if (row.IsDequeue)
                {
                    Check(enqueued && !dequeued && value == null);
                    dequeued = true;
                }
                else if (value == "/compact" || !row.HasQueueContent)
                {
                    Check(!enqueued && !command);
                    enqueued = true;
                }
                else
                {
                    Check(cleanup && value?.StartsWith("<task-notification>", StringComparison.Ordinal) == true);
                    notifications.Add(value!);
                }
                continue;
            }
            if (row.Type == "last-prompt")
            {
                Check(summary && row.LastPrompt == "/compact" && row.LeafUuid == previous);
                prompt = true;
                continue;
            }
            if (row.IsNotification)
            {
                Check(cleanup && !row.IsChain && row.Parent == copiedCut && notifications.Remove(row.NotificationContent!));
                continue;
            }
            if (row.IsBoundary)
            {
                Check(!boundary && (row.LogicalParentUuid ?? throw new JsonException()) == previous &&
                    row.IsManualCompactTrigger);
                boundary = true;
            }
            else
            {
                Check(row.Parent == previous && (!synthetic || boundary));
                if (row.Type == "assistant")
                {
                    Check(!boundary && !synthetic && row.IsSyntheticCompactReply);
                    synthetic = true;
                }
                else if (row.IsSummary)
                {
                    Check(boundary && !summary);
                    summary = true;
                }
                else if (row.UserContentKind == UserContentKind.CompactCommandLocal)
                {
                    Check(!boundary && !command);
                    command = true;
                }
                else if (row.UserContentKind == UserContentKind.CompactCommandNonLocal)
                {
                    Check(false);
                }
                else
                {
                    Check((row.UserContentKind == UserContentKind.LocalCommandCaveat && !boundary) ||
                          (row.UserContentKind == UserContentKind.LocalCommandStdout && summary));
                }
            }
            previous = row.Id;
        }
        Check(titled && notifications.Count == 0 && (!requireSummary || summary));
        Check(!synthetic || boundary || cleanup && Chain[^1].Parent == copiedCut);
        Check(command || !Rows.Any(r => r.Type == "queue-operation" && !r.IsDequeue && !r.HasQueueContent));
    }
}
