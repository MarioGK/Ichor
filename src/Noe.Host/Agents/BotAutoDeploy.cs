using System.Text.RegularExpressions;
using Noe.Contracts.Ui;
using Noe.Policy.Engine;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents;

/// <summary>What a publish attempt did. <see cref="Revision"/> is set when the work is on main.</summary>
internal sealed record BotPublication(string Message, string? Revision = null, bool IsError = false, bool Changed = true);

/// <summary>A project that this machine clones and publishes.</summary>
internal sealed record PublishedProject(string Workspace, string Project, string Origin);

/// <summary>
/// One turn in a project that publishes itself. It runs on a connected server, never on the coordinator. Each thread edits
/// a private Git worktree based on the latest main, so parallel turns never see each other's unfinished files. Only an
/// owner's build turn can publish: it commits the worktree, applies it on top of newer changes and pushes to main
/// without ever forcing. A worktree is kept only while it holds unpublished work.
/// </summary>
internal sealed partial class BotAutoDeploy : IAsyncDisposable
{
    private const int MaxPushAttempts = 4;
    private const string Paused = "Publishing is paused. Check the project checkout, its remote and the publish access. Local edits were kept.";
    private static readonly TimeSpan LocalTimeout = TimeSpan.FromMinutes(2);
    private static readonly TimeSpan NetworkTimeout = TimeSpan.FromMinutes(3);
    private static readonly TimeSpan CloneTimeout = TimeSpan.FromMinutes(4);

    private static readonly TimeSpan LockTimeout = TimeSpan.FromMinutes(5);

    private readonly NoeToolContext _context;
    private readonly PublishedProject _target;
    private readonly string _checkout;
    private readonly RepositoryChecks _checks;
    private readonly string _worktree;
    private readonly CancellationToken _turn;
    private bool _ready;
    private bool _wrote;

    private BotAutoDeploy(PublishedProject target, string checkout, NoeToolContext context, bool canPublish, string worktree,
        RepositoryChecks checks, CancellationToken turn)
    {
        (_target, _checkout, _context, _worktree, _checks, _turn) = (target, checkout, context, worktree, checks, turn);
        CanPublish = canPublish;
    }

    /// <summary>True in an owner's build turn.</summary>
    public bool CanPublish { get; }

    /// <summary>Where this turn reads and writes the repository.</summary>
    public string WorkDirectory => _worktree;

    /// <summary>The worktree is based on a main that was fetched for this turn, or holds unfinished work.</summary>
    internal bool IsReady => _ready;

    /// <summary>What Git said when the worktree is not ready.</summary>
    internal string? Problem { get; private set; }

    /// <summary>The thread's worktree still exists. It is removed once its work is on main.</summary>
    internal bool HoldsWork => Directory.Exists(_worktree);

    /// <summary>Lets a long wait end when the user steers the turn.</summary>
    internal Func<bool> HasSteering { get; set; } = static () => false;

    /// <summary>A command of the thread still runs in the worktree, so it must stay.</summary>
    internal Func<bool> IsBusy { get; set; } = static () => false;

    /// <summary>Asks the server whether a text contains a workspace credential. The server running this never gets the list.</summary>
    internal Func<string, CancellationToken, Task<bool>> HoldsCredential { get; set; } = static (_, _) => Task.FromResult(false);

    internal TimeSpan PollInterval { get; init; } = TimeSpan.FromMinutes(1);

    /// <summary>Null when the viewer may not work in this repository.</summary>
    internal static async Task<BotAutoDeploy?> BeginAsync(string folder, PublishedProject target, NoeToolContext context,
        CancellationToken ct, RepositoryChecks? checks = null)
    {
        folder = Path.GetFullPath(folder);
        if (string.IsNullOrWhiteSpace(target.Origin) || !SafeName().IsMatch(target.Project) || !SafeName().IsMatch(context.Thread.Value) ||
            await context.AuthorizeAsync(ct) is not { } viewer || viewer.WorkspaceId != context.Workspace)
            return null;
        // Anything in the worktree is published by the owner's next turn, so nobody else may write there.
        var owner = viewer.Role == WorkspaceRole.Owner;
        if (context.AllowWrites && !owner) return null;

        var run = new BotAutoDeploy(target, Path.Combine(folder, "repos", target.Project), context, context.AllowWrites && owner,
            Path.Combine(folder, "worktrees", context.Thread.Value), checks ?? RepositoryChecks.Shared, ct);
        try { await run.PrepareAsync(ct); }
        catch (Exception ex) when (IsGitFailure(ex)) { run.Problem = ex.Message; }
        return run;
    }

    private async Task PrepareAsync(CancellationToken ct)
    {
        using (await LockAsync(ct))
        {
            if (await CloneAsync(_checkout, _target.Origin, ct) is { Ok: false } failed)
            {
                Succeeded(failed);
                return;
            }
            if (!await ValidTargetAsync(ct))
            {
                Problem = "The clone does not belong to the configured origin.";
                return;
            }
            if (CanPublish) await _context.RequireWriteAsync(ct);
            var remote = await FetchAsync(_checkout, ct);
            // The panels show the clone while a thread has no worktree. Local changes of a person stay.
            if (remote is not null && await GitAsync(_checkout, ct, "symbolic-ref", "--quiet", "HEAD") == "refs/heads/main")
                await GitAsync(_checkout, ct, "merge", "--quiet", "--ff-only", remote);
            if (await IsWorktreeAsync(ct) && await IsHalfMadeAsync(ct))
                await GitAsync(_checkout, ct, "worktree", "remove", "--force", "--force", "--", _worktree);
            if (await IsWorktreeAsync(ct))
            {
                _ready = true;
                // A restart can kill Git in the middle of a write. No other process uses this index, so the lock is stale.
                if (await GitAsync(_worktree, ct, "rev-parse", "--path-format=absolute", "--git-path", "index.lock") is { } stale)
                    File.Delete(stale);
                // Keep unfinished work from an earlier turn. Otherwise start from the latest main.
                if (remote is not null && await IsCleanAsync(ct) && await IsAncestorAsync("HEAD", remote, ct))
                    await GitAsync(_worktree, ct, "checkout", "--quiet", "--detach", remote);
                return;
            }
            if (remote is null) return;
            Directory.CreateDirectory(Path.GetDirectoryName(_worktree)!);
            await GitAsync(_checkout, ct, "worktree", "prune");
            _ready = Succeeded(await RunAsync(_checkout, LocalTimeout, ct, "worktree", "add", "--quiet", "--detach", "--", _worktree, remote));
        }
    }

    /// <summary>Null when the clone is already there.</summary>
    private static async Task<NoeGitProcessResult?> CloneAsync(string checkout, string origin, CancellationToken ct)
    {
        if (Directory.Exists(checkout)) return null;
        // Cloned next to its place first, so an interrupted clone is never mistaken for a repository.
        var repos = Directory.CreateDirectory(Path.GetDirectoryName(checkout)!).FullName;
        var partial = Path.Combine(repos, "clone-" + Guid.NewGuid().ToString("N"));
        var result = await RunAsync(repos, CloneTimeout, ct, "clone", "--quiet", "--no-tags", "--", origin, partial);
        if (result.Ok) Directory.Move(partial, checkout);
        return result;
    }

    /// <summary>The clone, for the panels of a person.</summary>
    /// <exception cref="IOException">It could not be made.</exception>
    internal static async Task<string> OpenCloneAsync(string folder, PublishedProject target, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(target.Origin) || !SafeName().IsMatch(target.Project)) throw new IOException("The project is not set up on this server.");
        var checkout = Path.Combine(Path.GetFullPath(folder), "repos", target.Project);
        if (Directory.Exists(checkout)) return checkout;
        using var held = await LockCloneAsync(checkout, LockTimeout, ct);
        if (await CloneAsync(checkout, target.Origin, ct) is { Ok: false } failed) throw new IOException(Credentials().Replace(NoeGitCli.Summarize(failed), "//"));
        return checkout;
    }

    /// <summary>The worktree of a thread, if it has one.</summary>
    internal static string? FindWorktree(string folder, string thread) =>
        SafeName().IsMatch(thread) && Path.Combine(Path.GetFullPath(folder), "worktrees", thread) is var path && Directory.Exists(path) ? path : null;

    internal void Track() => _wrote = true;

    /// <summary>Publish what a successful turn left behind. Null when there is nothing to report.</summary>
    public async Task<string?> PublishRemainingAsync(IReadOnlyCollection<string> secrets, CancellationToken ct)
    {
        if (!CanPublish || !_ready && !_wrote) return null;
        var result = await PublishAsync(null, secrets, ct);
        // The answer above this line was written before, and may say that nothing is published yet.
        return result.IsError ? "The remaining edits of this turn are not published. " + result.Message
            : result is { Changed: true, Revision: { } revision }
            ? $"Noe published the remaining edits of this turn as {revision[..12]} on main. They go live after CI passes." : null;
    }

    /// <summary>
    /// Commit everything in the worktree on top of the latest main and push it. Without local edits this only brings
    /// the worktree up to date. On a conflict the edits stay in the worktree with conflict markers.
    /// </summary>
    public async Task<BotPublication> PublishAsync(string? message, IReadOnlyCollection<string> secrets, CancellationToken ct)
    {
        if (!CanPublish) return new("Only a workspace owner's build turn can publish.", IsError: true);
        if (!_ready) return new(Paused, IsError: true);
        try
        {
            using var held = await LockAsync(ct);
            if (!await ValidTargetAsync(ct) ||
                await _context.AuthorizeAsync(ct) is not { Role: WorkspaceRole.Owner } owner || owner.WorkspaceId != _context.Workspace)
                return new(Paused, IsError: true);
            await _context.RequireWriteAsync(ct);

            string? previous = null, refusal = null;
            for (var attempt = 0; attempt < MaxPushAttempts; attempt++)
            {
                if (await FetchAsync(_worktree, ct) is not { } remote)
                    return new("The latest main could not be read. Your edits are kept. Try again later.", IsError: true);
                // The push was refused although nobody else pushed. Trying again cannot help.
                if (remote == previous)
                    return new($"Git refused the push: {refusal} Your edits are kept.", IsError: true);
                previous = remote;

                var (commit, stop) = await CommitAsync(remote, message, secrets, ct);
                if (stop is not null) return stop;
                await _context.RequireWriteAsync(ct);
                var push = await RunAsync(_worktree, NetworkTimeout, ct, "push", "--quiet", "origin", commit + ":refs/heads/main");
                if (push.Ok)
                    return new($"Published {commit![..12]} to main. It goes live after CI passes.", commit);
                refusal = Credentials().Replace(NoeGitCli.Summarize(push), "//");
            }
            return new("Main keeps changing. Your edits are kept. Publish again in a moment.", IsError: true);
        }
        catch (Exception ex) when (IsGitFailure(ex))
        {
            return new(Paused, IsError: true);
        }
    }

    /// <summary>Turn all local work into one commit on <paramref name="remote"/>, or explain why it cannot be one.</summary>
    private async Task<(string? Commit, BotPublication? Stop)> CommitAsync(string remote, string? message,
        IReadOnlyCollection<string> secrets, CancellationToken ct)
    {
        (string?, BotPublication?) Stop(string text) => (null, new(text, IsError: true));

        if (await GitAsync(_worktree, ct, "rev-parse", "HEAD") is not { } head ||
            await GitAsync(_worktree, ct, "merge-base", head, remote) is not { } start)
            return Stop(Paused);
        // An earlier push may have failed after its commit. Fold it into this one.
        if (head != start && await GitAsync(_worktree, ct, "reset", "--quiet", "--soft", start) is null ||
            await GitAsync(_worktree, ct, "add", "--all") is null ||
            await GitAsync(_worktree, ct, "diff", "--cached", "--name-only", "--no-renames", "-z", start) is not { } names)
            return Stop(Paused);

        var files = names.Split('\0', StringSplitOptions.RemoveEmptyEntries);
        if (files.Length == 0)
        {
            if (start != remote && await GitAsync(_worktree, ct, "checkout", "--quiet", "--detach", remote) is null)
                return Stop(Paused);
            return (null, new($"There are no local edits to publish. Your files match main at {remote[..12]}.", remote, Changed: false));
        }

        var policy = ProtectedPathEvaluator.Default.Evaluate(files);
        if (policy.RequiresOwnerApproval || policy.HasTraversalEscape)
            return Stop("The edits include a protected path. Ask the owner to change it.");
        var check = await RunAsync(_worktree, LocalTimeout, ct, "diff", "--cached", "--check", start);
        var marked = check.Stdout.Split('\n').Where(line => line.EndsWith("leftover conflict marker", StringComparison.Ordinal))
            .Take(10).ToArray();
        if (marked.Length > 0) return Stop("Resolve these conflict markers first:\n" + string.Join('\n', marked));
        var patch = await RunAsync(_worktree, LocalTimeout, ct, "diff", "--cached", "--no-ext-diff", "--no-textconv", "--text", start);
        if (!patch.Ok) return Stop("The edits are too large to publish as one commit.");
        if (secrets.Any(secret => secret.Length >= 6 && patch.Stdout.Contains(secret, StringComparison.Ordinal)) ||
            await HoldsCredential(message + "\n" + patch.Stdout, ct))
            return Stop("The edits contain a workspace credential. Remove it before publishing.");

        if (await GitAsync(_worktree, ct, "commit", "--quiet", "-m", Subject(message, files)) is null ||
            await GitAsync(_worktree, ct, "rev-parse", "HEAD") is not { } commit)
            return Stop(Paused);
        if (start == remote) return (commit, null);

        if (await GitAsync(_worktree, ct, "checkout", "--quiet", "--detach", remote) is null) return Stop(Paused);
        if (await GitAsync(_worktree, ct, "cherry-pick", commit) is not null)
            return (await GitAsync(_worktree, ct, "rev-parse", "HEAD"), null);

        var conflicts = (await GitAsync(_worktree, ct, "diff", "--name-only", "--diff-filter=U", "-z"))
            ?.Split('\0', StringSplitOptions.RemoveEmptyEntries) ?? [];
        if (conflicts.Length > 0)
        {
            // Leave the merged files on the latest main, so the next publish continues from there.
            await GitAsync(_worktree, ct, "cherry-pick", "--quit");
            await GitAsync(_worktree, ct, "reset", "--quiet");
            return Stop("Main changed the same lines. Your edits are now on the latest main. " +
                "Resolve the conflicts in these files, remove any markers and publish again:\n" + string.Join('\n', conflicts.Take(50)));
        }
        if ((await RunAsync(_worktree, LocalTimeout, ct, "diff", "--cached", "--quiet")).ExitCode == 0)
        {
            await GitAsync(_worktree, ct, "cherry-pick", "--quit");
            return (null, new($"Main at {remote[..12]} already contains these edits.", remote, Changed: false));
        }
        await GitAsync(_worktree, ct, "cherry-pick", "--abort");
        await GitAsync(_worktree, ct, "checkout", "--quiet", "--detach", commit);
        return Stop(Paused);
    }

    /// <summary>Local edits, CI results and the deployment of a published commit.</summary>
    public async Task<object> StatusAsync(string? revision, bool includeDiff, bool wait, CancellationToken ct)
    {
        string? start, stat = null, diff = null;
        using (await LockAsync(ct))
        {
            var remote = await GitAsync(WorkDirectory, ct, "rev-parse", "refs/remotes/origin/main");
            start = remote is null ? null : await GitAsync(WorkDirectory, ct, "merge-base", "HEAD", remote);
            if (_ready && start is not null)
            {
                // The index of this worktree is private. Staging makes new files visible to diff.
                await GitAsync(_worktree, ct, "add", "--all");
                stat = await GitAsync(_worktree, ct, "diff", "--cached", "--no-ext-diff", "--stat", start);
                if (includeDiff)
                    diff = (await RunAsync(_worktree, LocalTimeout, ct, "diff", "--cached", "--no-ext-diff", "--no-textconv", start)).Stdout;
            }
        }

        if (revision is not null && !Revision().IsMatch(revision))
            return new { error = "revision must be a full commit ID." };
        object ci = (revision ?? start) is { } commit
            ? await _checks.WaitAsync(_target.Origin, commit, wait, PollInterval, () => HasSteering(), ct)
            : "unavailable";
        return new { localEdits = string.IsNullOrEmpty(stat) ? "none" : stat, ci, diff };
    }

    public async ValueTask DisposeAsync()
    {
        // During a shutdown there is no time to tidy up. The next turn reuses the worktree.
        if (!_ready || _turn.IsCancellationRequested) return;
        try
        {
            var ct = CancellationToken.None;
            using var held = await LockAsync(ct);
            if (!IsBusy() && await IsCleanAsync(ct) && await IsAncestorAsync("HEAD", "refs/remotes/origin/main", ct))
                await GitAsync(_checkout, ct, "worktree", "remove", "--", _worktree);
        }
        catch (Exception ex) when (IsGitFailure(ex)) { }
    }

    /// <summary>The Git commands of one turn at a time. Worktrees share one object store and its refs.</summary>
    private Task<IDisposable> LockAsync(CancellationToken ct) => LockCloneAsync(_checkout, LockTimeout, ct);

    internal static Task<IDisposable> LockCloneAsync(string checkout, TimeSpan patience, CancellationToken ct) =>
        Servers.MachineLock.AcquireAsync(checkout + ".lock", patience, ct);

    private async Task<bool> ValidTargetAsync(CancellationToken ct) =>
        await GitAsync(_checkout, ct, "remote", "get-url", "origin") == _target.Origin &&
        await GitAsync(_checkout, ct, "remote", "get-url", "--push", "--all", "origin") == _target.Origin;

    private async Task<string?> FetchAsync(string directory, CancellationToken ct) =>
        Succeeded(await RunAsync(directory, NetworkTimeout, ct, "fetch", "--quiet", "--no-tags", "origin",
            "+refs/heads/main:refs/remotes/origin/main")) &&
        await GitAsync(directory, ct, "rev-parse", "refs/remotes/origin/main") is { Length: 40 or 64 } remote ? remote : null;

    private async Task<bool> IsWorktreeAsync(CancellationToken ct) =>
        File.Exists(Path.Combine(_worktree, ".git")) &&
        await GitAsync(_worktree, ct, "rev-parse", "--path-format=absolute", "--git-common-dir") is { } common &&
        Path.GetFullPath(common) == Path.Combine(_checkout, ".git");

    /// <summary>Git was killed while it made the worktree. Its missing files are not deletions, so nothing there is work.</summary>
    private async Task<bool> IsHalfMadeAsync(CancellationToken ct) =>
        await GitAsync(_worktree, ct, "rev-parse", "--absolute-git-dir") is { } directory &&
        File.Exists(Path.Combine(directory, "locked")) &&
        (await File.ReadAllTextAsync(Path.Combine(directory, "locked"), ct)).Trim() == "initializing";

    private bool Succeeded(NoeGitProcessResult result)
    {
        if (!result.Ok) Problem = Credentials().Replace(NoeGitCli.Summarize(result), "//");
        return result.Ok;
    }

    private async Task<bool> IsCleanAsync(CancellationToken ct) =>
        await GitAsync(_worktree, ct, "status", "--porcelain", "--untracked-files=normal") == "";

    private async Task<bool> IsAncestorAsync(string commit, string of, CancellationToken ct) =>
        await GitAsync(_worktree, ct, "merge-base", "--is-ancestor", commit, of) is not null;

    private static async Task<string?> GitAsync(string directory, CancellationToken ct, params string[] args)
    {
        var result = await RunAsync(directory, LocalTimeout, ct, args);
        return result.Ok ? result.Stdout.Trim() : null;
    }

    private static Task<NoeGitProcessResult> RunAsync(string directory, TimeSpan timeout, CancellationToken ct, params string[] args) =>
        NoeGitCli.RunAsync(directory,
            ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false", "-c", "user.name=Noe",
             "-c", "user.email=noe@users.noreply.github.com", .. args], timeout, ct);

    private static string Subject(string? message, string[] files)
    {
        if (message?.Trim() is { Length: > 0 } text) return text;
        var name = Path.GetFileName(files[0]);
        return files.Length == 1 ? $"Update {name}" : $"Update {name} and {files.Length - 1} more files";
    }

    private static bool IsGitFailure(Exception ex) =>
        ex is IOException or InvalidOperationException or UnauthorizedAccessException or System.ComponentModel.Win32Exception;

    [GeneratedRegex(@"\A[A-Za-z0-9][A-Za-z0-9_-]{0,127}\z")]
    private static partial Regex SafeName();

    [GeneratedRegex(@"\A(?:[0-9a-f]{40}|[0-9a-f]{64})\z")]
    private static partial Regex Revision();

    [GeneratedRegex(@"//[^/@\s]+@")]
    private static partial Regex Credentials();
}
