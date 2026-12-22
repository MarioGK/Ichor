using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents;

/// <summary>
/// Opt-in per installation. Only an owner's successful build turn can publish its own edits. Every turn edits its own
/// Git worktree, so the bot and its workers run at the same time. Only Git bookkeeping on the shared checkout is ordered.
/// </summary>
internal sealed class BotAutoDeploy : IAsyncDisposable
{
    // One configured checkout per host. Held for fetch, worktree and publish commands, never for a whole turn.
    private static readonly SemaphoreSlim CheckoutGate = new(1, 1);
    private const int PushAttempts = 3;
    private int _disposed;

    private sealed record Target(string Workspace, string Project, string Checkout, string Origin, string? PushOrigin = null);
    private readonly Dictionary<string, byte[]> _writes = new(StringComparer.Ordinal);
    private readonly NoeToolContext _context;
    private readonly Target _target;
    private string? _base;
    private bool _retain;

    private BotAutoDeploy(Target target, NoeToolContext context) =>
        (_target, _context, Root) = (target, context, target.Checkout);

    /// <summary>Where this turn reads and writes: its own worktree, or the checkout when publication is paused.</summary>
    internal string Root { get; private set; }

    private bool Isolated => Root != _target.Checkout;

    private string Skipped => "Automatic deployment paused. Check the project checkout, branch and publish access. " +
        (Isolated ? $"Local edits were retained in {Root}." : "Local edits were retained.");

    internal static async Task<BotAutoDeploy?> BeginAsync(string dataDir, NoeToolContext context, string directory, CancellationToken ct)
    {
        var config = Path.Combine(dataDir, "auto-deploy.json");
        if (!context.AllowWrites || !File.Exists(config)) return null;
        try
        {
            var target = JsonSerializer.Deserialize<Target>(await File.ReadAllTextAsync(config, ct), JsonSerializerOptions.Web);
            if (target is null || target.Workspace != context.Workspace.Value || target.Project != context.Project.Value ||
                target.Checkout != Path.GetFullPath(directory) || string.IsNullOrWhiteSpace(target.Origin) ||
                !Directory.Exists(Path.Combine(directory, ".git")) ||
                (await context.AuthorizeAsync(ct)) is not { Role: WorkspaceRole.Owner } owner || owner.WorkspaceId != context.Workspace)
                return null;

            var run = new BotAutoDeploy(target, context);
            await CheckoutGate.WaitAsync(ct);
            try { await run.PrepareAsync(dataDir, ct); }
            finally { CheckoutGate.Release(); }
            return run;
        }
        catch (Exception ex) when (ex is IOException or JsonException or InvalidOperationException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            return null;
        }
    }

    private async Task PrepareAsync(string dataDir, CancellationToken ct)
    {
        if (!await ValidTargetAsync(ct) || await GitAsync(ct, "status", "--porcelain", "--untracked-files=normal") != "")
            return;
        await _context.RequireWriteAsync(ct);
        // Keep a dedicated checkout current, without rebasing or discarding local work.
        if (await FetchMainAsync(ct) is not { } remote) return;
        if (await GitAsync(ct, "rev-parse", "HEAD") != remote &&
            await GitAsync(ct, "merge", "--ff-only", remote) is null) return;
        if (await GitAsync(ct, "rev-parse", "HEAD") != remote) return;

        // One worktree per thread: a later turn finds the edits an interrupted or unpublished turn left behind.
        var key = Sha256Digest.Compute($"{_target.Workspace}\n{_target.Project}\n{_context.Thread.Value}").Value;
        var path = Path.Combine(Path.GetFullPath(dataDir), "worktrees", "bot-turns", key[..24]);
        if (Directory.Exists(path))
        {
            if (!File.Exists(Path.Combine(path, ".git"))) return;
            Root = path;
            if (await TreeAsync(ct, "status", "--porcelain", "--untracked-files=normal") != "" ||
                await TreeAsync(ct, "merge-base", "--is-ancestor", "HEAD", remote) is null ||
                await TreeAsync(ct, "checkout", "--detach", remote) is null)
            {
                _retain = true;
                return;
            }
        }
        else
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            await GitAsync(ct, "worktree", "prune");
            if (await GitAsync(ct, "worktree", "add", "--detach", path, remote) is null) return;
            Root = path;
        }
        _base = remote;
    }

    /// <summary>Drop the worktree unless it still holds edits that were never published.</summary>
    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0 || !Isolated || _retain) return;
        await CheckoutGate.WaitAsync();
        try
        {
            // Without --force, Git refuses to remove a worktree with modified or untracked files.
            await GitAsync(CancellationToken.None, "worktree", "remove", Root);
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException or System.ComponentModel.Win32Exception) { }
        finally { CheckoutGate.Release(); }
    }

    internal void Track(string relativePath, string content)
    {
        _writes[relativePath] = SHA256.HashData(Encoding.UTF8.GetBytes(content));
        _retain = true; // Until a publication settles this edit.
    }

    private async Task<bool> ValidTargetAsync(CancellationToken ct) =>
        await GitAsync(ct, "symbolic-ref", "--short", "HEAD") == "main" &&
        await GitAsync(ct, "remote", "get-url", "origin") == _target.Origin &&
        await GitAsync(ct, "remote", "get-url", "--push", "--all", "origin") == (_target.PushOrigin ?? _target.Origin);

    private async Task<string?> FetchMainAsync(CancellationToken ct) =>
        await GitAsync(ct, "fetch", "--no-tags", "origin", "refs/heads/main") is not null &&
        await GitAsync(ct, "rev-parse", "FETCH_HEAD") is { Length: 40 or 64 } remote ? remote : null;

    private Task<string?> GitAsync(CancellationToken ct, params string[] args) => RunAsync(_target.Checkout, args, ct);

    private Task<string?> TreeAsync(CancellationToken ct, params string[] args) => RunAsync(Root, args, ct);

    private static async Task<string?> RunAsync(string directory, string[] args, CancellationToken ct)
    {
        var result = await NoeGitCli.RunAsync(directory,
            ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Noe", "-c", "user.email=noe@users.noreply.github.com", ..args],
            TimeSpan.FromSeconds(args[0] == "worktree" ? 120 : 30), ct);
        return result.Ok ? result.Stdout.Trim() : null;
    }

    public async Task<string?> PublishAsync(CancellationToken ct)
    {
        if (_writes.Count == 0) return null;
        if (_base is null || !Isolated) return Skipped;
        await CheckoutGate.WaitAsync(ct);
        try
        {
            return await PublishLockedAsync(ct);
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            return Skipped;
        }
        finally { CheckoutGate.Release(); }
    }

    private async Task<string?> PublishLockedAsync(CancellationToken ct)
    {
        if (!await ValidTargetAsync(ct) || await TreeAsync(ct, "rev-parse", "HEAD") != _base ||
            (await _context.AuthorizeAsync(ct)) is not { Role: WorkspaceRole.Owner } owner ||
            owner.WorkspaceId != _context.Workspace)
            return Skipped;
        await _context.RequireWriteAsync(ct);
        foreach (var (path, hash) in _writes)
        {
            var file = new FileInfo(Path.Combine(Root, path));
            if (!file.Exists || file.LinkTarget is not null || file.Length > NoeAgentTools.MaxWriteBytes ||
                !SHA256.HashData(await File.ReadAllBytesAsync(file.FullName, ct)).AsSpan().SequenceEqual(hash))
                return Skipped;
        }

        string[] paths = [.._writes.Keys];
        if (await TreeAsync(ct, ["diff", "--check", "--", ..paths]) is null ||
            await TreeAsync(ct, ["add", "--", ..paths]) is null) return Skipped;
        if (await TreeAsync(ct, ["diff", "--cached", "--name-only", "--", ..paths]) == "")
        {
            _retain = false;
            return null;
        }
        if (await TreeAsync(ct, ["diff", "--cached", "--check", "--", ..paths]) is null ||
            await TreeAsync(ct, ["commit", "--only", "-m", "Apply requested Noe project changes", "--", ..paths]) is null)
            return Skipped;

        var revision = await TreeAsync(ct, "rev-parse", "HEAD");
        if (revision is not { Length: 40 or 64 } || await TreeAsync(ct, "rev-parse", "HEAD^") != _base)
            return Skipped;
        // Git commit --only reads the worktree. Recheck the immutable blobs before pushing
        // in case an editor or other process changed a file while the commit was being made.
        foreach (var (path, hash) in _writes)
        {
            var blob = await NoeGitCli.RunAsync(Root, ["cat-file", "blob", revision + ":" + path],
                TimeSpan.FromSeconds(10), ct, readOnly: true);
            if (!blob.Ok || !SHA256.HashData(Encoding.UTF8.GetBytes(blob.Stdout)).AsSpan().SequenceEqual(hash))
                return Skipped;
        }

        for (var attempt = 0; attempt < PushAttempts; attempt++)
        {
            // Other workers may have published since this turn started. Replay this commit on top of theirs.
            if (!await ValidTargetAsync(ct) || await FetchMainAsync(ct) is not { } remote) break;
            if (await TreeAsync(ct, "rev-parse", "HEAD^") != remote)
            {
                if (await TreeAsync(ct, "rebase", remote) is null)
                {
                    await TreeAsync(CancellationToken.None, "rebase", "--abort");
                    return $"Saved {revision[..12]} locally in {Root}. It conflicts with newer changes on main and was not published.";
                }
                if (await TreeAsync(ct, "rev-parse", "HEAD") is not { Length: 40 or 64 } moved) return Skipped;
                revision = moved;
                // An identical change is already on main, so the replay left nothing to publish.
                if (revision == remote)
                {
                    _retain = false;
                    return null;
                }
                var touched = await TreeAsync(ct, "diff", "--name-only", remote, revision);
                if (await TreeAsync(ct, "rev-parse", "HEAD^") != remote || touched is null ||
                    touched.Split('\n', StringSplitOptions.RemoveEmptyEntries).Except(paths, StringComparer.Ordinal).Any())
                    return Skipped;
            }
            await _context.RequireWriteAsync(ct);
            if (await TreeAsync(ct, "push", "origin", revision + ":refs/heads/main") is null) continue;
            _retain = false;
            // Read-only turns and file views use the checkout. Git keeps any local edit a fast-forward would overwrite.
            await GitAsync(CancellationToken.None, "merge", "--ff-only", revision);
            return $"Published {revision[..12]} to main. Deployment follows successful CI.";
        }
        return $"Saved {revision[..12]} locally in {Root}. Push failed. Check origin/main and publish access before retrying.";
    }
}
