using Noe.Contracts.Ui;
using Noe.Host.Agents.Providers;
using Noe.Identity.Sessions;
using Noe.Primitives;

namespace Noe.UnitTests.Host;

public sealed class WorkspaceAntigravityLoginTests
{
    [Theory]
    [InlineData("https://accounts.google.com/o/oauth2/auth?state=example", true)]
    [InlineData("https://accounts.google.com/o/oauth2/v2/auth?state=example", true)]
    [InlineData("https://accounts.google.com.evil.example/o/oauth2/auth?state=example", false)]
    [InlineData("https://accounts.google.com:8080/o/oauth2/auth?state=example", false)]
    [InlineData("https://accounts.google.com/o/oauth2/auth", false)]
    public void LoginAcceptsOnlyGoogleAuthorizationChallenge(string url, bool expected)
    {
        var prompt = WorkspaceCliLogin.Parse($"Open this URL in a browser:\n\n  {url}\n\nPaste the authorization code:\n",
            TeamSubscriptionKind.AntigravityCli);
        Assert.Equal(expected, prompt is not null);
        if (prompt is not null)
        {
            Assert.Equal(url, prompt.Url.AbsoluteUri);
            Assert.Null(prompt.DeviceCode);
        }
    }

    [Fact]
    public void AuthenticationEnvironmentUsesOnlyTheWorkspaceHome()
    {
        var homes = new NativeCliAccountHomes(id => Path.Combine(Path.GetTempPath(), id.Value));
        var first = homes.Home(new("team-a"), NativeCliKind.Antigravity);
        var second = homes.Home(new("team-b"), NativeCliKind.Antigravity);
        var env = new Dictionary<string, string?>
        {
            ["DBUS_SESSION_BUS_ADDRESS"] = "shared",
            ["GOOGLE_APPLICATION_CREDENTIALS"] = "global",
            ["AGY_ADC_AUTH"] = "true",
        };
        NativeCliAccountHomes.BuildAntigravityEnvironment(env, first);

        Assert.NotEqual(first, second);
        Assert.Equal(first, env["HOME"]);
        Assert.Equal(Path.Combine(first, ".config"), env["XDG_CONFIG_HOME"]);
        Assert.DoesNotContain("DBUS_SESSION_BUS_ADDRESS", env.Keys);
        Assert.DoesNotContain("GOOGLE_APPLICATION_CREDENTIALS", env.Keys);
        Assert.DoesNotContain("AGY_ADC_AUTH", env.Keys);
    }

    [Fact]
    public async Task HeadlessLoginCanRetryAfterFailureAndCancellationWithoutAffectingOtherAccounts()
    {
        if (!OperatingSystem.IsLinux()) return;
        var scratch = Directory.CreateTempSubdirectory("noe-agy-test-");
        try
        {
            var executable = Path.Combine(scratch.FullName, "agy");
            await File.WriteAllTextAsync(executable, """
                #!/bin/sh
                test "$1" = login || exit 2
                case "$2" in
                    --status)
                        # A slow wrapper or verbose CLI must not turn a valid session into a failed login.
                        if test -f "$HOME/slow-status"; then
                            sleep 2
                            head -c 262144 /dev/zero >&2
                            head -c 262144 /dev/zero
                        fi
                        test -f "$HOME/agy-test-session"
                        ;;
                    --no-browser)
                        printf '\n  https://accounts.google.com/o/oauth2/v2/auth?state=test\n\n'
                        IFS= read -r code || exit 3
                        test "$code" = accepted || exit 4
                        touch "$HOME/slow-status"
                        printf 'signed in\n' > "$HOME/agy-test-session"
                        ;;
                    *) exit 5 ;;
                esac
                """);
            Noe.TestSupport.TestScript.MakeExecutable(executable);

            var viewer = new ViewerContext(new("owner"), "Owner", "owner", new("first"), WorkspaceRole.Owner);
            var other = viewer with { WorkspaceId = new("second") };
            var identity = new InMemoryIdentityStore();
            var now = DateTimeOffset.UtcNow;
            await identity.ExecuteAsync(tx =>
            {
                tx.PutUser(new(new(viewer.UserId, viewer.DisplayName, viewer.Handle, "#abcdef", now), null));
                tx.PutMember(new(viewer.WorkspaceId, viewer.UserId, WorkspaceRole.Owner, viewer.UserId, now));
                tx.PutMember(new(other.WorkspaceId, other.UserId, WorkspaceRole.Owner, other.UserId, now));
                return true;
            }, default);

            var homes = new NativeCliAccountHomes(id => Path.Combine(scratch.FullName, id.Value));
            var login = new WorkspaceCliLogin(homes, new() { AntigravityExecutable = executable }, identity);
            var codex = Path.Combine(homes.EnsureHome(viewer.WorkspaceId, NativeCliKind.Codex), "auth.json");
            var claude = Path.Combine(homes.EnsureHome(viewer.WorkspaceId, NativeCliKind.ClaudeCode), ".credentials.json");
            await File.WriteAllTextAsync(codex, "codex test session");
            await File.WriteAllTextAsync(claude, "claude test session");

            const TeamSubscriptionKind kind = TeamSubscriptionKind.AntigravityCli;
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            Task SignIn(string code, CancellationToken ct) => login.SignInAsync(viewer, kind, (challenge, _) =>
            {
                Assert.Equal("accounts.google.com", challenge.Url.Host);
                Assert.Null(challenge.DeviceCode);
                return Task.FromResult<string?>(code);
            }, _ => Task.FromResult(true), ct);

            Assert.False(login.Status(viewer, kind).SignedIn);
            await Assert.ThrowsAsync<InvalidOperationException>(() => SignIn("rejected", deadline.Token));
            Assert.False(login.Status(viewer, kind).SignedIn);

            using var cancel = CancellationTokenSource.CreateLinkedTokenSource(deadline.Token);
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => login.SignInAsync(viewer, kind, (_, _) =>
            {
                cancel.Cancel();
                cancel.Token.ThrowIfCancellationRequested();
                return Task.FromResult<string?>(null);
            }, _ => Task.FromResult(true), cancel.Token));
            Assert.False(login.Status(viewer, kind).SignedIn);

            await SignIn("accepted", deadline.Token);
            Assert.True(login.Status(viewer, kind).SignedIn);
            Assert.False(login.Status(other, kind).SignedIn);

            await Assert.ThrowsAsync<InvalidOperationException>(() => SignIn("rejected", deadline.Token));
            Assert.True(login.Status(viewer, kind).SignedIn);
            Assert.Equal("codex test session", await File.ReadAllTextAsync(codex));
            Assert.Equal("claude test session", await File.ReadAllTextAsync(claude));
        }
        finally
        {
            scratch.Delete(recursive: true);
        }
    }
}
