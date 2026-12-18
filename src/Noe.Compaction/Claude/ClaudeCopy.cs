using System.Text.Json.Nodes;
using static Noe.Compaction.Claude.ClaudeRow;
using static Noe.Compaction.Claude.TranscriptFailure;

namespace Noe.Compaction.Claude;

internal sealed partial class ClaudeTranscript
{
    private const string Command = "<command-name>/compact</command-name>";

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
            var data = row.Data;
            Check(row.Type != "attachment");
            if (row.Sidechain)
                continue;
            if (data["forkedFrom"] is { } from)
            {
                Check(copiedCut == null && row.Parent == previous && Uuid(from["sessionId"]) == sourceId);
                var original = Uuid(from["messageUuid"]);
                Check(copied.Add(original));
                if (original == cut)
                    copiedCut = row.Id;
                previous = row.Id;
                continue;
            }
            Check(copiedCut != null && !prompt);
            if (row.Type == "custom-title")
            {
                Check(!titled && Text(data, "customTitle") == title);
                titled = true;
                continue;
            }
            Check(titled);
            if (row.Type == "queue-operation")
            {
                Check(!boundary);
                var value = Text(data, "content");
                if (Text(data, "operation") == "dequeue")
                {
                    Check(enqueued && !dequeued && value == null);
                    dequeued = true;
                }
                else if (value == "/compact" || !data.ContainsKey("content"))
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
                Check(summary && Text(data, "lastPrompt") == "/compact" && Uuid(data["leafUuid"]) == previous);
                prompt = true;
                continue;
            }
            if (row.IsNotification)
            {
                Check(cleanup && !row.IsChain && row.Parent == copiedCut && notifications.Remove(row.Content!));
                continue;
            }
            if (row.IsBoundary)
            {
                Check(!boundary && Uuid(data["logicalParentUuid"]) == previous &&
                    Text(data["compactMetadata"], "trigger") == "manual");
                boundary = true;
            }
            else
            {
                Check(row.Parent == previous && (!synthetic || boundary));
                if (row.Type == "assistant")
                {
                    var message = data["message"];
                    Check(!boundary && !synthetic && Text(message, "model") == "<synthetic>" &&
                        Text(message, "stop_reason") == "stop_sequence" &&
                        message?["content"] is JsonArray { Count: 1 } blocks &&
                        Text(blocks[0], "text") == "No response requested.");
                    synthetic = true;
                }
                else if (row.IsSummary)
                {
                    Check(boundary && !summary);
                    summary = true;
                }
                else if (row.Content?.StartsWith(Command, StringComparison.Ordinal) == true)
                {
                    Check(!boundary && !command && Text(data, "rowSource") == "local");
                    command = true;
                }
                else
                    Check(row.Content?.StartsWith("<local-command-caveat>", StringComparison.Ordinal) == true && !boundary ||
                          row.Content?.StartsWith("<local-command-stdout>", StringComparison.Ordinal) == true && summary);
            }
            previous = row.Id;
        }
        Check(titled && notifications.Count == 0 && (!requireSummary || summary));
        Check(!synthetic || boundary || cleanup && Chain[^1].Parent == copiedCut);
        Check(command || !Rows.Any(r => r.Type == "queue-operation" && Text(r.Data, "operation") == "enqueue"
            && !r.Data.ContainsKey("content")));
    }
}
