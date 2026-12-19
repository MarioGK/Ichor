using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Git.Worktrees;
using Noe.Primitives;
using static Noe.Compaction.Claude.TranscriptFailure;

namespace Noe.Compaction.Claude;

public sealed record ClaudeStagedCopy(ClaudeAdoptionIntent Intent, ClaudeTail Tail);

/// <summary>Transcript operations only. The provider runs /compact on the returned fork
/// and owns process shutdown. A failed result must never be adopted.</summary>
public sealed partial class ClaudeCompactionBridge
{
    private static readonly UTF8Encoding Utf8 = new(false, true);
    private static readonly TimeSpan ExitTimeout = TimeSpan.FromSeconds(10);
    private readonly HashSet<string> _versions;
    private readonly Func<Guid> _generate;
    private readonly string _title;
    private readonly SessionFiles _files;
    private readonly IClaudeAdoptionStore _store;

    public ClaudeCompactionBridge(string sessionRoot, IEnumerable<string>? verifiedCliVersions = null,
        Func<Guid>? generateUuid = null, IClaudeAdoptionStore? store = null,
        string title = "Noe (background compaction)", DirectorySync? sync = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(title);
        _title = title;
        _versions = new(verifiedCliVersions ?? [], StringComparer.Ordinal);
        _generate = generateUuid ?? Guid.NewGuid;
        _files = new(sessionRoot, sync);
        _store = store ?? new JsonClaudeAdoptionStore(_files);
    }

    private static FallbackReason? Failure(Exception e) => e switch
    {
        TranscriptFailure failure => failure.Reason,
        JsonException or InvalidOperationException or FormatException or ArgumentException or OverflowException
            => FallbackReason.InvalidTranscript,
        IOException or UnauthorizedAccessException => FallbackReason.StorageFailure,
        _ => null
    };

    private static ClaudeResult<T> Try<T>(Func<T> action)
    {
        try { return new(action(), FallbackReason.None); }
        catch (Exception e) when (Failure(e) is { } reason) { return new(default, reason); }
    }

    private void VerifyVersion(string version) =>
        Require(!string.IsNullOrWhiteSpace(version) && _versions.Contains(version), FallbackReason.UnverifiedCliVersion);

    public ClaudeResult<Guid?> FindCutPoint(string cliVersion, Guid sourceSessionId, string jsonl) => Try<Guid?>(() =>
    {
        VerifyVersion(cliVersion);
        return new ClaudeTranscript(jsonl, sourceSessionId, _versions).CutPoint().Id;
    });

    // This pure transform can also check SDK captures. The native fork below detaches
    // in memory before any transcript bytes are published.
    public ClaudeResult<string> DetachBackgroundTasks(string cliVersion, Guid sourceSessionId, Guid copySessionId,
        Guid cut, string jsonl) => Try(() =>
    {
        VerifyVersion(cliVersion);
        var copy = new ClaudeTranscript(jsonl, copySessionId, _versions);
        copy.RequireUnused(sourceSessionId, cut, _title, cleanup: false, requireSummary: false);
        StringBuilder? sb = null;
        int copied = 0;
        foreach (var row in copy.Rows)
        {
            if (row.Type != "user" || row.ForkedFromSessionId != sourceSessionId || !row.HasBackgroundTaskId)
                continue;
            var data = copy.ParseRowObject(row);
            if (!ClaudeTranscript.Detach(data, sourceSessionId))
                continue;
            sb ??= new StringBuilder(jsonl.Length);
            sb.Append(jsonl, copied, row.RawStart - copied);
            sb.Append(data.ToJsonString());
            copied = row.RawStart + row.RawLength;
        }
        if (sb is null)
            return jsonl;
        sb.Append(jsonl, copied, jsonl.Length - copied);
        return sb.ToString();
    });

    public ClaudeResult<ClaudeFork> Prepare(string cliVersion, ThreadId threadId, OwnerEpoch ownerEpoch,
        Guid sourceSessionId, Guid? copySessionId = null) => Try(() =>
    {
        VerifyVersion(cliVersion);
        var id = copySessionId ?? Guid.NewGuid();
        Require(id != Guid.Empty && id != sourceSessionId && threadId != default && ownerEpoch != default);
        var sourcePath = ResolveSource(threadId, sourceSessionId);
        var copyPath = _files.Transcript(id);
        Require(_store.Load(id) == null && !File.Exists(_files.Ledger(id)), FallbackReason.AdoptionConflict);
        foreach (var path in new[] { copyPath, _files.Spliced(id), _files.Intent(id) })
            Require(!File.Exists(path) && !File.Exists(_files.Check(SessionFiles.Temporary(path))),
                FallbackReason.AdoptionConflict);

        var bytes = File.ReadAllBytes(sourcePath);
        var source = new ClaudeTranscript(bytes, sourceSessionId, _versions);
        var cut = source.CutPoint();
        var rows = source.Rechain(source.ForkRows(cut), sourceSessionId, id, _generate);
        var forkBytes = Render(rows.Append(new JsonObject
        {
            ["type"] = "custom-title", ["customTitle"] = _title, ["sessionId"] = id.ToString()
        }));
        var fork = new ClaudeFork(id, sourceSessionId, threadId, ownerEpoch, cliVersion, cut.Id, sourcePath,
            copyPath, bytes.Length, Sha256Digest.Compute(bytes), forkBytes.Length, Sha256Digest.Compute(forkBytes));
        _files.Publish(_files.Ledger(id), SessionFiles.Json(fork));
        using var handle = _files.LockFork(id, out var recorded);
        Require(recorded == fork, FallbackReason.AdoptionConflict);
        _files.Publish(copyPath, forkBytes, () =>
            Require(_files.Matches(sourcePath, fork.SourceDigest), FallbackReason.FileChanged));
        return fork;
    });

    // The CLI working copy and the adopted transcript have the same native ID.
    // A subsequent compaction must start from the adopted file, which includes the tail.
    private string ResolveSource(ThreadId threadId, Guid id)
    {
        if (_store.Load(id) is { } prior)
        {
            Require(prior.IntentId == id && prior.ThreadId == threadId && prior.State == ClaudeAdoptionState.Completed &&
                prior.SplicedPath == _files.Spliced(id), FallbackReason.AdoptionConflict);
            return prior.SplicedPath;
        }
        Require(!File.Exists(_files.Spliced(id)) && !File.Exists(_files.Ledger(id)), FallbackReason.AdoptionConflict);
        return _files.Transcript(id);
    }

    private static byte[] Render(IEnumerable<JsonObject> rows)
    {
        var text = new StringBuilder();
        foreach (var row in rows)
            text.Append(row.ToJsonString()).Append('\n');
        return Utf8.GetBytes(text.ToString());
    }

    private ClaudeTranscript ReadCopy(ClaudeFork fork, byte[] bytes, bool cleanup = false)
    {
        var copy = new ClaudeTranscript(bytes, fork.CopySessionId, _versions);
        copy.RequireUnused(fork.SourceSessionId, fork.CutPoint, _title, cleanup, requireSummary: !cleanup);
        // Our fork writer never emits sidechains. A later sidechain is unconfirmed work.
        Require(!copy.Rows.Any(r => r.Sidechain) && bytes.Length >= fork.ForkLength &&
            Sha256Digest.Compute(bytes.AsSpan(0, fork.ForkLength)) == fork.ForkDigest,
            FallbackReason.NotAnUnusedCompaction);
        return copy;
    }

    private ClaudeTranscript ReadSource(ClaudeFork fork, byte[] bytes, bool live)
    {
        // Only append-only growth may occur between the fork and the settled read.
        Require(bytes.Length >= fork.SourceLength && Sha256Digest.Compute(bytes.AsSpan(0, fork.SourceLength)) == fork.SourceDigest,
            FallbackReason.FileChanged);
        return new ClaudeTranscript(bytes, fork.SourceSessionId, _versions, live);
    }

    public ClaudeResult<ClaudeTail> Preview(Guid copySessionId) => Try(() =>
    {
        using var handle = _files.LockFork(copySessionId, out var fork);
        VerifyVersion(fork.CliVersion);
        var copy = ReadCopy(fork, File.ReadAllBytes(fork.CopyPath));
        var source = ReadSource(fork, File.ReadAllBytes(fork.SourcePath), live: true);
        return source.Tail(fork.CutPoint, null, copy).Plan;
    });

    public async Task<ClaudeResult<ClaudeStagedCopy>> StageAsync(Guid copySessionId, Guid settledCursor,
        Func<Guid, CancellationToken, Task<bool>> closeAndConfirmExit, CancellationToken cancellationToken = default)
    {
        try
        {
            using var handle = _files.LockFork(copySessionId, out var fork);
            VerifyVersion(fork.CliVersion);
            Require(_store.Load(copySessionId) == null && !File.Exists(_files.Spliced(copySessionId)),
                FallbackReason.AdoptionConflict);
            await ConfirmExit(copySessionId);
            var copyBytes = File.ReadAllBytes(_files.Check(fork.CopyPath));
            var copy = ReadCopy(fork, copyBytes);
            var live = ReadSource(fork, File.ReadAllBytes(_files.Check(fork.SourcePath)), live: true);
            live.Tail(fork.CutPoint, null, copy);

            await ConfirmExit(fork.SourceSessionId);
            var sourceBytes = File.ReadAllBytes(_files.Check(fork.SourcePath));
            var source = ReadSource(fork, sourceBytes, live: false);
            var (plan, rows) = source.Tail(fork.CutPoint, settledCursor, copy);
            var rendered = Render(source.Rechain(rows, fork.SourceSessionId, copySessionId, _generate, copy));
            byte[] staged = [.. copyBytes, .. (copyBytes[^1] == '\n' ? Array.Empty<byte>() : "\n"u8.ToArray()), .. rendered];
            var intent = new ClaudeAdoptionIntent(copySessionId, fork.ThreadId, fork.OwnerEpoch, fork.SourcePath,
                fork.CopyPath, _files.Spliced(copySessionId), settledCursor, Sha256Digest.Compute(sourceBytes),
                Sha256Digest.Compute(copyBytes), Sha256Digest.Compute(staged), ClaudeAdoptionState.Prepared, staged.Length);

            cancellationToken.ThrowIfCancellationRequested();
            _store.Save(intent);
            _files.Publish(intent.SplicedPath, staged, () =>
            {
                cancellationToken.ThrowIfCancellationRequested();
                Require(_files.Matches(fork.SourcePath, intent.SourceDigest) && _files.Matches(fork.CopyPath, intent.CopyDigest),
                    FallbackReason.FileChanged);
            });
            intent = Advance(intent, ClaudeAdoptionState.Spliced);
            return new(new(intent, plan), FallbackReason.None);
        }
        catch (Exception e) when (Failure(e) is { } reason) { return new(null, reason); }

        async Task ConfirmExit(Guid session)
        {
            cancellationToken.ThrowIfCancellationRequested();
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeout.CancelAfter(ExitTimeout);
            try
            {
                var exited = await closeAndConfirmExit(session, timeout.Token).WaitAsync(timeout.Token);
                Require(exited && !timeout.IsCancellationRequested, FallbackReason.WriterNotExited);
            }
            catch (Exception e) when (!cancellationToken.IsCancellationRequested && e is OperationCanceledException or TimeoutException)
            {
                throw new TranscriptFailure(FallbackReason.WriterNotExited);
            }
        }
    }

    private ClaudeAdoptionIntent Advance(ClaudeAdoptionIntent intent, ClaudeAdoptionState next)
    {
        var advanced = intent with { State = next };
        _store.Save(advanced);
        return advanced;
    }
}
