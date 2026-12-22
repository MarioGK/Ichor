using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;

namespace Noe.Web.Projections;

public sealed partial class SeededNoeProjectionReader
{
    public MessageBlockProjection AppendMessage(
        ProjectId projectId,
        ThreadId threadId,
        string authorRole,
        string authorLabel,
        string contentMarkdown,
        bool isAside = false,
        string? runAs = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(authorRole);
        ArgumentException.ThrowIfNullOrWhiteSpace(authorLabel);
        ArgumentException.ThrowIfNullOrWhiteSpace(contentMarkdown);

        lock (_gate)
        {
            if (!_threads.TryGetValue(threadId, out var thread) || thread.ProjectId != projectId)
            {
                throw new KeyNotFoundException($"Thread '{threadId.Value}' not found in project '{projectId.Value}'.");
            }

            var rev = ++_revision;
            var seq = _nextSeq++;
            var blockId = $"blk-{threadId.Value}-{seq}";
            var block = new MessageBlockProjection(
                blockId,
                seq,
                authorRole,
                authorLabel,
                contentMarkdown,
                null,
                IsStreaming: false,
                IsAside: isAside,
                IsImmutable: true,
                _timeProvider.GetUtcNow(),
                rev);

            thread.Blocks.Add(block);
            thread.MessageMeta[blockId] = new SeededMessageMeta(
                blockId,
                RunAs: runAs,
                DeliveryState: isAside ? "Aside" : "Sent",
                AuthorInitials: NoeDisplayHelpers.GetInitials(authorLabel));

            if (thread.Blocks.Count > MaxMessagesPerThread)
            {
                int overflow = thread.Blocks.Count - MaxMessagesPerThread;
                for (int i = 0; i < overflow; i++)
                    thread.MessageMeta.Remove(thread.Blocks[i].BlockId);

                thread.Blocks.RemoveRange(0, overflow);
                if (!thread.HasMoreHistory)
                    _threads[threadId] = thread with { HasMoreHistory = true };
            }

            // Never leak private/aside messages into thread execution logs; scope logs strictly to (projectId, threadId).
            if (!isAside)
            {
                var scopeKey = (projectId, threadId);
                if (!_threadLogsByScope.TryGetValue(scopeKey, out var scopedLogs))
                {
                    scopedLogs = [];
                    _threadLogsByScope[scopeKey] = scopedLogs;
                }

                scopedLogs.Add(new SeededThreadLogEntry(seq, "chat.message", $"{authorLabel}: {Truncate(contentMarkdown, 48)}", block.CreatedAt));
                if (scopedLogs.Count > MaxLogsPerThread)
                    scopedLogs.RemoveRange(0, scopedLogs.Count - MaxLogsPerThread);
            }

            return block;
        }
    }

    public bool TryClaimNeedsYou(
        RequestId requestId,
        UserId claimant,
        out NeedsYouSummary? updated,
        out string? error)
    {
        lock (_gate)
        {
            updated = null;
            error = null;
            if (!_needsYou.TryGetValue(requestId, out var entry))
            {
                error = $"Needs-you request '{requestId.Value}' was not found.";
                return false;
            }

            if (entry.Summary.State == NeedsYouState.Claimed && entry.Summary.ClaimedByUserId != claimant)
            {
                error = $"Request already claimed by '{entry.Meta.ClaimantLabel ?? entry.Summary.ClaimedByUserId?.Value}'.";
                updated = entry.Summary;
                return false;
            }

            if (entry.Summary.State is NeedsYouState.Answered or NeedsYouState.Dismissed or NeedsYouState.Expired)
            {
                error = $"Request is already {entry.Summary.State}.";
                updated = entry.Summary;
                return false;
            }

            var rev = ++_revision;
            var member = _members.FirstOrDefault(m => m.UserId == claimant);
            var label = member?.DisplayName ?? claimant.Value;
            var initials = NoeDisplayHelpers.GetInitials(label);

            var summary = entry.Summary with
            {
                State = NeedsYouState.Claimed,
                ClaimedByUserId = claimant,
                Revision = rev
            };

            _needsYou[requestId] = new NeedsYouStateEntry(
                summary,
                entry.Meta with { ClaimantLabel = label, ClaimantInitials = initials });

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, claimant, null, "needs_you.claim", requestId.Value, "Claimed", new AuthorityTerm(14), _timeProvider.GetUtcNow()));

            updated = summary;
            return true;
        }
    }

    public bool TryReleaseNeedsYou(
        RequestId requestId,
        UserId actor,
        out NeedsYouSummary? updated,
        out string? error)
    {
        lock (_gate)
        {
            updated = null;
            error = null;
            if (!_needsYou.TryGetValue(requestId, out var entry))
            {
                error = $"Needs-you request '{requestId.Value}' was not found.";
                return false;
            }

            if (entry.Summary.State != NeedsYouState.Claimed)
            {
                error = $"Request is not claimed (current state: {entry.Summary.State}).";
                updated = entry.Summary;
                return false;
            }

            var rev = ++_revision;
            var summary = entry.Summary with
            {
                State = NeedsYouState.Open,
                ClaimedByUserId = null,
                Revision = rev
            };

            _needsYou[requestId] = new NeedsYouStateEntry(
                summary,
                entry.Meta with { ClaimantLabel = null, ClaimantInitials = null });

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, actor, null, "needs_you.release", requestId.Value, "Open", new AuthorityTerm(14), _timeProvider.GetUtcNow()));

            updated = summary;
            return true;
        }
    }

    public bool TryAnswerNeedsYou(
        RequestId requestId,
        UserId actor,
        string answerText,
        out NeedsYouSummary? updated,
        out string? error)
    {
        lock (_gate)
        {
            updated = null;
            error = null;
            if (!_needsYou.TryGetValue(requestId, out var entry))
            {
                error = $"Needs-you request '{requestId.Value}' was not found.";
                return false;
            }

            if (entry.Summary.State == NeedsYouState.Claimed && entry.Summary.ClaimedByUserId != actor)
            {
                error = $"Request is claimed by '{entry.Meta.ClaimantLabel ?? entry.Summary.ClaimedByUserId?.Value}'.";
                updated = entry.Summary;
                return false;
            }

            var rev = ++_revision;
            var summary = entry.Summary with
            {
                State = NeedsYouState.Answered,
                ClaimedByUserId = actor,
                Revision = rev
            };

            _needsYou[requestId] = new NeedsYouStateEntry(
                summary,
                entry.Meta with { AnswerText = answerText });

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, actor, null, "needs_you.answer", requestId.Value, "Answered", new AuthorityTerm(14), _timeProvider.GetUtcNow()));

            updated = summary;
            return true;
        }
    }

    /// <summary>Dismisses a needs-you request, recording <see cref="NeedsYouState.Dismissed"/> instead of answer text.</summary>
    public bool DismissNeedsYou(
        RequestId requestId,
        UserId actor,
        out NeedsYouSummary? updated,
        out string? error)
    {
        lock (_gate)
        {
            updated = null;
            error = null;
            if (!_needsYou.TryGetValue(requestId, out var entry))
            {
                error = $"Needs-you request '{requestId.Value}' was not found.";
                return false;
            }

            if (entry.Summary.State == NeedsYouState.Claimed && entry.Summary.ClaimedByUserId != actor)
            {
                error = $"Request is claimed by '{entry.Meta.ClaimantLabel ?? entry.Summary.ClaimedByUserId?.Value}'.";
                updated = entry.Summary;
                return false;
            }

            if (entry.Summary.State is NeedsYouState.Answered or NeedsYouState.Dismissed or NeedsYouState.Expired)
            {
                error = $"Request is already {entry.Summary.State}.";
                updated = entry.Summary;
                return false;
            }

            var rev = ++_revision;
            var summary = entry.Summary with
            {
                State = NeedsYouState.Dismissed,
                ClaimedByUserId = actor,
                Revision = rev
            };

            _needsYou[requestId] = new NeedsYouStateEntry(summary, entry.Meta);

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, actor, null, "needs_you.dismiss", requestId.Value, "Dismissed", new AuthorityTerm(14), _timeProvider.GetUtcNow()));

            updated = summary;
            return true;
        }
    }

    public bool TryTriageFinding(
        FindingId findingId,
        FindingTriage triage,
        UserId actor,
        out SeededReviewFinding? updated)
    {
        lock (_gate)
        {
            updated = null;
            var index = _findings.FindIndex(f => f.FindingId == findingId);
            if (index < 0)
            {
                return false;
            }

            var rev = ++_revision;
            var next = _findings[index] with
            {
                Triage = triage,
                UpdatedAt = _timeProvider.GetUtcNow()
            };
            _findings[index] = next;

            for (var i = 0; i < _diffFiles.Count; i++)
            {
                var file = _diffFiles[i];
                var updatedFindings = file.Findings
                    .Select(f => f.FindingId == findingId ? next : f)
                    .ToArray();
                _diffFiles[i] = file with { Findings = updatedFindings };
            }

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, actor, null, "finding.triage", findingId.Value, triage.ToString(), new AuthorityTerm(14), _timeProvider.GetUtcNow()));

            updated = next;
            return true;
        }
    }

    public bool TryToggleSandboxSleep(SandboxId sandboxId, out SandboxSummaryProjection? updated)
    {
        lock (_gate)
        {
            updated = null;
            var index = _sandboxes.FindIndex(s => s.SandboxId == sandboxId);
            if (index < 0)
            {
                return false;
            }

            var nextState = _sandboxes[index].State == SandboxState.Running ? SandboxState.Sleeping : SandboxState.Running;
            return SetSandboxStateUnsafe(index, nextState, out updated);
        }
    }

    /// <summary>Sets a sandbox explicitly to <paramref name="targetState"/> (idempotent and lock-protected).</summary>
    public bool SetSandboxState(SandboxId sandboxId, SandboxState targetState) =>
        SetSandboxState(sandboxId, targetState, out _);

    /// <summary>Sets a sandbox explicitly to <paramref name="targetState"/> (idempotent and lock-protected).</summary>
    public bool SetSandboxState(SandboxId sandboxId, SandboxState targetState, out SandboxSummaryProjection? updated)
    {
        lock (_gate)
        {
            updated = null;
            var index = _sandboxes.FindIndex(s => s.SandboxId == sandboxId);
            if (index < 0)
            {
                return false;
            }

            return SetSandboxStateUnsafe(index, targetState, out updated);
        }
    }

    private bool SetSandboxStateUnsafe(int index, SandboxState targetState, out SandboxSummaryProjection updated)
    {
        var current = _sandboxes[index];
        if (current.State == targetState)
        {
            updated = current;
            return true;
        }

        var rev = ++_revision;
        var now = _timeProvider.GetUtcNow();
        var next = current with
        {
            State = targetState,
            Readiness = targetState == SandboxState.Running ? GuestReadinessStage.ExecutionReady : GuestReadinessStage.StateSynchronized,
            SleepScheduledAt = targetState == SandboxState.Sleeping ? now : null,
            UpdatedAt = now
        };
        _sandboxes[index] = next;

        AppendAuditUnsafe(new AuditEntryProjection(
            $"aud-{rev}", SeededIds.Workspace, SeededIds.UserMario, null, targetState == SandboxState.Sleeping ? "sandbox.sleep" : "sandbox.wake", current.SandboxId.Value, targetState.ToString(), new AuthorityTerm(14), now));

        updated = next;
        return true;
    }

    public SeededShareLinkMetadata CreateShareLink(
        ProjectId projectId,
        ThreadId threadId,
        string title,
        UserId createdBy,
        TimeSpan? ttl = null)
    {
        lock (_gate)
        {
            var rev = ++_revision;
            var now = _timeProvider.GetUtcNow();
            var id = new ShareSnapshotId($"shr-{rev}-{Guid.CreateVersion7().ToString("N")[..8]}");
            var expiresAt = ttl is { } duration ? now + duration : now.AddDays(7);
            var member = _members.FirstOrDefault(m => m.UserId == createdBy);
            var meta = new SeededShareLinkMetadata(
                id,
                title,
                projectId,
                threadId,
                $"hmac-{Sha256Digest.Compute(id.Value).Value[..6]}",
                $"/s/{id.Value}",
                member?.DisplayName ?? createdBy.Value,
                now,
                expiresAt,
                Revoked: false);

            _shareLinks.Add(meta);
            MessageBlockProjection[] blocks = [];
            if (_threads.TryGetValue(threadId, out var thread) && thread.ProjectId == projectId)
            {
                var nonAside = new List<MessageBlockProjection>(Math.Min(MaxMessagesPerThread, thread.Blocks.Count));
                for (int i = thread.Blocks.Count - 1; i >= 0 && nonAside.Count < MaxMessagesPerThread; i--)
                {
                    if (!thread.Blocks[i].IsAside)
                        nonAside.Add(thread.Blocks[i]);
                }

                nonAside.Reverse();
                blocks = [.. nonAside];
            }

            _shareSnapshots[id] = new ShareSnapshotProjection(
                id,
                SeededIds.Workspace,
                projectId,
                threadId,
                title,
                blocks,
                now,
                expiresAt,
                Revoked: false);
            _shareSnapshotOrder.Enqueue(id);

            // Enforce bounded share snapshot storage with FIFO eviction.
            while (_shareSnapshots.Count > MaxShareSnapshots && _shareSnapshotOrder.TryDequeue(out var oldestId))
            {
                _shareSnapshots.Remove(oldestId);
                int linkIndex = _shareLinks.FindIndex(s => s.SnapshotId == oldestId);
                if (linkIndex >= 0)
                    _shareLinks.RemoveAt(linkIndex);
            }

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, createdBy, null, "share.create", id.Value, "Issued", new AuthorityTerm(14), now));

            return meta;
        }
    }

    public bool RevokeShareLink(ShareSnapshotId snapshotId)
    {
        lock (_gate)
        {
            var index = _shareLinks.FindIndex(s => s.SnapshotId == snapshotId);
            if (index < 0)
            {
                return false;
            }

            var rev = ++_revision;
            _shareLinks[index] = _shareLinks[index] with { Revoked = true };
            if (_shareSnapshots.TryGetValue(snapshotId, out var snapshot))
            {
                _shareSnapshots[snapshotId] = snapshot with { Revoked = true };
            }

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, SeededIds.UserMario, null, "share.revoke", snapshotId.Value, "Revoked", new AuthorityTerm(14), _timeProvider.GetUtcNow()));

            return true;
        }
    }

    public string SetDefaultTheme(string theme)
    {
        var normalized = string.Equals(theme, "light", StringComparison.OrdinalIgnoreCase) ? "light" : "oled";
        lock (_gate)
        {
            _defaultTheme = normalized;
            _revision++;
            return _defaultTheme;
        }
    }

    public bool ReconcileTile(string tileKey, out RecoverabilityTileProjection? updated) =>
        ReconcileRecoverability(tileKey, out updated);

    /// <summary>
    /// Reconciles uncertain external effects. When <paramref name="tileKey"/> is null or empty, reconciles ONLY
    /// <c>uncertain-effects</c>; never overwrites backups, deletion eligibility, or other non-reconcilable tiles.
    /// </summary>
    public bool ReconcileRecoverability(string? tileKey, out RecoverabilityTileProjection? updated)
    {
        lock (_gate)
        {
            updated = null;
            string effectiveKey = string.IsNullOrWhiteSpace(tileKey) ? UncertainEffectsTileKey : tileKey.Trim();
            if (!string.Equals(effectiveKey, UncertainEffectsTileKey, StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            var index = _recoverabilityTiles.FindIndex(t => string.Equals(t.Key, effectiveKey, StringComparison.OrdinalIgnoreCase));
            if (index < 0)
            {
                return false;
            }

            var rev = ++_revision;
            var current = _recoverabilityTiles[index];
            var next = current with
            {
                Value = "0 unknown",
                Detail = "All external effects reconciled against GitHub and Agent 37 receipts.",
                Health = TileHealth.Healthy,
                ActionLabel = null,
                ActionEndpoint = null,
                UpdatedAt = _timeProvider.GetUtcNow()
            };
            _recoverabilityTiles[index] = next;

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, SeededIds.UserMario, "ledger-reconciler", "effects.reconcile", effectiveKey, "Reconciled", new AuthorityTerm(14), _timeProvider.GetUtcNow()));

            updated = next;
            return true;
        }
    }

    private void AppendAuditUnsafe(AuditEntryProjection entry)
    {
        _auditEntries.Add(entry);
        if (_auditEntries.Count > MaxAuditEntries)
            _auditEntries.RemoveRange(0, _auditEntries.Count - MaxAuditEntries);
    }

    private static string Truncate(string value, int maxLength) =>
        value.Length <= maxLength ? value : value[..maxLength] + "...";
}
