using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents;

/// <summary>Opt-in per installation. Only an owner's successful build turn can publish its own edits.</summary>
internal sealed class BotAutoDeploy : IDisposable
{
    // One configured checkout per host. Keep owner turns on it ordered across thread IDs.
    private static readonly SemaphoreSlim CheckoutGate = new(1, 1);
    private int _disposed;

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 0) CheckoutGate.Release();
    }

    private sealed record Target(string Workspace, string Project, string Checkout, string Origin, string? PushOrigin = null);
    private readonly Dictionary<string, byte[]> _writes = new(StringComparer.Ordinal);
    private readonly NoeToolContext _context;
    private readonly Target _target;
    private string? _base;
    private const string Skipped = "Automatic deployment paused. Check the project checkout, branch and publish access. Local edits were retained.";

    private BotAutoDeploy(Target target, NoeToolContext context) => (_target, _context) = (target, context);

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
            try
            {
                await run.PrepareAsync(ct);
            }
            catch
            {
                run.Dispose();
                throw;
            }
            return run;
        }
        catch (Exception ex) when (ex is IOException or JsonException or InvalidOperationException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            return null;
        }
    }

    private async Task PrepareAsync(CancellationToken ct)
    {
        if (!await ValidTargetAsync(ct) || await GitAsync(ct, "status", "--porcelain", "--untracked-files=normal") != "")
            return;
        await _context.RequireWriteAsync(ct);
        // Keep a dedicated checkout current, without rebasing or discarding local work.
        if (await GitAsync(ct, "fetch", "--no-tags", "origin", "refs/heads/main") is null)
            return;
        string? remote = await GitAsync(ct, "rev-parse", "FETCH_HEAD");
        if (remote is not { Length: 40 or 64 }) return;
        if (await GitAsync(ct, "rev-parse", "HEAD") != remote &&
            await GitAsync(ct, "merge", "--ff-only", remote) is null) return;
        if (await GitAsync(ct, "rev-parse", "HEAD") == remote) _base = remote;
    }

    internal void Track(string relativePath, string content) =>
        _writes[relativePath] = SHA256.HashData(Encoding.UTF8.GetBytes(content));

    private async Task<bool> ValidTargetAsync(CancellationToken ct) =>
        await GitAsync(ct, "symbolic-ref", "--short", "HEAD") == "main" &&
        await GitAsync(ct, "remote", "get-url", "origin") == _target.Origin &&
        await GitAsync(ct, "remote", "get-url", "--push", "--all", "origin") == (_target.PushOrigin ?? _target.Origin);

    private async Task<string?> GitAsync(CancellationToken ct, params string[] args)
    {
        var result = await NoeGitCli.RunAsync(_target.Checkout,
            ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Noe", "-c", "user.email=noe@users.noreply.github.com", ..args],
            TimeSpan.FromSeconds(30), ct);
        return result.Ok ? result.Stdout.Trim() : null;
    }

    public async Task<string?> PublishAsync(CancellationToken ct)
    {
        if (_writes.Count == 0) return null;
        try
        {
            if (_base is null || !await ValidTargetAsync(ct) ||
                await GitAsync(ct, "rev-parse", "HEAD") != _base ||
                (await _context.AuthorizeAsync(ct)) is not { Role: WorkspaceRole.Owner } owner ||
                owner.WorkspaceId != _context.Workspace)
                return Skipped;
            await _context.RequireWriteAsync(ct);
            foreach (var (path, hash) in _writes)
            {
                var file = new FileInfo(Path.Combine(_target.Checkout, path));
                if (!file.Exists || file.LinkTarget is not null || file.Length > NoeAgentTools.MaxWriteBytes ||
                    !SHA256.HashData(await File.ReadAllBytesAsync(file.FullName, ct)).AsSpan().SequenceEqual(hash))
                    return Skipped;
            }

            string[] paths = [.._writes.Keys];
            if (await GitAsync(ct, ["diff", "--check", "--", ..paths]) is null ||
                await GitAsync(ct, ["add", "--", ..paths]) is null) return Skipped;
            if (await GitAsync(ct, ["diff", "--cached", "--name-only", "--", ..paths]) == "") return null;
            if (await GitAsync(ct, ["diff", "--cached", "--check", "--", ..paths]) is null ||
                await GitAsync(ct, ["commit", "--only", "-m", "Apply requested Noe project changes", "--", ..paths]) is null)
                return Skipped;

            var revision = await GitAsync(ct, "rev-parse", "HEAD");
            if (revision is not { Length: 40 or 64 } || await GitAsync(ct, "rev-parse", "HEAD^") != _base)
                return Skipped;
            // Git commit --only reads the worktree. Recheck the immutable blobs before pushing
            // in case an editor or other process changed a file while the commit was being made.
            foreach (var (path, hash) in _writes)
            {
                var blob = await NoeGitCli.RunAsync(_target.Checkout, ["cat-file", "blob", revision + ":" + path],
                    TimeSpan.FromSeconds(10), ct, readOnly: true);
                if (!blob.Ok || !SHA256.HashData(Encoding.UTF8.GetBytes(blob.Stdout)).AsSpan().SequenceEqual(hash))
                    return Skipped;
            }
            if (!await ValidTargetAsync(ct)) return Skipped;
            await _context.RequireWriteAsync(ct);
            return await GitAsync(ct, "push", "origin", revision + ":refs/heads/main") is not null
                ? $"Published {revision[..12]} to main. Deployment follows successful CI."
                : $"Saved {revision[..12]} locally. Push failed. Check origin/main and publish access before retrying.";
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            return Skipped;
        }
    }
}
