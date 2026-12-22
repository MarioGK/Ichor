using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Pages.Onboarding;

namespace Noe.Web.Projections;

public sealed partial class SeededNoeProjectionReader
{
    public OnboardingReadiness GetOnboardingReadiness() => new(
        NetBird: true, Vault: true, Agent37: true, GitHub: true, Sqlite: true, GoldenImage: true);

    public SeededChatEnrichment? GetChatEnrichment(ThreadId threadId)
    {
        lock (_gate)
        {
            if (!_threads.TryGetValue(threadId, out var thread))
            {
                return null;
            }

            var needsYou = _needsYou.Values
                .Select(static e => e.Summary)
                .Where(n => n.ThreadId == threadId)
                .OrderByDescending(static n => n.Urgent)
                .ThenBy(static n => n.CreatedAt)
                .ToArray();

            return new SeededChatEnrichment(
                thread.ThreadId,
                thread.AccentHex,
                thread.StackLabel,
                thread.StackIndex,
                thread.StackTotal,
                thread.TypingLabel,
                thread.Wake,
                new Dictionary<string, SeededMessageMeta>(thread.MessageMeta, StringComparer.Ordinal),
                new Dictionary<string, SeededSwarmDetail>(thread.SwarmDetails, StringComparer.Ordinal),
                thread.PowDetail,
                needsYou);
        }
    }

    public SeededNeedsYouMeta? GetNeedsYouMeta(RequestId requestId)
    {
        lock (_gate)
        {
            return _needsYou.TryGetValue(requestId, out var entry) ? entry.Meta : null;
        }
    }

    public IReadOnlyList<SeededThreadNavProjection> GetThreadNavItems(ProjectId? projectId = null)
    {
        lock (_gate)
        {
            return projectId is { } pid
                ? _threadNav.Where(t => t.ProjectId == pid).ToArray()
                : _threadNav.ToArray();
        }
    }

    internal IReadOnlyList<ProjectThreadTreeNode> DemoWorkers(ProjectBotSummary project)
    {
        if (project.ProjectId != SeededIds.ProjectNoe || project.BotThreadId != SeededIds.ThreadNoeBot)
            return [];
        lock (_gate)
            return _subagents.Select(sub => new ProjectThreadTreeNode(
                new ThreadId(sub.SubagentId), project.BotThreadId, sub.Label, ThreadKind.Subagent, sub.Status,
                Depth: 1, WorkItemId: null, LiveStatusLine: sub.CurrentTask, TargetRepoAliases: [],
                MessageCount: 0, project.UpdatedAt, Children: [])).ToArray();
    }

    public Task<SeededSidePaneDetail> GetSidePaneDetailAsync(ThreadId threadId, CancellationToken ct = default) =>
        Task.FromResult(GetSidePaneDetailCore(projectId: null, threadId));

    /// <summary>Returns side-pane detail strictly scoped to <c>(projectId, threadId)</c>, excluding aside excerpts.</summary>
    public SeededSidePaneDetail GetSidePaneDetail(ProjectId projectId, ThreadId threadId) =>
        GetSidePaneDetailCore(projectId, threadId);

    private SeededSidePaneDetail GetSidePaneDetailCore(ProjectId? projectId, ThreadId threadId)
    {
        lock (_gate)
        {
            SeededThreadLogEntry[] logs = [];
            if (_threads.TryGetValue(threadId, out var thread)
                && (projectId is null || thread.ProjectId == projectId.Value)
                && _threadLogsByScope.TryGetValue((thread.ProjectId, threadId), out var scopedLogs))
            {
                logs = scopedLogs
                    .Where(static entry => !string.Equals(entry.Kind, "chat.aside", StringComparison.OrdinalIgnoreCase))
                    .ToArray();
            }

            return new SeededSidePaneDetail(
                threadId,
                logs,
                [.. _subagents],
                [.. _diffFiles.Select(f => f with { Findings = [.. f.Findings] })],
                _terminal,
                [.. _driveDocs],
                [.. _libraryPages],
                [.. _pullRequests],
                [.. _previews]);
        }
    }

    /// <summary>Returns a thread's transcript strictly scoped to <c>(projectId, threadId)</c> with viewer-aware aside filtering.</summary>
    public IReadOnlyList<MessageBlockProjection> GetThreadTranscript(
        ProjectId projectId,
        ThreadId threadId,
        UserId? viewerId = null,
        bool includeAsides = false,
        int limit = MaxMessagesPerThread)
    {
        lock (_gate)
        {
            if (!_threads.TryGetValue(threadId, out var thread) || thread.ProjectId != projectId)
                return [];

            var member = includeAsides && viewerId is { } uid
                ? _members.FirstOrDefault(m => m.UserId == uid)
                : null;

            int max = Math.Clamp(limit, 1, MaxMessagesPerThread);
            var matched = new List<MessageBlockProjection>(Math.Min(max, thread.Blocks.Count));
            for (int i = thread.Blocks.Count - 1; i >= 0 && matched.Count < max; i--)
            {
                MessageBlockProjection block = thread.Blocks[i];
                if (block.IsAside && (member is null || !CanViewAside(member.Role, member.DisplayName, block.AuthorLabel)))
                    continue;

                matched.Add(block);
            }

            matched.Reverse();
            return matched;
        }
    }

    internal static bool CanViewAside(WorkspaceRole role, string? viewerLabel, string? authorLabel) =>
        !string.IsNullOrWhiteSpace(viewerLabel)
        && (role == WorkspaceRole.Owner
            || (role == WorkspaceRole.Collaborator && string.Equals(viewerLabel, authorLabel, StringComparison.OrdinalIgnoreCase)));

    public IReadOnlyList<SeededMeshPeer> GetMeshPeers()
    {
        lock (_gate)
        {
            return [.. _meshPeers];
        }
    }

    public SeededSandboxCostBreakdown GetSandboxCostBreakdown()
    {
        lock (_gate)
        {
            return _sandboxCosts;
        }
    }

    public IReadOnlyList<SeededWebhookDelivery> GetWebhookDeliveries()
    {
        lock (_gate)
        {
            return [.. _webhookDeliveries];
        }
    }

    public IReadOnlyList<SeededEventHandlerDetail> GetEventHandlerDetails()
    {
        lock (_gate)
        {
            return [.. _handlerDetails];
        }
    }

    public SeededEventReplayTrace GetEventReplayTrace()
    {
        lock (_gate)
        {
            return _replayTrace;
        }
    }

    public SeededWorkspaceDetail GetWorkspaceDetail()
    {
        lock (_gate)
        {
            return new SeededWorkspaceDetail(
                [.. _secrets],
                [.. _mcpServers],
                [.. _skills],
                [.. _members],
                [.. _invites],
                [.. _shareLinks],
                [.. _policyRules]);
        }
    }

    public SeededAnalyticsDetail GetAnalyticsDetail()
    {
        lock (_gate)
        {
            return new SeededAnalyticsDetail(
                [.. _modelBreakdown],
                [.. _cacheHitSeries],
                [.. _tokenSeries],
                CostPerMergedPrUsd: 1.10m,
                SwaPrimingSavingsPercent: 34.2);
        }
    }
}
