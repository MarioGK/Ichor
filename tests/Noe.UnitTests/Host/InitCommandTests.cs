using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Contracts.Policy;
using Noe.Host.Cli.Core;
using Noe.Identity.Sessions;
using Noe.Primitives;

namespace Noe.UnitTests.Host;

public sealed class InitCommandTests : IDisposable
{
    private readonly string _root = Directory.CreateTempSubdirectory().FullName;
    private readonly StringWriter _output = new();
    private readonly StringWriter _error = new();

    public void Dispose()
    {
        Directory.Delete(_root, recursive: true);
        _output.Dispose();
        _error.Dispose();
    }

    private async Task<int> RunAsync(params string[] args)
    {
        _output.GetStringBuilder().Clear();
        _error.GetStringBuilder().Clear();
        var env = new Dictionary<string, string?> { ["NOE_DATA_DIR"] = _root, ["NOE_CONFIG"] = Path.Combine(_root, "custom.toml") };
        var context = new NoeCliContext(_output, _error, environment: env);
        using var services = new ServiceCollection().AddSingleton(context).AddNoeCoreCli().BuildServiceProvider();
        return await services.GetRequiredService<CoreCliRunner>().RunAsync(args);
    }

    [Fact]
    public async Task InitOffersSetupAndAuthUpdatesAnAlreadyOpenHostStore()
    {
        Assert.Equal(0, await RunAsync("init"));
        Assert.True(File.Exists(Path.Combine(_root, "custom.toml")));
        Assert.Contains("/auth/setup", _output.ToString());
        Assert.DoesNotContain("bs-", _output.ToString());

        var path = Path.Combine(_root, "identity.json");
        var store = new SharedJsonIdentityStore(path);
        var host = new IdentitySessionService(store, Options.Create(new IdentitySessionOptions()), TimeProvider.System);
        Assert.False(await host.HasUsersAsync(default));
        var file = Path.Combine(_root, "phrase");
        const string phrase = "a local secret phrase";
        await File.WriteAllTextAsync(file, phrase + "\n");
        string[] create = ["auth", "create-owner", "--handle", "alice", "--workspace", "Studio", "--passphrase-file", file];
        Assert.Equal(0, await RunAsync(create));
        Assert.DoesNotContain(phrase, _output.ToString() + _error.ToString() + await File.ReadAllTextAsync(path));
        Assert.True(await host.HasUsersAsync(default));
        Assert.NotEqual(0, await RunAsync(create));
        var image = new AtomicJsonIdentityStorePersistence(path).Load()!;
        Assert.True(Assert.Single(image.Users).IsInstanceAdmin);
        Assert.Equal("Studio", Assert.Single(image.Workspaces).Name);
        Assert.Equal(WorkspaceRole.Owner, Assert.Single(image.Members).Role);

        var ua = IdentityTokens.ComputeUserAgentDigest("desktop");
        Assert.Equal(0, await RunAsync("auth", "bootstrap-code", "--handle", "alice"));
        var exchange = new BootstrapCodeExchange(_output.ToString().Trim(), "desktop", ua);
        var session = (await host.ExchangeBootstrapCodeWithTokenAsync(exchange, default)).Value;
        Assert.False((await host.ExchangeBootstrapCodeAsync(exchange, default)).IsSuccess);
        Assert.Equal(0, await RunAsync("auth", "bootstrap-code", "--handle", "alice"));
        var pending = exchange with { Code = _output.ToString().Trim() };
        await File.WriteAllTextAsync(file, "new local secret phrase");
        Assert.Equal(0, await RunAsync("auth", "reset-passphrase", "--handle", "alice", "--passphrase-file", file));
        Assert.False((await host.ExchangeBootstrapCodeAsync(pending, default)).IsSuccess);
        Assert.False((await host.AuthenticateSessionTokenAsync(session.Token, ua, null, default)).IsSuccess);
        Assert.True((await host.OpenSessionByHandleWithTokenAsync("alice", "new local secret phrase".AsMemory(), "desktop", ua, null, default)).IsSuccess);
    }
}
