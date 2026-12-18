using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Git.Transfer;

public sealed record GitTransferOptions(TransferId TransferId, ThreadId ThreadId,
    JournalGeneration JournalGeneration, OwnerEpoch OwnerEpoch)
{
    public bool SelfContained { get; init; }
    public bool IncludeIgnored { get; init; }
    public IReadOnlyList<string> DestinationBaseCommits { get; init; } = [];
    /// <summary>When locally accessible, verify the incremental bundle here and fall back before publication.</summary>
    public string? DestinationRepository { get; init; }
    public TarLimits Limits { get; init; } = new();
}

public sealed record GitTransferHead(string? RefName, string? Commit);
public sealed record GitTransferRef(string Name, string ObjectId);
public sealed record GitTransferTree(string ObjectId, Sha256Digest Sha256);
public sealed record GitTransferSubmodule(string Path, string Commit, string? Url, string? CheckedOutCommit, bool Dirty);
public sealed record GitTransferCheckpointGap(string Path, string Reason);

public sealed record GitTransferManifest(int SchemaVersion, TransferId TransferId, ThreadId ThreadId,
    JournalGeneration JournalGeneration, OwnerEpoch OwnerEpoch, string ObjectFormat, GitTransferHead Head,
    GitTransferTree Index, GitTransferTree Worktree, GitTransferRef[] Refs, string[] Prerequisites,
    string[] ShallowBoundaries, GitTransferSubmodule[] Submodules, GitTransferCheckpointGap[] CheckpointGaps,
    string[] UntrackedPaths, bool IncludeIgnored, Sha256Digest BundleSha256, Sha256Digest UntrackedSha256);

public sealed record GitTransferPackage(GitTransferManifest Manifest, Sha256Digest ManifestSha256)
{
    internal const int Schema = 1;
    internal const string Bundle = "repository.bundle";
    internal const string Tar = "untracked.tar";
    internal const string Metadata = "manifest.json";
    internal const string Receipt = "manifest.sha256";
    internal const int MaxMetadataBytes = 16 * 1024 * 1024;
    internal static readonly JsonSerializerOptions Json = new(NoeJsonConventions.Options)
    {
        RespectNullableAnnotations = true,
        RespectRequiredConstructorParameters = true,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
    };

    internal static async Task<Sha256Digest> HashAsync(string file, CancellationToken token)
    {
        await using var stream = File.OpenRead(file);
        return new(Convert.ToHexStringLower(await SHA256.HashDataAsync(stream, token)));
    }
}

public sealed record GitImportResult(GitTransferPackage Package, string WorktreePath, IReadOnlyList<string> ConflictRefs);

public enum GitTransferError { MissingPrerequisites, DirtyDestination, ObjectFormatMismatch }

public sealed class GitTransferException(GitTransferError error, string message) : IOException(message)
{
    public GitTransferError Error { get; } = error;
}
