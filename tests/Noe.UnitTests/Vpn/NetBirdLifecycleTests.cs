using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Contracts.Queues;
using Noe.Primitives;
using Noe.Vpn;
using NSubstitute;

namespace Noe.UnitTests.Vpn;

public sealed partial class NetBirdProviderTests
{
    private static NetBirdCliResult ConnectedStatus(string peerId) =>
        new(0, $$$"""{"netbirdIp":"100.64.0.42/16","peerId":"{{{peerId}}}","publicKey":"pk-a","management":{"connected":true},"signal":{"connected":true}}""", "");

    private static HttpResponseMessage JsonResponse(string content, HttpStatusCode status = HttpStatusCode.OK) =>
        new(status) { Content = new StringContent(content, Encoding.UTF8, "application/json") };

    [Theory]
    [InlineData("success")]
    [InlineData("error")]
    [InlineData("cancel")]
    public async Task Up_ResolvesSetupKeyIntoOwnerOnlyFileAndWipesItOnEveryExit(string outcome)
    {
        const string secret = "canary-enrollment-secret";
        var options = CreateOptions();
        var enrollment = new MeshEnrollment(new EnrollmentRequest(new SandboxId("a1"), 1, TimeSpan.FromMinutes(5)),
            new SecretId("netbird-setup-key:123"), options.TimeProvider.GetUtcNow());
        options.SetupKeySecretResolver = (id, _) =>
        {
            Assert.Equal(enrollment.SetupKeyRef, id);
            return ValueTask.FromResult<string?>(secret);
        };
        var (provider, _, cli) = CreateSut(options, (_, _) => throw new InvalidOperationException());
        using var lifetime = provider;
        string? path = null;
        FileStream? reader = null;
        cli.OnRun = (args, env) =>
        {
            Assert.DoesNotContain(secret, string.Join(' ', args), StringComparison.Ordinal);
            if (args[0] == "status")
                return path is null ? new NetBirdCliResult(0, "{}", "") : ConnectedStatus("external-id");

            Assert.Equal("up", args[0]);
            Assert.DoesNotContain("--setup-key", args);
            Assert.DoesNotContain(secret, string.Join(' ', env!.Values), StringComparison.Ordinal);
            int flag = args.ToList().IndexOf("--setup-key-file");
            Assert.True(flag > 0);
            path = args[flag + 1];
            if (!OperatingSystem.IsWindows())
                Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(path));
            // Bypass FileStream's read-ahead cache when inspecting the same inode after the wipe.
            reader = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, bufferSize: 1);
            byte[] bytes = new byte[reader.Length];
            reader.ReadExactly(bytes);
            Assert.Equal(secret, Encoding.UTF8.GetString(bytes));
            return outcome switch
            {
                "cancel" => throw new OperationCanceledException(),
                "error" => new NetBirdCliResult(1, "", secret),
                _ => new NetBirdCliResult(0, "", "")
            };
        };

        try
        {
            var join = provider.UpAsync(new MeshUpOptions(new PeerId("noe-a"), enrollment), CancellationToken.None);
            if (outcome == "cancel")
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() => join);
            else if (outcome == "error")
                Assert.DoesNotContain(secret, (await Assert.ThrowsAsync<InvalidOperationException>(() => join)).Message);
            else
                Assert.False((await join).AlreadyJoined);

            Assert.NotNull(reader);
            Assert.False(File.Exists(path));
            reader.Position = 0;
            byte[] wiped = new byte[secret.Length];
            reader.ReadExactly(wiped);
            Assert.All(wiped, b => Assert.Equal(0, b));
        }
        finally
        {
            reader?.Dispose();
        }
    }

    [Fact]
    public async Task Up_FailsClosedForUnresolvedOrExpiredEnrollment()
    {
        var options = CreateOptions();
        var (provider, _, cli) = CreateSut(options, (_, _) => throw new InvalidOperationException());
        using var lifetime = provider;
        cli.OnRun = (args, _) =>
        {
            Assert.Equal("status", args[0]);
            return new NetBirdCliResult(0, "{}", "");
        };
        var enrollment = new MeshEnrollment(new EnrollmentRequest(new SandboxId("a1"), 1, TimeSpan.FromMinutes(5)),
            new SecretId("netbird-setup-key:123"), options.TimeProvider.GetUtcNow());
        var join = new MeshUpOptions(new PeerId("noe-a"), enrollment);
        await Assert.ThrowsAsync<InvalidOperationException>(() => provider.UpAsync(join, CancellationToken.None));
        options.SetupKeySecretResolver = (_, _) => throw new InvalidOperationException("unexpected resolver call");
        var expired = join with { Enrollment = enrollment with { IssuedAt = enrollment.IssuedAt.AddHours(-1) } };
        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() => provider.UpAsync(expired, CancellationToken.None));
        Assert.Contains("expired", ex.Message);
    }

    [Fact]
    public async Task Up_DefaultBindingsSurviveRestartBesideCliConfiguration()
    {
        var directory = Directory.CreateTempSubdirectory();
        try
        {
            var options = CreateOptions();
            options.Client.StateDir = directory.FullName;
            var join = new MeshUpOptions(new PeerId("noe-a"));
            bool connected = false;
            var cli = new FakeCliRunner
            {
                OnRun = (args, _) =>
                {
                    if (args[0] == "up")
                        connected = true;
                    return connected ? ConnectedStatus("external-id") : new NetBirdCliResult(0, "{}", "");
                }
            };
            using var client = new HttpClient();
            using (var first = new NetBirdMeshProvider(new NetBirdApiClient(client, options), cli, options))
                Assert.False((await first.UpAsync(join, CancellationToken.None)).AlreadyJoined);

            var services = new ServiceCollection();
            services.AddSingleton<INetBirdCliRunner>(cli);
            services.AddNoeVpn(o => o.Client.StateDir = directory.FullName);
            using var sp = services.BuildServiceProvider();
            var restarted = sp.GetRequiredService<NetBirdMeshProvider>();
            Assert.True((await restarted.UpAsync(join, CancellationToken.None)).AlreadyJoined);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Up_DisconnectsAfterFailedVerificationEvenIfCallerCancels(bool cancel)
    {
        using var caller = new CancellationTokenSource();
        var (provider, _, cli) = CreateSut(CreateOptions(), (_, _) => throw new InvalidOperationException());
        using var lifetime = provider;
        List<string> calls = [];
        cli.OnRun = (args, _) =>
        {
            calls.Add(args[0]);
            if (args[0] == "down")
                throw new IOException("cleanup failed");
            if (calls.Count == 3 && cancel)
            {
                caller.Cancel();
                caller.Token.ThrowIfCancellationRequested();
            }
            return new NetBirdCliResult(0, "{}", "");
        };

        var join = provider.UpAsync(new MeshUpOptions(new PeerId("noe-a")), caller.Token);
        if (cancel)
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => join);
        else
            Assert.Contains("active peer identity", (await Assert.ThrowsAsync<InvalidOperationException>(() => join)).Message);
        Assert.Equal(["status", "up", "status", "down"], calls);
        Assert.True(cli.LastToken.CanBeCanceled);
        Assert.False(cli.LastToken.IsCancellationRequested);
    }

    [Fact]
    public async Task Up_DisconnectsWhenSetupKeyFileCleanupThrowsAfterUpSucceeds()
    {
        var options = CreateOptions();
        var enrollment = new MeshEnrollment(new EnrollmentRequest(new SandboxId("a1"), 1, TimeSpan.FromMinutes(5)),
            new SecretId("netbird-setup-key:456"), options.TimeProvider.GetUtcNow());
        options.SetupKeySecretResolver = (_, _) => ValueTask.FromResult<string?>("canary-enrollment-secret");
        var (provider, _, cli) = CreateSut(options, (_, _) => throw new InvalidOperationException());
        using var lifetime = provider;
        List<string> calls = [];
        string? replacedPath = null;
        cli.OnRun = (args, _) =>
        {
            calls.Add(args[0]);
            if (args[0] == "status")
                return new NetBirdCliResult(0, "{}", "");
            if (args[0] == "up")
            {
                int flag = args.ToList().IndexOf("--setup-key-file");
                Assert.True(flag > 0);
                replacedPath = args[flag + 1];
                // Replacing the setup-key file with a directory causes File.Delete(path) to throw
                // after `netbird up` has already returned success.
                File.Delete(replacedPath);
                Directory.CreateDirectory(replacedPath);
                return new NetBirdCliResult(0, "", "");
            }
            return new NetBirdCliResult(0, "", "");
        };

        try
        {
            var ex = await Assert.ThrowsAnyAsync<Exception>(() =>
                provider.UpAsync(new MeshUpOptions(new PeerId("noe-a"), enrollment), CancellationToken.None));
            Assert.True(ex is UnauthorizedAccessException or IOException, $"Unexpected exception type: {ex.GetType()}");
            Assert.Equal(["status", "up", "down"], calls);
            Assert.True(cli.LastToken.CanBeCanceled);
            Assert.False(cli.LastToken.IsCancellationRequested);
        }
        finally
        {
            if (replacedPath is not null && Directory.Exists(replacedPath))
                Directory.Delete(replacedPath, recursive: true);
        }
    }

    [Fact]
    public async Task Up_RestartAcceptsOnlyBoundIdentityAndCannotRebindAfterDown()
    {
        var directory = Directory.CreateTempSubdirectory();
        try
        {
            var options = CreateOptions();
            options.DataDirectory = directory.FullName;
            var join = new MeshUpOptions(new PeerId("noe-a"));
            var (first, _, cli) = CreateSut(options, (_, _) => throw new InvalidOperationException());
            using (first)
            {
                bool connected = false;
                cli.OnRun = (args, _) =>
                {
                    if (args[0] == "up")
                        connected = true;
                    return connected ? ConnectedStatus("external-id") : new NetBirdCliResult(0, "{}", "");
                };
                Assert.False((await first.UpAsync(join, CancellationToken.None)).AlreadyJoined);
            }

            var (restarted, _, restartedCli) = CreateSut(options, (_, _) => throw new InvalidOperationException());
            using var lifetime = restarted;
            var status = ConnectedStatus("other-id");
            restartedCli.OnRun = (args, _) =>
            {
                Assert.Equal("status", args[0]);
                return status;
            };
            await Assert.ThrowsAsync<InvalidOperationException>(() => restarted.UpAsync(join, CancellationToken.None));
            status = new NetBirdCliResult(0, """{"fqdn":"external-id","netbirdIp":"100.64.0.42","management":{"connected":true}}""", "");
            await Assert.ThrowsAsync<InvalidOperationException>(() => restarted.UpAsync(join, CancellationToken.None));
            status = ConnectedStatus("external-id");
            var other = new MeshUpOptions(new PeerId("noe-b"));
            await Assert.ThrowsAsync<InvalidOperationException>(() => restarted.UpAsync(other, CancellationToken.None));
            Assert.True((await restarted.UpAsync(join, CancellationToken.None)).AlreadyJoined);

            restartedCli.OnRun = (_, _) => new NetBirdCliResult(0, "{}", "");
            await restarted.DownAsync(CancellationToken.None);
            bool up = false;
            bool disconnected = false;
            restartedCli.OnRun = (args, _) =>
            {
                if (args[0] == "up")
                    up = true;
                if (args[0] == "down")
                    disconnected = true;
                return up ? ConnectedStatus("other-id") : new NetBirdCliResult(0, "{}", "");
            };
            await Assert.ThrowsAsync<InvalidOperationException>(() => restarted.UpAsync(join, CancellationToken.None));
            Assert.True(disconnected);
            var bindings = new NetBirdIdentityBindingStore(directory.FullName);
            Assert.Equal("external-id", bindings.Get(join.PeerId));
            Assert.Throws<InvalidOperationException>(() => bindings.Bind(other.PeerId, "external-id"));
            Assert.Null(bindings.Get(other.PeerId));
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task Revoke_PersistsOriginalGroupsAndDeadlineUntilConfirmedAcrossRestarts()
    {
        var directory = Directory.CreateTempSubdirectory();
        try
        {
            var clock = new FakeTimeProvider();
            var options = CreateOptions(timeProvider: clock);
            options.DataDirectory = directory.FullName;
            var (provider, _, _) = CreateSut(options, (_, _) => ToResponse(LoadFixture("netbird_setup_keys_create_200.json")),
                AcceptingQueue());
            using var lifetime = provider;
            var request = new EnrollmentRequest(new SandboxId("ab12cd34ef"), 1, TimeSpan.FromMinutes(12));
            var issued = await provider.CreateEnrollmentDetailedAsync(request, CancellationToken.None);
            var store = new NetBirdSetupKeyStore(directory.FullName);
            var pending = Assert.Single(store.ListPending());
            Assert.Equal(issued.SetupKeyId, pending.KeyId);
            Assert.Equal(clock.GetUtcNow().AddMinutes(12), pending.RevokeAtUtc);
            Assert.Equal(options.AutoGroups, pending.OriginalGroups);
            Assert.False(pending.Revoked);
            Assert.All(directory.GetFiles("*", SearchOption.AllDirectories),
                file => Assert.DoesNotContain(issued.PlaintextKey, File.ReadAllText(file.FullName)));

            options.AutoGroups = ["changed"];
            int attempt = 0;
            var (restarted, handler, _) = CreateSut(options, (_, _) => ++attempt switch
            {
                1 => JsonResponse("""{"id":"2531583362","revoked":false,"state":"valid"}"""),
                2 => new HttpResponseMessage(HttpStatusCode.ServiceUnavailable),
                3 => JsonResponse("""{"id":"another-key","revoked":true}"""),
                _ => ToResponse(LoadFixture("netbird_setup_keys_revoke_200.json"))
            });
            using var restartedLifetime = restarted;
            Task<NetBirdSetupKeyRevocationResult> Revoke() =>
                restarted.RevokeEnrollmentAsync(issued.Enrollment, CancellationToken.None);
            Assert.False((await Revoke()).Revoked);
            Assert.False(Assert.Single(store.ListPending()).Revoked);
            await Assert.ThrowsAsync<NetBirdApiException>(Revoke);
            await Assert.ThrowsAsync<InvalidDataException>(Revoke);
            Assert.Equal(pending.RevokeAtUtc, Assert.Single(store.ListPending()).RevokeAtUtc);
            Assert.True((await Revoke()).Revoked);
            Assert.True(store.Get(pending.KeyId)!.Revoked);
            Assert.Empty(store.ListPending());
            Assert.Equal(4, handler.Requests.Count);
            Assert.All(handler.Requests, r =>
                Assert.Equal("grp_noe_sandboxes_private", JsonNode.Parse(r.Body!)!["auto_groups"]![0]!.GetValue<string>()));
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task CreateEnrollment_QueueConflictAttemptsImmediateRevocationBeforeReleasingSecret()
    {
        var options = CreateOptions();
        bool exposed = false;
        options.SetupKeySecretSink = (_, _, _) =>
        {
            exposed = true;
            return ValueTask.CompletedTask;
        };
        var queue = Substitute.For<INoeQueue>();
        queue.EnqueueAsync(Arg.Any<QueueName>(), Arg.Any<EnqueueRequest>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new EnqueueResult(1, 1, default, QueueLane.Default,
                default, EnqueueStatus.IdempotencyConflict)));
        var (provider, handler, _) = CreateSut(options, (req, _) => req.Method == HttpMethod.Post
            ? ToResponse(LoadFixture("netbird_setup_keys_create_200.json"))
            : ToResponse(LoadFixture("netbird_setup_keys_revoke_200.json")), queue);
        using var lifetime = provider;
        var request = new EnrollmentRequest(new SandboxId("ab12cd34ef"), 1, TimeSpan.FromMinutes(15));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            provider.CreateEnrollmentAsync(request, CancellationToken.None));
        Assert.False(exposed);
        Assert.Equal([HttpMethod.Post, HttpMethod.Put], handler.Requests.Select(r => r.Method));
        Assert.Equal("/api/setup-keys/2531583362", handler.Requests[1].Path);
    }

    [Fact]
    public async Task CreateEnrollment_QueuesOneDeadlineAndWorkerRetriesUnconfirmedRevocation()
    {
        var clock = new FakeTimeProvider();
        var options = CreateOptions(timeProvider: clock);
        var queue = Substitute.For<INoeQueue>();
        QueueName name = default;
        List<EnqueueRequest> scheduled = [];
        queue.EnqueueAsync(Arg.Any<QueueName>(), Arg.Any<EnqueueRequest>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            name = call.ArgAt<QueueName>(0);
            var item = call.ArgAt<EnqueueRequest>(1);
            scheduled.Add(item);
            return ValueTask.FromResult(new EnqueueResult(1, 1, name, item.Lane,
                Sha256Digest.Compute(item.PayloadJson), EnqueueStatus.Enqueued));
        });
        var (issuer, _, _) = CreateSut(options, (_, _) => ToResponse(LoadFixture("netbird_setup_keys_create_200.json")), queue);
        using var lifetime = issuer;
        var request = new EnrollmentRequest(new SandboxId("ab12cd34ef"), 1, TimeSpan.FromMinutes(15));
        var issued = await issuer.CreateEnrollmentDetailedAsync(request, CancellationToken.None);
        var item = Assert.Single(scheduled);
        Assert.Equal(clock.GetUtcNow().AddMinutes(15), item.NotBefore);
        Assert.Contains(issued.SetupKeyId, item.IdempotencyKey);
        Assert.DoesNotContain(issued.PlaintextKey, item.PayloadJson);

        clock.Advance(request.ExpiresIn);
        var lease = new QueueLease(1, 1, name, item.Lane, item.PayloadJson, Sha256Digest.Compute(item.PayloadJson),
            1, 8, 1, "test", clock.GetUtcNow().AddMinutes(1));
        async IAsyncEnumerable<QueueLease> Deliver()
        {
            yield return lease;
            await Task.Yield();
            yield return lease with { Attempt = 2 };
        }
        queue.ConsumeAsync(name, item.Lane, Arg.Any<ConsumeOptions>(), Arg.Any<CancellationToken>()).Returns(Deliver());
        // Restart with an empty memory store and different defaults. The queue carries the original groups.
        options.AutoGroups = ["changed"];
        int count = 0;
        var (consumer, handler, _) = CreateSut(options, (_, _) => ++count == 1
            ? JsonResponse("""{"id":"2531583362","revoked":false}""")
            : ToResponse(LoadFixture("netbird_setup_keys_revoke_200.json")));
        using var consumerLifetime = consumer;
        var services = new ServiceCollection();
        services.AddSingleton(queue);
        services.AddSingleton(consumer);
        services.AddSingleton<INetBirdSetupKeyStore>(new NetBirdSetupKeyStore());
        services.AddNoeVpn();
        using var sp = services.BuildServiceProvider();
        var worker = Assert.Single(sp.GetServices<IHostedService>().OfType<BackgroundService>());
        await worker.StartAsync(CancellationToken.None);
        await worker.ExecuteTask!.WaitAsync(TimeSpan.FromSeconds(5));
        await queue.Received(1).NackAsync(lease, Arg.Any<QueueFailure>(), Arg.Any<CancellationToken>());
        await queue.Received(1).AckAsync(Arg.Is<QueueLease>(l => l.Attempt == 2), Arg.Any<CancellationToken>());
        Assert.Equal(2, handler.Requests.Count);
        Assert.All(handler.Requests, r =>
            Assert.Equal("grp_noe_sandboxes_private", JsonNode.Parse(r.Body!)!["auto_groups"]![0]!.GetValue<string>()));
    }
}
