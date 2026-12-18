using System.Collections.Frozen;

namespace Noe.Events.Catalog;

/// <summary>
/// Typed names of every system event of the reactive event plane (plan §16). System namespaces are emitted only by
/// trusted C#; handler scripts may emit <c>custom.*</c> types only (Astra B07).
/// </summary>
public static class EventCatalog
{
    /// <summary>The only namespace a handler script may emit into.</summary>
    public const string CustomPrefix = "custom.";

    /// <summary>Work items and Proof-of-Work / VerificationRound events (§17).</summary>
    public static class Work
    {
        public const string Created = "work.created";
        public const string Updated = "work.updated";
        public const string Completed = "work.completed";
        public const string Cancelled = "work.cancelled";
        public const string RoundOpened = "proof_of_work.round_opened";
        public const string EvidenceRecorded = "proof_of_work.evidence_recorded";
        public const string ProofOfWorkVerified = "proof_of_work.verified";
        public const string ProofOfWorkRejected = "proof_of_work.rejected";
        public const string ProofOfWorkStale = "proof_of_work.stale";
    }

    /// <summary>Threads, the Project Bot and specialists (§15).</summary>
    public static class Threads
    {
        public const string Created = "thread.created";
        public const string TurnCompleted = "thread.turn_completed";
        public const string NeedsYou = "thread.needs_you";
        public const string Settled = "thread.settled";
        public const string SpecialistDispatched = "specialist.dispatched";
        public const string SpecialistCompleted = "specialist.completed";
        public const string SpecialistFailed = "specialist.failed";
        public const string SubagentFanOutCompleted = "subagent.fan_out_completed";
        public const string BotAnswerReceived = "bot.answer_received";
    }

    /// <summary>Git and GitHub events, normalized from webhooks (§16.1, §16.7).</summary>
    public static class Git
    {
        public const string Pushed = "git.pushed";
        public const string BranchCreated = "git.branch_created";
        public const string BranchDeleted = "git.branch_deleted";
        public const string PrCreated = "pr.created";
        public const string PrUpdated = "pr.updated";
        public const string PrSynchronized = "pr.synchronized";
        public const string PrReviewSubmitted = "pr.review_submitted";
        public const string PrCommented = "pr.commented";
        public const string PrChecksFailed = "pr.checks_failed";
        public const string PrChecksPassed = "pr.checks_passed";
        public const string PrMerged = "pr.merged";
        public const string PrClosed = "pr.closed";
        public const string ChecksCompleted = "checks.completed";
        public const string BranchChecksFailed = "branch.checks_failed";
        public const string BranchChecksPassed = "branch.checks_passed";
        public const string IssueOpened = "issue.opened";
        public const string IssueCommented = "issue.commented";
        public const string MergeRequested = "merge.requested";
        public const string MergeCompleted = "merge.completed";
        public const string MergeRefused = "merge.refused";
    }

    /// <summary>QA, review and mandatory gates (§17.1–§17.2).</summary>
    public static class Qa
    {
        public const string GatesStarted = "gates.started";
        public const string GatesPassed = "gates.passed";
        public const string GatesFailed = "gates.failed";
        public const string QaPassed = "qa.passed";
        public const string QaFailed = "qa.failed";
        public const string ReviewApproved = "review.approved";
        public const string ReviewChangesRequested = "review.changes_requested";
    }

    /// <summary>Sandboxes and the mesh.</summary>
    public static class Sandboxes
    {
        public const string Created = "sandbox.created";
        public const string Woke = "sandbox.woke";
        public const string Slept = "sandbox.slept";
        public const string Failed = "sandbox.failed";
        public const string Destroyed = "sandbox.destroyed";
        public const string MeshNodeJoined = "mesh.node_joined";
        public const string MeshNodeLeft = "mesh.node_left";
        public const string MeshNodeUnreachable = "mesh.node_unreachable";
        public const string MeshAuthorityChanged = "mesh.authority_changed";
    }

    /// <summary>Every system event name, in catalog order.</summary>
    public static IReadOnlyList<string> All { get; } =
    [
        Work.Created, Work.Updated, Work.Completed, Work.Cancelled, Work.RoundOpened, Work.EvidenceRecorded,
        Work.ProofOfWorkVerified, Work.ProofOfWorkRejected, Work.ProofOfWorkStale,
        Threads.Created, Threads.TurnCompleted, Threads.NeedsYou, Threads.Settled, Threads.SpecialistDispatched,
        Threads.SpecialistCompleted, Threads.SpecialistFailed, Threads.SubagentFanOutCompleted, Threads.BotAnswerReceived,
        Git.Pushed, Git.BranchCreated, Git.BranchDeleted, Git.PrCreated, Git.PrUpdated, Git.PrSynchronized,
        Git.PrReviewSubmitted, Git.PrCommented, Git.PrChecksFailed, Git.PrChecksPassed, Git.PrMerged, Git.PrClosed,
        Git.ChecksCompleted, Git.BranchChecksFailed, Git.BranchChecksPassed, Git.IssueOpened, Git.IssueCommented,
        Git.MergeRequested, Git.MergeCompleted, Git.MergeRefused,
        Qa.GatesStarted, Qa.GatesPassed, Qa.GatesFailed, Qa.QaPassed, Qa.QaFailed, Qa.ReviewApproved, Qa.ReviewChangesRequested,
        Sandboxes.Created, Sandboxes.Woke, Sandboxes.Slept, Sandboxes.Failed, Sandboxes.Destroyed,
        Sandboxes.MeshNodeJoined, Sandboxes.MeshNodeLeft, Sandboxes.MeshNodeUnreachable, Sandboxes.MeshAuthorityChanged,
    ];

    private static readonly FrozenSet<string> SystemNames = All.ToFrozenSet(StringComparer.Ordinal);

    /// <summary>Whether <paramref name="type"/> is a known system event name.</summary>
    public static bool IsSystemEvent(string type) => SystemNames.Contains(type);

    /// <summary>
    /// Whether <paramref name="type"/> is a well-formed <c>custom.*</c> event type: the <c>custom.</c> prefix followed by
    /// one or more dot-separated slug segments of <c>[a-z0-9_-]</c>, each starting with a letter or digit.
    /// </summary>
    public static bool IsCustomNamespace(string? type)
    {
        if (type is null || type.Length > 200 || !type.StartsWith(CustomPrefix, StringComparison.Ordinal))
        {
            return false;
        }

        var rest = type.AsSpan(CustomPrefix.Length);
        if (rest.IsEmpty)
        {
            return false;
        }

        var segmentStart = true;
        foreach (var c in rest)
        {
            if (c == '.')
            {
                if (segmentStart)
                {
                    return false;
                }

                segmentStart = true;
                continue;
            }

            var alnum = c is >= 'a' and <= 'z' or >= '0' and <= '9';
            if (!alnum && (segmentStart || c is not ('_' or '-')))
            {
                return false;
            }

            segmentStart = false;
        }

        return !segmentStart;
    }
}
