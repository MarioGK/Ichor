using Noe.Primitives;
using static Noe.Compaction.Claude.ClaudeRecoveryDecision;
using static Noe.Compaction.Claude.ClaudeAdoptionState;
using static Noe.Compaction.Claude.TranscriptFailure;

namespace Noe.Compaction.Claude;

public sealed partial class ClaudeCompactionBridge
{
    public IEnumerable<Guid> RecordedForks() => _files.ForkIds();

    /// <summary>Used both to commit a staged splice and to recover on restart. The "copy"
    /// pointer in F05 denotes the staged transcript, never the CLI's working file.
    /// Call for abandoned forks only after excluding live preparations.</summary>
    public ClaudeRecoveryDecision Recover(Guid intentId, IClaudeSessionPointers pointers)
    {
        try
        {
            var intent = _store.Load(intentId);
            if (!File.Exists(_files.Ledger(intentId)))
                return intent == null ? Keep : NeedsYouBlockNativeCompact;

            using var handle = _files.LockFork(intentId, out var fork);
            VerifyVersion(fork.CliVersion);
            intent = _store.Load(intentId);
            var pointer = pointers.Read(fork.ThreadId, fork.OwnerEpoch);
            if (intent == null)
            {
                if (pointer != fork.SourcePath || File.Exists(_files.Spliced(intentId)))
                    return Keep;
                CleanTemps(fork, pointers);
                return ScavengeFork(fork, pointers) ? Scavenge : Keep;
            }
            Require(intent.IntentId == intentId && intent.ThreadId == fork.ThreadId &&
                intent.OwnerEpoch == fork.OwnerEpoch && intent.SourcePath == fork.SourcePath &&
                intent.CopyPath == fork.CopyPath && intent.SplicedPath == _files.Spliced(intentId) &&
                intent.SettledCursor != Guid.Empty, FallbackReason.AdoptionConflict);

            if (intent.State == Completed)
            {
                if (pointer != intent.SplicedPath) return Keep;
                if (!_files.MatchesCommittedSplice(intent)) return NeedsYouBlockNativeCompact;
                // Completed may be visible after a rename whose directory sync failed.
                _files.SyncDirectory();
                return MarkAdopted;
            }
            if (pointer != intent.SourcePath && pointer != intent.SplicedPath)
                return NeedsYouBlockNativeCompact;

            CleanTemps(fork, pointers);
            bool staged = _files.Matches(intent.SplicedPath, intent.SplicedDigest);
            bool atSource = pointer == intent.SourcePath;
            if (atSource)
            {
                if (intent.State == PointerSwapped)
                    return NeedsYouBlockNativeCompact;
                bool copyMatches = staged && _files.Matches(intent.CopyPath, intent.CopyDigest);
                if (intent.State == Aborted || !copyMatches || !_files.Matches(intent.SourcePath, intent.SourceDigest))
                {
                    if (intent.State != Aborted)
                        Advance(intent, Aborted);
                    if (staged && pointers.IsUnused(intent.SplicedPath) &&
                        _files.Matches(intent.SplicedPath, intent.SplicedDigest))
                        File.Delete(_files.Check(intent.SplicedPath));
                    ScavengeFork(fork, pointers);
                    return copyMatches ? RollBackAndScavengeCopy : RollBackAndScavengeCopyIfUnused;
                }
            }
            else if (!staged || intent.State == Aborted)
                return NeedsYouBlockNativeCompact;

            // A crash after rename can leave Prepared with an already durable staged file.
            if (intent.State == Prepared)
                intent = Advance(intent, Spliced);
            // A previous attempt may have renamed the splice or intent and failed
            // its directory sync. Complete that barrier before the durable swap.
            if (atSource) _files.SyncDirectory();
            if (atSource && (!pointers.IsUnused(intent.SplicedPath) || !pointers.IsUnused(intent.CopyPath) ||
                !_files.Matches(intent.SourcePath, intent.SourceDigest) || !_files.Matches(intent.CopyPath, intent.CopyDigest) ||
                !_files.Matches(intent.SplicedPath, intent.SplicedDigest) ||
                !pointers.TrySwap(intent.ThreadId, intent.OwnerEpoch, intent.SourcePath, intent.SplicedPath)))
                return NeedsYouBlockNativeCompact;

            if (pointers.Read(intent.ThreadId, intent.OwnerEpoch) != intent.SplicedPath ||
                !_files.Matches(intent.SplicedPath, intent.SplicedDigest))
                return NeedsYouBlockNativeCompact;
            if (intent.State == Spliced)
                intent = Advance(intent, PointerSwapped);
            Advance(intent, Completed);
            // Retirement of the source belongs to the thread owner. Never unlink it here.
            return atSource ? RollForward : MarkAdopted;
        }
        catch (Exception e) when (Failure(e) != null)
        {
            return NeedsYouBlockNativeCompact;
        }
    }

    private void CleanTemps(ClaudeFork fork, IClaudeSessionPointers pointers)
    {
        foreach (var path in new[] { fork.CopyPath, _files.Spliced(fork.CopySessionId), _files.Intent(fork.CopySessionId) })
        {
            var temp = _files.Check(SessionFiles.Temporary(path));
            if (File.Exists(temp) && pointers.IsUnused(temp))
                File.Delete(_files.Check(temp));
        }
    }

    private bool ScavengeFork(ClaudeFork fork, IClaudeSessionPointers pointers)
    {
        if (!File.Exists(fork.CopyPath) || !pointers.IsUnused(fork.CopyPath))
            return false;
        var bytes = File.ReadAllBytes(_files.Check(fork.CopyPath));
        if (!Try(() => ReadCopy(fork, bytes, cleanup: true)).IsSuccess ||
            pointers.Read(fork.ThreadId, fork.OwnerEpoch) != fork.SourcePath ||
            !_files.Matches(fork.CopyPath, Sha256Digest.Compute(bytes)))
            return false;
        File.Delete(_files.Check(fork.CopyPath));
        return true;
    }
}
