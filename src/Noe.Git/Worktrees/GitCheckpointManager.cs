using System.Buffers;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Noe.Git.Evidence;
using Noe.Git.Guards;
using Noe.Git.Runner;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Git.Worktrees;

/// <summary>
/// Captures the full worktree (tracked changes and untracked files, less checkpoint gaps) as immutable commits
/// under <c>refs/noe/checkpoints/&lt;thread&gt;/&lt;seq&gt;</c>, and rolls a worktree back to one. Capture builds the
/// tree in a private index, so the caller's index and <c>HEAD</c> are never touched.
/// </summary>
public sealed class GitCheckpointManager
{
    public const string RefRoot = "refs/noe/checkpoints/";
    private const string SafeSegmentChars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
    private const int MaxAllocationAttempts = 8;

    private readonly GitProcessRunner _runner;
    private readonly WorktreeMutationLeaseManager _leases;
    private readonly ICheckpointStore _store;
    private readonly TimeProvider _time;
    private readonly CheckpointGapScanner _scanner;
    private readonly CloneLockRegistry _threadLocks = new();

    public GitCheckpointManager(GitProcessRunner runner, WorktreeMutationLeaseManager leases,
        ICheckpointStore? store = null, TimeProvider? timeProvider = null)
    {
        _runner = runner;
        _leases = leases;
        _store = store ?? new InMemoryCheckpointStore();
        _time = timeProvider ?? TimeProvider.System;
        _scanner = new CheckpointGapScanner(runner);
    }

    public static string GetRefPrefix(ThreadId threadId) => RefRoot + EncodeSegment(threadId.Value) + "/";

    public static string GetRefName(ThreadId threadId, long sequence)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(sequence, 1);
        return GetRefPrefix(threadId) + sequence.ToString(CultureInfo.InvariantCulture);
    }

    public async Task<GitCheckpoint> CreateAsync(CheckpointRequest request, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        var reason = RequireReason(request.Reason);
        var repo = await OpenAsync(request.WorktreePath, cancellationToken);
        await using var held = await LockThreadAsync(repo, request.ThreadId, cancellationToken);
        return await CreateCoreAsync(repo, request.ThreadId, request.RunId, reason,
            request.ParentOnPreviousCheckpoint, cancellationToken);
    }

    /// <summary>The thread's checkpoints in sequence order, read from the refs.</summary>
    public async Task<IReadOnlyList<GitCheckpoint>> ListAsync(string worktreePath, ThreadId threadId,
        CancellationToken cancellationToken = default)
    {
        var repo = await OpenAsync(worktreePath, cancellationToken);
        return await ListCoreAsync(repo, threadId, cancellationToken);
    }

    /// <summary>
    /// Restores the worktree's files to a checkpoint. Requires a live write lease on the worktree. Files the
    /// checkpoint does not hold are deleted, except ignored files, current checkpoint gaps and
    /// <see cref="CheckpointRollbackRequest.PreservePaths"/>. The index and <c>HEAD</c> are left as they are.
    /// </summary>
    public async Task<CheckpointRollbackResult> RollbackAsync(CheckpointRollbackRequest request,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(request.Checkpoint);
        ArgumentNullException.ThrowIfNull(request.Lease);
        var checkpoint = request.Checkpoint;
        RequireCheckpointRef(checkpoint.RefName, nameof(request));
        GitArgGuard.RequireObjectId(checkpoint.CommitSha, nameof(request));
        var preserve = request.PreservePaths.Select(RequireRelativePath).ToArray();

        var repo = await OpenAsync(request.WorktreePath, cancellationToken);
        if (checkpoint.RepositoryKey != repo.CommonDir)
            throw new ArgumentException("The checkpoint belongs to a different repository.", nameof(request));
        await _leases.RequireValidLeaseAsync(request.Lease, repo.Root, LeaseMode.Write, cancellationToken);
        await using var held = await LockThreadAsync(repo, checkpoint.ThreadId, cancellationToken);

        var current = await _runner.RunAsync(repo.Root, ["rev-parse", "--verify", "--quiet", "--end-of-options",
            checkpoint.RefName], cancellationToken: cancellationToken);
        if (current.ExitCode != 0 || current.Stdout.Trim() != checkpoint.CommitSha)
            throw new InvalidOperationException($"The checkpoint {checkpoint.RefName} was moved or deleted.");
        var treeResult = await _runner.RunAsync(repo.Root, ["rev-parse", "--verify", "--end-of-options",
            checkpoint.CommitSha + "^{tree}"], cancellationToken: cancellationToken);
        var tree = treeResult.RequireOutput().Trim();
        GitArgGuard.RequireObjectId(tree, nameof(request));

        GitCheckpoint? safety = null;
        if (request.CreateSafetyCheckpoint)
            safety = await CreateCoreAsync(repo, checkpoint.ThreadId, request.RunId ?? request.Lease.RunId,
                $"pre-rollback to {checkpoint.RefName}", parentOnPrevious: true, cancellationToken);

        var scan = await _scanner.ScanAsync(repo.Root, cancellationToken);
        var excluded = scan.Gaps.Concat(checkpoint.Gaps).Select(g => g.Path).Concat(preserve)
            .Distinct(StringComparer.Ordinal).ToArray();
        // Fence again right before the worktree changes: a takeover may have happened meanwhile.
        await _leases.RequireValidLeaseAsync(request.Lease, repo.Root, LeaseMode.Write, cancellationToken);

        using (var index = new CheckpointIndex())
        {
            (await index.RunAsync(_runner, repo.Root, ["read-tree", tree], cancellationToken)).RequireOutput();
            // Use the same literal exclusions for cleanup and checkout. A gap today can be
            // a regular file in the checkpoint index, including a file above a preserved path.
            var listing = (await index.RunAsync(_runner, repo.Root,
                ["ls-files", "-z", "--", ":/", .. excluded.Select(Exclude)], cancellationToken)).RequireOutput();
            if (listing.Contains('\ufffd')) throw new InvalidDataException("Ambiguous UTF-8 in checkpoint paths.");
            var ancestors = new HashSet<string>(StringComparer.Ordinal);
            foreach (var path in excluded)
                for (var slash = path.IndexOf('/'); slash >= 0; slash = path.IndexOf('/', slash + 1))
                    ancestors.Add(path[..slash]);

            // Relative to the checkpoint index, anything it does not hold is untracked; clean removes it.
            (await index.RunAsync(_runner, repo.Root, ["clean", "-f", "-d", "-q", "--", ":/", .. excluded.Select(Exclude)],
                cancellationToken)).RequireOutput();
            foreach (var paths in listing.Split('\0', StringSplitOptions.RemoveEmptyEntries)
                .Where(path => !ancestors.Contains(path)).Chunk(128))
                (await index.RunAsync(_runner, repo.Root, ["checkout-index", "-f", "--", .. paths],
                    cancellationToken)).RequireOutput();
        }

        var head = await ResolveHeadAsync(repo.Root, cancellationToken);
        var result = await WriteWorktreeTreeAsync(repo, head, excluded, cancellationToken);
        return new(checkpoint, safety, result, result == tree, checkpoint.Gaps);
    }

    /// <summary>Deletes a checkpoint ref only if it still points at <paramref name="expectedCommitSha"/>.</summary>
    public async Task<bool> DeleteAsync(string worktreePath, string refName, string expectedCommitSha,
        CancellationToken cancellationToken = default)
    {
        RequireCheckpointRef(refName, nameof(refName));
        GitArgGuard.RequireObjectId(expectedCommitSha, nameof(expectedCommitSha));
        var repo = await OpenAsync(worktreePath, cancellationToken);
        var result = await _runner.RunAsync(repo.Root, ["update-ref", "--no-deref", "-d", refName, expectedCommitSha],
            cancellationToken: cancellationToken);
        if (result.ExitCode != 0)
            return false;
        await _store.RemoveAsync(repo.CommonDir, refName, cancellationToken);
        return true;
    }

    public Task<bool> DeleteAsync(string worktreePath, GitCheckpoint checkpoint, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(checkpoint);
        return DeleteAsync(worktreePath, checkpoint.RefName, checkpoint.CommitSha, cancellationToken);
    }

    /// <summary>Deletes all but the newest <paramref name="keepLatest"/> checkpoints of a thread, each by CAS.</summary>
    /// <returns>The checkpoints that were deleted.</returns>
    public async Task<IReadOnlyList<GitCheckpoint>> PruneAsync(string worktreePath, ThreadId threadId, int keepLatest,
        CancellationToken cancellationToken = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(keepLatest);
        var checkpoints = await ListAsync(worktreePath, threadId, cancellationToken);
        var deleted = new List<GitCheckpoint>();
        foreach (var checkpoint in checkpoints.Take(Math.Max(0, checkpoints.Count - keepLatest)))
            if (await DeleteAsync(worktreePath, checkpoint, cancellationToken))
                deleted.Add(checkpoint);
        return deleted;
    }

    private async Task<GitCheckpoint> CreateCoreAsync(Repository repo, ThreadId threadId, RunId? runId, string reason,
        bool parentOnPrevious, CancellationToken cancellationToken)
    {
        var scan = await _scanner.ScanAsync(repo.Root, cancellationToken);
        var head = await ResolveHeadAsync(repo.Root, cancellationToken);
        var tree = await WriteWorktreeTreeAsync(repo, head, scan.Gaps.Select(g => g.Path).ToArray(), cancellationToken);
        var gaps = scan.Gaps.OrderBy(g => g.Path, StringComparer.Ordinal).ThenBy(g => g.Kind).ToArray();
        var createdAt = _time.GetUtcNow();

        for (var attempt = 0; attempt < MaxAllocationAttempts; attempt++)
        {
            var existing = await ListCoreAsync(repo, threadId, cancellationToken);
            var previous = existing.Count > 0 ? existing[^1] : null;
            var sequence = (previous?.Sequence ?? 0) + 1;
            var parents = new List<string>();
            if (head != null)
                parents.Add(head);
            var previousSha = parentOnPrevious ? previous?.CommitSha : null;
            if (previousSha != null && previousSha != head)
                parents.Add(previousSha);

            var message = FormatMessage(threadId, sequence, runId, reason, createdAt, head, previousSha, gaps);
            var unix = createdAt.ToUnixTimeSeconds().ToString(CultureInfo.InvariantCulture) + " +0000";
            var commitResult = await _runner.RunAsync(repo.Root,
                ["commit-tree", "--no-gpg-sign", .. parents.SelectMany(p => new[] { "-p", p }), "-m", message, tree],
                new Dictionary<string, string?>
                {
                    ["GIT_AUTHOR_NAME"] = "Noe Checkpoint",
                    ["GIT_AUTHOR_EMAIL"] = "checkpoints@noe.invalid",
                    ["GIT_AUTHOR_DATE"] = unix,
                    ["GIT_COMMITTER_NAME"] = "Noe Checkpoint",
                    ["GIT_COMMITTER_EMAIL"] = "checkpoints@noe.invalid",
                    ["GIT_COMMITTER_DATE"] = unix,
                    ["GIT_NO_REPLACE_OBJECTS"] = "1"
                }, cancellationToken: cancellationToken);
            var commit = commitResult.RequireOutput().Trim();
            GitArgGuard.RequireObjectId(commit, nameof(commit));

            // Create-only: the all-zero old value fails if another writer took this sequence first.
            var refName = GetRefName(threadId, sequence);
            var update = await _runner.RunAsync(repo.Root, ["update-ref", "--no-deref", "-m", "noe checkpoint",
                refName, commit, new string('0', commit.Length)], cancellationToken: cancellationToken);
            if (update.ExitCode != 0)
                continue;

            var checkpoint = new GitCheckpoint(repo.CommonDir, refName, commit, tree, threadId, sequence, runId, reason,
                createdAt, head, previousSha, gaps);
            await _store.RecordAsync(checkpoint, cancellationToken);
            return checkpoint;
        }
        throw new InvalidOperationException($"Could not allocate a checkpoint sequence for thread {threadId}.");
    }

    private async Task<IReadOnlyList<GitCheckpoint>> ListCoreAsync(Repository repo, ThreadId threadId,
        CancellationToken cancellationToken)
    {
        var prefix = GetRefPrefix(threadId);
        var result = await _runner.RunAsync(repo.Root, ["for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(tree)%00%(contents:body)%1e", prefix.TrimEnd('/')],
            cancellationToken: cancellationToken);
        var checkpoints = new List<GitCheckpoint>();
        foreach (var record in result.RequireOutput().Split('\x1e'))
        {
            var text = record.TrimStart('\n', '\r');
            if (text.Length == 0)
                continue;
            var fields = text.Split('\0');
            if (fields.Length != 4 || !fields[0].StartsWith(prefix, StringComparison.Ordinal) ||
                !long.TryParse(fields[0][prefix.Length..], NumberStyles.None, CultureInfo.InvariantCulture, out var sequence) ||
                sequence < 1 || fields[0][prefix.Length] == '0')
                continue;
            checkpoints.Add(ParseCheckpoint(repo.CommonDir, fields[0], fields[1], fields[2], threadId, sequence, fields[3]));
        }
        return checkpoints.OrderBy(c => c.Sequence).ToArray();
    }

    private async Task<string> WriteWorktreeTreeAsync(Repository repo, string? head, IReadOnlyList<string> excluded,
        CancellationToken cancellationToken)
    {
        using var index = new CheckpointIndex();
        // Start from a copy of the live index (fast, keeps force-added files); Git writes it by rename, so a
        // copy is never torn. Only the copy is modified.
        var seeded = File.Exists(repo.IndexPath);
        if (seeded)
            File.Copy(repo.IndexPath, index.IndexFile);
        string[] add = ["add", "--all", "--", ":/", .. excluded.Select(Exclude)];
        var added = await index.RunAsync(_runner, repo.Root, add, cancellationToken);
        if (added.ExitCode != 0 && seeded)
        {
            // For example a split index, whose shared part is not next to the copy. Rebuild from HEAD.
            File.Delete(index.IndexFile);
            if (head != null)
                (await index.RunAsync(_runner, repo.Root, ["read-tree", head], cancellationToken)).RequireOutput();
            added = await index.RunAsync(_runner, repo.Root, add, cancellationToken);
        }
        added.RequireOutput();
        var tree = (await index.RunAsync(_runner, repo.Root, ["write-tree"], cancellationToken)).RequireOutput().Trim();
        GitArgGuard.RequireObjectId(tree, nameof(tree));
        return tree;
    }

    private async Task<string?> ResolveHeadAsync(string root, CancellationToken cancellationToken)
    {
        var head = await _runner.RunAsync(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
            cancellationToken: cancellationToken);
        if (head.ExitCode == 1)
            return null;
        var sha = head.RequireOutput().Trim();
        GitArgGuard.RequireObjectId(sha, nameof(head));
        return sha;
    }

    private async Task<Repository> OpenAsync(string worktreePath, CancellationToken cancellationToken)
    {
        var path = WorktreePath.Canonicalize(worktreePath);
        var result = await _runner.RunAsync(path, ["rev-parse", "--path-format=absolute", "--git-path", "index",
            "--git-common-dir", "--show-toplevel"], cancellationToken: cancellationToken);
        var lines = result.RequireOutput().TrimEnd('\n').Split('\n').Select(line => line.TrimEnd('\r')).ToArray();
        if (lines.Length != 3 || !lines.All(Path.IsPathFullyQualified))
            throw new InvalidDataException("Ambiguous Git worktree paths.");
        var root = WorktreePath.Canonicalize(lines[2]);
        if (root != path)
            throw new ArgumentException($"Expected the top level of a worktree, not '{path}'.", nameof(worktreePath));
        return new(root, lines[0], WorktreePath.Canonicalize(lines[1]));
    }

    private Task<CloneLockRegistry.CloneLock> LockThreadAsync(Repository repo, ThreadId threadId,
        CancellationToken cancellationToken) =>
        _threadLocks.AcquireAsync(repo.CommonDir + "\n" + GetRefPrefix(threadId), cancellationToken: cancellationToken);

    private static string FormatMessage(ThreadId threadId, long sequence, RunId? runId, string reason,
        DateTimeOffset createdAt, string? head, string? previous, IReadOnlyList<CheckpointGap> gaps)
    {
        var buffer = new ArrayBufferWriter<byte>();
        // The default encoder escapes control and non-ASCII characters, so the body never holds a raw separator.
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteNumber("version", 1);
            writer.WriteString("threadId", threadId.Value);
            writer.WriteNumber("sequence", sequence);
            if (runId is { } run)
                writer.WriteString("runId", run.Value);
            writer.WriteString("reason", reason);
            writer.WriteString("createdAt", NoeJsonConventions.UtcIso8601(createdAt));
            if (head != null)
                writer.WriteString("headSha", head);
            if (previous != null)
                writer.WriteString("previousCheckpointSha", previous);
            writer.WriteStartArray("gaps");
            foreach (var gap in gaps)
            {
                writer.WriteStartObject();
                writer.WriteString("path", gap.Path);
                writer.WriteString("kind", JsonNamingPolicy.CamelCase.ConvertName(gap.Kind.ToString()));
                writer.WriteEndObject();
            }
            writer.WriteEndArray();
            writer.WriteEndObject();
        }
        return $"noe checkpoint {threadId.Value} #{sequence.ToString(CultureInfo.InvariantCulture)}\n\n" +
            Encoding.UTF8.GetString(buffer.WrittenSpan) + "\n";
    }

    private static GitCheckpoint ParseCheckpoint(string repositoryKey, string refName, string commit, string tree,
        ThreadId threadId, long sequence, string body)
    {
        try
        {
            using var document = JsonDocument.Parse(body.Trim());
            var root = document.RootElement;
            if (root.GetProperty("version").GetInt32() != 1 ||
                root.GetProperty("threadId").GetString() != threadId.Value ||
                root.GetProperty("sequence").GetInt64() != sequence)
                throw new InvalidDataException($"Checkpoint metadata of {refName} does not match its ref.");
            var gaps = root.GetProperty("gaps").EnumerateArray().Select(gap => new CheckpointGap(
                gap.GetProperty("path").GetString() ?? throw new InvalidDataException("A gap has no path."),
                Enum.Parse<CheckpointGapKind>(gap.GetProperty("kind").GetString() ?? "", ignoreCase: true))).ToArray();
            return new(repositoryKey, refName, commit, tree, threadId, sequence,
                root.TryGetProperty("runId", out var run) ? new RunId(run.GetString()!) : null,
                root.GetProperty("reason").GetString() ?? "",
                DateTimeOffset.Parse(root.GetProperty("createdAt").GetString()!, CultureInfo.InvariantCulture,
                    DateTimeStyles.RoundtripKind),
                root.TryGetProperty("headSha", out var head) ? head.GetString() : null,
                root.TryGetProperty("previousCheckpointSha", out var previous) ? previous.GetString() : null,
                gaps);
        }
        catch (Exception e) when (e is JsonException or KeyNotFoundException or InvalidOperationException
            or FormatException or ArgumentException)
        {
            throw new InvalidDataException($"Checkpoint {refName} has unreadable metadata.", e);
        }
    }

    private static string EncodeSegment(string value)
    {
        if (value.Length <= 100 && value[0] != '-' && !value.AsSpan().ContainsAnyExcept(SafeSegmentChars))
            return value;
        // '=' never appears in a plain segment, so encoded IDs cannot collide with plain ones.
        var bytes = Encoding.UTF8.GetBytes(value);
        var hex = Convert.ToHexStringLower(bytes);
        return hex.Length <= 160 ? "=" + hex : "=h" + Convert.ToHexStringLower(SHA256.HashData(bytes));
    }

    private static void RequireCheckpointRef(string refName, string paramName)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(refName, paramName);
        var parts = refName.StartsWith(RefRoot, StringComparison.Ordinal) ? refName[RefRoot.Length..].Split('/') : [];
        if (parts.Length != 2 || parts[0].Length == 0 || parts[0][0] == '-' ||
            parts[0].AsSpan().ContainsAnyExcept(SafeSegmentChars + "=") ||
            parts[1].Length == 0 || parts[1][0] == '0' || parts[1].AsSpan().ContainsAnyExceptInRange('0', '9'))
            throw new ArgumentException($"Expected a checkpoint ref under {RefRoot}.", paramName);
    }

    private static string RequireRelativePath(string path)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        var normalized = path.Replace('\\', '/').TrimEnd('/');
        if (normalized.Length == 0 || normalized.Contains('\0') || Path.IsPathRooted(normalized) ||
            normalized.Split('/').Any(part => part is "" or "." or ".."))
            throw new ArgumentException($"Expected a relative worktree path, not '{path}'.", nameof(path));
        return normalized;
    }

    private static string RequireReason(string reason)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(reason);
        return reason.Trim();
    }

    // literal: no glob expansion; top: relative to the worktree root.
    private static string Exclude(string path) => ":(exclude,literal,top)" + path;

    private sealed record Repository(string Root, string IndexPath, string CommonDir);

    /// <summary>A private index in a temporary directory. Objects still go to the repository, so commits persist.</summary>
    private sealed class CheckpointIndex : IDisposable
    {
        private readonly DirectoryInfo _temp = Directory.CreateTempSubdirectory("noe-ckpt-");

        public string IndexFile => Path.Combine(_temp.FullName, "index");

        public Task<GitProcessResult> RunAsync(GitProcessRunner runner, string root, string[] args,
            CancellationToken cancellationToken)
        {
            var hooks = _temp.CreateSubdirectory("hooks").FullName;
            return runner.RunAsync(root, ["-c", "core.hooksPath=" + hooks, "-c", "core.fsmonitor=false",
                "-c", "core.splitIndex=false", .. args], new Dictionary<string, string?>
                {
                    ["GIT_INDEX_FILE"] = IndexFile,
                    ["GIT_OPTIONAL_LOCKS"] = "0",
                    ["GIT_NO_REPLACE_OBJECTS"] = "1",
                    ["GIT_NO_LAZY_FETCH"] = "1"
                }, TimeSpan.FromMinutes(10), cancellationToken);
        }

        public void Dispose() => _temp.Delete(recursive: true);
    }
}
