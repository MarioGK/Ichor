using Noe.Contracts.Ui;
using Noe.Host.Agents.Providers;
using Noe.Identity.Sessions;
using Noe.Primitives;

namespace Noe.Web.Tests.Live;

public sealed class WorkspaceCliLoginTests : IDisposable
{
    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("noe-login-");
    private readonly InMemoryIdentityStore _identity = new();
    private readonly ViewerContext _viewer = new(new("owner"), "Owner", "owner", new("first"), WorkspaceRole.Owner);
    private NativeCliAccountHomes Homes => new(id => Path.Combine(_dir.FullName, id.Value));

    private async Task<WorkspaceCliLogin> Fixture(string script)
    {
        await _identity.ExecuteAsync(tx =>
        {
            var now = DateTimeOffset.UtcNow;
            tx.PutUser(new(new(_viewer.UserId, "Owner", "owner", "#abcdef", now), null));
            tx.PutMember(new(_viewer.WorkspaceId, _viewer.UserId, WorkspaceRole.Owner, null, now));
            return true;
        }, default);
        var file = Path.Combine(_dir.FullName, Guid.NewGuid().ToString("N"));
        await File.WriteAllTextAsync(file, "#!/bin/sh\nset -eu\n" + script + "\n");
        if (!OperatingSystem.IsWindows())
            File.SetUnixFileMode(file, UnixFileMode.UserRead | UnixFileMode.UserExecute);
        return new(Homes, new() { CodexExecutable = file, ClaudeExecutable = file, OpenCodeExecutable = file }, _identity);
    }

    [Fact]
    public async Task OpenCodeImportsThroughStandardInputIntoTheInitiatingWorkspace()
    {
        if (OperatingSystem.IsWindows()) return;
        var service = await Fixture("""
            test "$1" = --standalone
            test "$2" = auth
            test -n "$XDG_DATA_HOME"
            case "$3" in
                import)
                    payload=$(cat)
                    test "$payload" = '[{"id":"fixture"}]'
                    mkdir -p "$XDG_DATA_HOME"
                    touch "$XDG_DATA_HOME/imported"
                    ;;
                list)
                    if test -f "$XDG_DATA_HOME/imported"; then
                        printf '[{"connections":[{"type":"credential"}]}]'
                    else
                        printf '[{"connections":[{"type":"env"}]}]'
                    fi
                    ;;
                *) exit 1;;
            esac
            """);
        const TeamSubscriptionKind kind = TeamSubscriptionKind.OpenCodeCli;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => service.ImportOpenCodeAsync(
            _viewer, """[{"id":"fixture"}]""", _ => Task.FromResult(false), timeout.Token));

        await service.ImportOpenCodeAsync(_viewer, """[{"id":"fixture"}]""",
            _ => Task.FromResult(true), timeout.Token);

        Assert.True((await service.StatusAsync(_viewer, kind, timeout.Token)).SignedIn);
        var other = await service.StatusAsync(_viewer with { WorkspaceId = new("second") }, kind, timeout.Token);
        Assert.True(other.Available);
        Assert.False(other.SignedIn);
    }

    private const string Codex = """
        test "$*" = 'login --device-auth'
        test "$CODEX_HOME" = "$HOME"
        printf '  https://auth.openai.com/codex/device\nEnter code:\n    \033[1mTEST-ONLY\033[0m\n'
        echo approved > "$CODEX_HOME/auth.json"
        """;

    [Theory]
    [InlineData(TeamSubscriptionKind.CodexCli)]
    [InlineData(TeamSubscriptionKind.ClaudeCodeCli)]
    public async Task ProviderApprovesOnlyTheInitiatingWorkspace(TeamSubscriptionKind kind)
    {
        if (OperatingSystem.IsWindows()) return;
        var codex = kind == TeamSubscriptionKind.CodexCli;
        var service = await Fixture(codex ? Codex : """
            test "$*" = 'auth login --claudeai'
            test "$CLAUDE_CONFIG_DIR" = "$HOME"
            printf 'https://claude.ai/oauth/authorize#fixture\n'
            read -r reply
            test "$reply" = 'fixture'
            echo approved > "$CLAUDE_CONFIG_DIR/.credentials.json"
            """);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var prompts = 0;
        await service.SignInAsync(_viewer, kind, (prompt, _) =>
        {
            prompts++;
            Assert.Equal(codex ? "auth.openai.com" : "claude.ai", prompt.Url.Host);
            Assert.Equal(codex ? "TEST-ONLY" : null, prompt.DeviceCode);
            return Task.FromResult<string?>(codex ? null : "fixture");
        }, _ => Task.FromResult(true), timeout.Token);
        Assert.Equal(1, prompts);
        Assert.True(service.Status(_viewer, kind).SignedIn);
        Assert.False(service.Status(_viewer with { WorkspaceId = new("second") }, kind).SignedIn);
        Assert.Empty(Directory.EnumerateFileSystemEntries(Path.Combine(Homes.AccountsRoot(_viewer.WorkspaceId), "runs")));
    }

    [Fact]
    public async Task CancellingStopsProcessAndRetainsPreviousLogin()
    {
        if (OperatingSystem.IsWindows()) return;
        var service = await Fixture(Codex + "\nsleep 60");
        var path = Path.Combine(Directory.CreateDirectory(Homes.Home(_viewer.WorkspaceId, NativeCliKind.Codex)).FullName, "auth.json");
        await File.WriteAllTextAsync(path, "previous");
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var shown = false;
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => service.SignInAsync(_viewer, TeamSubscriptionKind.CodexCli,
            (_, _) => { shown = true; stop.Cancel(); return Task.FromResult<string?>(null); },
            _ => Task.FromResult(true), stop.Token));
        Assert.True(shown);
        Assert.Equal("previous", await File.ReadAllTextAsync(path));
    }

    [Fact]
    public async Task RejectsUntrustedLinkAndRevokedSessionBeforeSaving()
    {
        if (OperatingSystem.IsWindows()) return;
        var service = await Fixture(Codex.Replace("auth.openai.com", "example.org", StringComparison.Ordinal));
        await Assert.ThrowsAsync<InvalidOperationException>(() => service.SignInAsync(_viewer,
            TeamSubscriptionKind.CodexCli, (_, _) => throw new InvalidDataException(), _ => Task.FromResult(true), default));
        service = await Fixture(Codex);
        var current = true;
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => service.SignInAsync(_viewer, TeamSubscriptionKind.CodexCli,
            (_, _) => { current = false; return Task.FromResult<string?>(null); },
            _ => Task.FromResult(current), default));
        Assert.False(service.Status(_viewer, TeamSubscriptionKind.CodexCli).SignedIn);
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => service.SignInAsync(_viewer with { WorkspaceId = new("other") },
            TeamSubscriptionKind.CodexCli, (_, _) => throw new InvalidDataException(), _ => Task.FromResult(true), default));
    }

    public void Dispose() => _dir.Delete(recursive: true);
}
