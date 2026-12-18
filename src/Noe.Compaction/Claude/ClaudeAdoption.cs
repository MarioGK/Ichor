using System.Text.Json;
using Noe.Git.Worktrees;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using static Noe.Compaction.Claude.TranscriptFailure;

namespace Noe.Compaction.Claude;

public enum ClaudeAdoptionState { Prepared, Spliced, PointerSwapped, Completed, Aborted }

public enum ClaudeRecoveryDecision
{
    RollForward,
    RollBackAndScavengeCopy,
    RollBackAndScavengeCopyIfUnused,
    MarkAdopted,
    NeedsYouBlockNativeCompact,
    Scavenge,
    Keep
}

// The fresh copy session UUID also identifies the single adoption attempt for this fork.
public sealed record ClaudeFork(
    Guid CopySessionId, Guid SourceSessionId, ThreadId ThreadId, OwnerEpoch OwnerEpoch,
    string CliVersion, Guid CutPoint, string SourcePath, string CopyPath,
    int SourceLength, Sha256Digest SourceDigest, int ForkLength, Sha256Digest ForkDigest);

public sealed record ClaudeAdoptionIntent(
    Guid IntentId, ThreadId ThreadId, OwnerEpoch OwnerEpoch, string SourcePath, string CopyPath,
    string SplicedPath, Guid SettledCursor, Sha256Digest SourceDigest, Sha256Digest CopyDigest,
    Sha256Digest SplicedDigest, ClaudeAdoptionState State, int? SplicedLength = null);

public interface IClaudeAdoptionStore
{
    ClaudeAdoptionIntent? Load(Guid intentId);
    void Save(ClaudeAdoptionIntent intent);
}

/// <summary>Caller holds the thread's adoption lease. Reads and durable compare/exchange
/// must be fenced by the owner epoch. IsUnused must exclude all writers and sessions.</summary>
public interface IClaudeSessionPointers
{
    string? Read(ThreadId threadId, OwnerEpoch ownerEpoch);
    bool TrySwap(ThreadId threadId, OwnerEpoch ownerEpoch, string expectedPath, string newPath);
    bool IsUnused(string path);
}

public sealed class JsonClaudeAdoptionStore : IClaudeAdoptionStore
{
    private readonly SessionFiles _files;

    public JsonClaudeAdoptionStore(string sessionRoot) : this(new SessionFiles(sessionRoot)) { }
    internal JsonClaudeAdoptionStore(SessionFiles files) => _files = files;

    public ClaudeAdoptionIntent? Load(Guid intentId)
    {
        try
        {
            var intent = SessionFiles.ReadJson<ClaudeAdoptionIntent>(_files.Intent(intentId));
            Require(intent.IntentId == intentId, FallbackReason.AdoptionConflict);
            return intent;
        }
        catch (FileNotFoundException) { return null; }
    }

    // The bridge serializes transitions under the fork ledger's exclusive handle.
    public void Save(ClaudeAdoptionIntent intent)
    {
        var previous = Load(intent.IntentId);
        Require((previous == null || previous with { State = intent.State } == intent) &&
            (previous?.State, intent.State) is
                (null, ClaudeAdoptionState.Prepared) or
                (ClaudeAdoptionState.Prepared, ClaudeAdoptionState.Spliced or ClaudeAdoptionState.Aborted) or
                (ClaudeAdoptionState.Spliced, ClaudeAdoptionState.PointerSwapped or ClaudeAdoptionState.Aborted) or
                (ClaudeAdoptionState.PointerSwapped, ClaudeAdoptionState.Completed),
            FallbackReason.AdoptionConflict);
        _files.Publish(_files.Intent(intent.IntentId), SessionFiles.Json(intent), replace: previous != null);
    }
}

internal sealed class SessionFiles
{
    private readonly string _root;
    private readonly DirectorySync _sync;
    private static readonly JsonSerializerOptions JsonOptions = new(NoeJsonConventions.Options)
    {
        RespectRequiredConstructorParameters = true,
        RespectNullableAnnotations = true
    };

    public SessionFiles(string root, DirectorySync? sync = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(root);
        Require(!root.Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar]).Contains(".."),
            FallbackReason.UnsafePath);
        _root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        _sync = sync ?? DirectorySync.Default;
        CheckRoot();
    }

    public void SyncDirectory() => _sync.SyncDirectory(_root);

    private void CheckRoot()
    {
        for (var dir = new DirectoryInfo(_root); dir != null; dir = dir.Parent)
            Require(dir.Exists && !dir.Attributes.HasFlag(FileAttributes.ReparsePoint), FallbackReason.UnsafePath);
    }

    // Only generated, single-component names under the configured root are addressable.
    // Never follow paths from a serialized intent or a caller's cleanup request.
    public string Transcript(Guid id) => Check(Path.Combine(_root, $"{id:D}.jsonl"));
    public string Spliced(Guid id) => Check(Path.Combine(_root, $".noe-{id:D}.spliced.jsonl"));
    public string Intent(Guid id) => Check(Path.Combine(_root, $".noe-{id:D}.adoption.json"));
    public string Ledger(Guid id) => Check(Path.Combine(_root, $".noe-{id:D}.fork.json"));

    public IEnumerable<Guid> ForkIds()
    {
        CheckRoot();
        const string prefix = ".noe-";
        const string suffix = ".fork.json";
        foreach (string path in Directory.EnumerateFiles(_root, prefix + "*" + suffix))
        {
            var name = Path.GetFileName(path);
            if (name.Length > prefix.Length + suffix.Length &&
                Guid.TryParseExact(name.AsSpan(prefix.Length..^suffix.Length), "D", out var id) &&
                Ledger(id) == path)
                yield return id;
        }
    }

    public string Check(string path)
    {
        CheckRoot();
        Require(Path.GetDirectoryName(path) == _root && Path.GetFullPath(path) == path &&
            new FileInfo(path).LinkTarget == null && !Directory.Exists(path), FallbackReason.UnsafePath);
        return path;
    }

    public static T ReadJson<T>(string path) where T : class =>
        JsonSerializer.Deserialize<T>(File.ReadAllBytes(path), JsonOptions) ?? throw new JsonException();

    public static byte[] Json<T>(T value) => JsonSerializer.SerializeToUtf8Bytes(value, JsonOptions);

    public FileStream LockFork(Guid id, out ClaudeFork fork)
    {
        var handle = new FileStream(Ledger(id), FileMode.Open, FileAccess.ReadWrite, FileShare.None);
        try
        {
            fork = JsonSerializer.Deserialize<ClaudeFork>(handle, JsonOptions) ?? throw new JsonException();
            Require(fork.CopySessionId == id && id != fork.SourceSessionId && fork.SourceSessionId != Guid.Empty &&
                (fork.SourcePath == Transcript(fork.SourceSessionId) || fork.SourcePath == Spliced(fork.SourceSessionId)) &&
                fork.CopyPath == Transcript(id) && fork.ThreadId != default && fork.OwnerEpoch != default &&
                fork.SourceLength > 0 && fork.ForkLength > 0, FallbackReason.UnsafePath);
            return handle;
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    public static string Temporary(string path) => path + ".noe.tmp";

    public void Publish(string path, byte[] bytes, Action? beforeMove = null, bool replace = false)
    {
        var temp = Check(Temporary(path));
        bool created = false;
        try
        {
            using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                created = true;
                output.Write(bytes);
                output.Flush(flushToDisk: true);
            }
            beforeMove?.Invoke();
            Check(path);
            Require(replace || !File.Exists(path), FallbackReason.FileChanged);
            File.Move(Check(temp), path, overwrite: true);
            created = false;
            SyncDirectory();
        }
        finally
        {
            if (created)
                File.Delete(Check(temp));
        }
    }

    // Completed transcripts can grow. Older intents only recorded the whole-file digest.
    public bool MatchesCommittedSplice(ClaudeAdoptionIntent intent)
    {
        if (intent.SplicedLength is not { } length) return Matches(intent.SplicedPath, intent.SplicedDigest);
        using var file = File.OpenRead(Check(intent.SplicedPath));
        if (length <= 0 || file.Length < length) return false;
        var prefix = new byte[length];
        file.ReadExactly(prefix);
        return Sha256Digest.Compute(prefix) == intent.SplicedDigest;
    }

    public bool Matches(string path, Sha256Digest digest)
    {
        try { return Sha256Digest.Compute(File.ReadAllBytes(Check(path))) == digest; }
        catch (FileNotFoundException) { return false; }
    }
}
