using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.Antigravity;
using Noe.Provider.Antigravity.Mcp;
using Noe.Provider.Antigravity.Protocol;
using Noe.Provider.Antigravity.Transport;

namespace Noe.ReplayTests.Antigravity;

/// <summary>R-NEW4 regressions for E07: process lifecycle, bounded framing, resume fencing and fail-closed parsing.</summary>
public sealed partial class AntigravityAdapterTests
{
    private static readonly CancellationToken NoCancel = CancellationToken.None;

    // ---------------------------------------------------------------------------------------------------------------
    // H1, H2, M3: the OS-process transport
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public async Task ProcessTransport_Close_KillsDescendantsLeftBehindByAGracefulExit()
    {
        if (!OperatingSystem.IsLinux())
            return;

        // The shell exits cleanly on SIGTERM and does not take its background child with it.
        await using var shell = StartShell("trap 'exit 0' TERM; sleep 300 & echo $!; wait", TimeSpan.FromSeconds(5));
        var child = int.Parse(await FirstLineAsync(shell.Transport), System.Globalization.CultureInfo.InvariantCulture);
        shell.Track(child);
        Assert.True(IsAlive(child));

        await shell.Transport.CloseAsync().WaitAsync(ScenarioBound);

        Assert.True(await WaitUntilDeadAsync(child), "agy's descendant survived a graceful shutdown");
    }

    [Fact]
    public async Task ProcessTransport_ConcurrentCloseAndDispose_NeverSkipsTheKill()
    {
        if (!OperatingSystem.IsLinux())
            return;

        // SIGTERM is ignored (and inherited ignored by the child): only the SIGKILL escalation can stop the tree.
        await using var shell = StartShell("trap '' TERM; sleep 300 & echo $$ $!; wait", TimeSpan.FromMilliseconds(300));
        var pids = (await FirstLineAsync(shell.Transport)).Split(' ').Select(p => int.Parse(p, System.Globalization.CultureInfo.InvariantCulture)).ToArray();
        foreach (var pid in pids)
            shell.Track(pid);

        var close = shell.Transport.CloseAsync();
        var dispose = shell.Transport.DisposeAsync().AsTask();
        var again = shell.Transport.CloseAsync();
        await Task.WhenAll(close, dispose, again).WaitAsync(ScenarioBound);

        Assert.True(shell.Transport.IsClosed);
        foreach (var pid in pids)
            Assert.True(await WaitUntilDeadAsync(pid), $"process {pid} survived close racing dispose");
    }

    [Fact]
    public async Task ProcessTransport_OversizeStdoutLine_FailsClosedAtTheBoundWithoutWaitingForTheNewline()
    {
        if (!OperatingSystem.IsLinux())
            return;

        // 9 MiB with no newline, then stdout stays open: the reader must fail at 8 MiB, not buffer until EOF.
        await using var shell = StartShell("dd if=/dev/zero bs=1048576 count=9 2>/dev/null | tr '\\000' a; exec sleep 300", TimeSpan.FromMilliseconds(200));

        var error = await Assert.ThrowsAsync<AntigravityProtocolException>(async () =>
        {
            await foreach (var _ in shell.Transport.ReadLinesAsync(NoCancel))
            {
            }
        }).WaitAsync(ScenarioBound);

        Assert.Contains($"{AntigravityAcpConnection.MaxLineChars}", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ProcessTransport_StderrIsCapturedWithinItsBound_AndStdoutKeepsFlowing()
    {
        if (!OperatingSystem.IsLinux())
            return;

        await using var shell = StartShell("dd if=/dev/zero bs=1048576 count=9 2>/dev/null | tr '\\000' b >&2; echo done; exec sleep 300", TimeSpan.FromMilliseconds(200));

        Assert.Equal("done", await FirstLineAsync(shell.Transport));
        var deadline = DateTime.UtcNow + ScenarioBound;
        while (shell.Transport.StderrDiagnostics.Length < 32 * 1024 && DateTime.UtcNow < deadline)
            await Task.Delay(20);

        var stderr = shell.Transport.StderrDiagnostics;
        Assert.Equal(32 * 1024, stderr.Length);
        Assert.All(stderr, c => Assert.Equal('b', c));
    }

    [Fact]
    public async Task Connection_ConcurrentDisposeCallersAllAwaitOneTeardown()
    {
        var transport = new GatedCloseTransport();
        var connection = new AntigravityAcpConnection(transport, TimeSpan.FromSeconds(10), TimeProvider.System, new NullClientHandler());
        connection.Start();

        var first = connection.DisposeAsync().AsTask();
        var second = connection.DisposeAsync().AsTask();
        await Task.Delay(100);
        Assert.False(second.IsCompleted, "a second DisposeAsync returned before the transport was torn down");

        transport.ReleaseClose();
        await Task.WhenAll(first, second).WaitAsync(ScenarioBound);
        Assert.Equal(1, transport.Disposals);
        Assert.True(connection.IsClosed);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // H3: resume is fenced by (ThreadId, OwnerEpoch) before session/load reaches the agent
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public Task Resume_StaleOrForeignOwner_FailsWithoutContactingTheAgent() => Bounded(async () =>
    {
        const string token = "agy-ses-resume";
        var transport = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29")],
            "session/load" => [Ok(Id(frame))],
            _ => [],
        });
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport));
        await adapter.ProbeAsync(NoCancel);
        var thread = new ThreadId("thread-resume");
        var opened = await adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(5), token), NoCancel);
        Assert.Equal(token, opened.NativeSessionId.Value);

        foreach (var epoch in new[] { 5L, 4L })
        {
            var stale = await Assert.ThrowsAsync<AntigravityAdapterException>(() => adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(epoch), token), NoCancel));
            Assert.Equal(NoeErrorCode.StaleEpoch, stale.Error.Code);
        }

        var foreign = await Assert.ThrowsAsync<AntigravityAdapterException>(() => adapter.OpenSessionAsync(Resume(new ThreadId("thread-other"), new OwnerEpoch(9), token), NoCancel));
        Assert.Equal(NoeErrorCode.Conflict, foreign.Error.Code);

        Assert.Equal(1, Count(transport, "session/load"));
        Assert.Null(adapter.GetMcpReadiness(opened)); // the original owner still holds the session.
    });

    [Fact]
    public Task Resume_NewerEpochTakesOver_FencesTheRunningTurnWithoutReplayingHistory() => Bounded(async () =>
    {
        const string token = "agy-ses-takeover";
        int prompts = 0;
        long firstPromptId = 0;
        var transport = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29")],
            "session/load" => [Update(token, """{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"replayed history"}}"""), Ok(Id(frame))],
            // The first prompt is cancelled on takeover; later ones end normally.
            "session/prompt" => Interlocked.Increment(ref prompts) == 1
                ? RecordPrompt(Id(frame), ref firstPromptId)
                : [Ok(Id(frame), """{"stopReason":"end_turn"}""")],
            "session/cancel" => [Ok(Volatile.Read(ref firstPromptId), """{"stopReason":"cancelled"}""")],
            _ => [],
        });
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport));
        await adapter.ProbeAsync(NoCancel);
        var thread = new ThreadId("thread-takeover");
        var old = await adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(1), token), NoCancel);

        var oldEvents = new List<ProviderEvent>();
        var oldTurn = Task.Run(async () =>
        {
            await foreach (var ev in adapter.RunTurnAsync(old, Turn(new RunId("run-old"), "long task"), NoCancel))
                oldEvents.Add(ev);
        });
        await WaitForAsync(() => Count(transport, "session/prompt") == 1);

        var taken = await adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(2), token), NoCancel);
        await oldTurn;

        Assert.Equal(new OwnerEpoch(2), taken.OwnerEpoch);
        Assert.Equal(token, taken.NativeSessionId.Value);
        Assert.Equal(1, Count(transport, "session/load")); // no second load: nothing was replayed into the old turn.
        Assert.Equal(1, Count(transport, "session/cancel"));
        var fenced = Assert.IsType<ProviderEvent.TurnFailed>(Assert.Single(oldEvents));
        Assert.Contains("OwnerEpochMismatch", fenced.Message, StringComparison.Ordinal);
        Assert.DoesNotContain(oldEvents, e => e is ProviderEvent.TextDelta);

        // The old handle is fenced; the new owner runs turns once the superseded turn drains.
        var stale = await CollectAsync(adapter.RunTurnAsync(old, Turn(new RunId("run-stale"), "again"), NoCancel));
        Assert.Equal(ProviderFailureKind.Protocol, Assert.IsType<ProviderEvent.TurnFailed>(Assert.Single(stale)).Failure);
        var fresh = await CollectAsync(adapter.RunTurnAsync(taken, Turn(new RunId("run-new"), "continue"), NoCancel));
        Assert.Equal(TurnStopReason.EndTurn, Assert.IsType<ProviderEvent.TurnCompleted>(Assert.Single(fresh)).StopReason);
        AssertFenced(fresh, thread, new OwnerEpoch(2), new RunId("run-new"));

        static IEnumerable<string> RecordPrompt(long id, ref long target)
        {
            Volatile.Write(ref target, id);
            return [];
        }
    });

    [Fact]
    public Task Resume_TakeOver_DropsLateUpdatesFromSupersededTurn_AndWaitsForDrainBeforeNewTurn() => Bounded(async () =>
    {
        const string token = "agy-ses-drain";
        int prompts = 0;
        long firstPromptId = 0;
        var transport = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29")],
            "session/load" => [Ok(Id(frame))],
            "session/prompt" => Interlocked.Increment(ref prompts) == 1
                ? RecordPrompt(Id(frame), ref firstPromptId)
                : [
                    Update(token, """{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"fresh owner text"}}"""),
                    Ok(Id(frame), """{"stopReason":"end_turn"}"""),
                ],
            _ => [],
        });
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport));
        await adapter.ProbeAsync(NoCancel);
        var thread = new ThreadId("thread-drain");
        var old = await adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(1), token), NoCancel);

        var oldTurn = CollectAsync(adapter.RunTurnAsync(old, Turn(new RunId("run-old"), "old prompt"), NoCancel));
        await WaitForAsync(() => Count(transport, "session/prompt") == 1);

        var taken = await adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(2), token), NoCancel);
        await oldTurn;

        // Start the new owner's turn while the old prompt has not yet answered session/cancel.
        var newTurn = CollectAsync(adapter.RunTurnAsync(taken, Turn(new RunId("run-new"), "new prompt"), NoCancel));
        await Task.Delay(75);
        Assert.Equal(1, Count(transport, "session/prompt")); // New prompt waits for the superseded turn to drain.

        // Late updates from the cancelled old turn must be dropped, never routed into the new owner's turn.
        transport.Inject(Update(token, """{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"late stale text"}}"""));
        transport.Inject(Ok(Volatile.Read(ref firstPromptId), """{"stopReason":"cancelled"}"""));

        var fresh = await newTurn;
        AssertFenced(fresh, thread, new OwnerEpoch(2), new RunId("run-new"));
        Assert.Collection(
            fresh,
            e => Assert.Equal("fresh owner text", Assert.IsType<ProviderEvent.TextDelta>(e).Text),
            e => Assert.Equal(TurnStopReason.EndTurn, Assert.IsType<ProviderEvent.TurnCompleted>(e).StopReason));

        static IEnumerable<string> RecordPrompt(long id, ref long target)
        {
            Volatile.Write(ref target, id);
            return [];
        }
    });

    [Fact]
    public Task Resume_TakeOver_WhenOldPromptDoesNotDrainInTime_RefusesWithRetryableConflict() => Bounded(async () =>
    {
        const string token = "agy-ses-drain-timeout";
        int prompts = 0;
        long firstPromptId = 0;
        var transport = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29")],
            "session/load" => [Ok(Id(frame))],
            "session/prompt" => Interlocked.Increment(ref prompts) == 1
                ? RecordPrompt(Id(frame), ref firstPromptId)
                : [Ok(Id(frame), """{"stopReason":"end_turn"}""")],
            _ => [],
        });
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport), o => o.CancelDrainTimeout = TimeSpan.FromMilliseconds(150));
        await adapter.ProbeAsync(NoCancel);
        var thread = new ThreadId("thread-drain-timeout");
        var old = await adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(1), token), NoCancel);

        var oldTurn = CollectAsync(adapter.RunTurnAsync(old, Turn(new RunId("run-old"), "old prompt"), NoCancel));
        await WaitForAsync(() => Count(transport, "session/prompt") == 1);

        var taken = await adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(2), token), NoCancel);
        await oldTurn;

        var refused = await CollectAsync(adapter.RunTurnAsync(taken, Turn(new RunId("run-blocked"), "too soon"), NoCancel));
        var failed = Assert.IsType<ProviderEvent.TurnFailed>(Assert.Single(refused));
        Assert.True(failed.Retryable);
        Assert.Contains("Conflict", failed.Message, StringComparison.Ordinal);
        Assert.Equal(1, Count(transport, "session/prompt"));

        // Once the old prompt's cancelled response arrives, the new owner can proceed.
        transport.Inject(Ok(Volatile.Read(ref firstPromptId), """{"stopReason":"cancelled"}"""));
        var retried = await CollectAsync(adapter.RunTurnAsync(taken, Turn(new RunId("run-retry"), "now ok"), NoCancel));
        Assert.Equal(TurnStopReason.EndTurn, Assert.IsType<ProviderEvent.TurnCompleted>(Assert.Single(retried)).StopReason);

        static IEnumerable<string> RecordPrompt(long id, ref long target)
        {
            Volatile.Write(ref target, id);
            return [];
        }
    });

    [Fact]
    public async Task ProcessTransport_Close_KillsOrphanedDescendantsEvenAfterProcessAlreadyExited()
    {
        if (!OperatingSystem.IsLinux())
            return;

        // Spawn a background child, print its PID, stay alive briefly so the live snapshot sees it, then crash on its own.
        await using var shell = StartShell("sleep 300 & echo $!; sleep 0.3; exit 1", TimeSpan.FromSeconds(2));
        var child = int.Parse(await FirstLineAsync(shell.Transport), System.Globalization.CultureInfo.InvariantCulture);
        shell.Track(child);
        Assert.True(IsAlive(child));

        // Wait until the parent shell has exited on its own before CloseAsync is ever called.
        await WaitForAsync(() => shell.Transport.IsClosed);
        Assert.True(IsAlive(child), "expected child to remain orphaned after parent crashed");

        await shell.Transport.CloseAsync().WaitAsync(ScenarioBound);

        Assert.True(await WaitUntilDeadAsync(child), "orphaned descendant survived CloseAsync after parent self-exit");
    }

    [Fact]
    public async Task ProcessTransport_Close_WhileStdinWriteIsBlocked_StillKillsProcessAndDescendants()
    {
        if (!OperatingSystem.IsLinux())
            return;

        // Ignore SIGTERM and never read stdin so a large write (> 64 KiB pipe buffer) blocks in StandardInput.WriteAsync.
        await using var shell = StartShell("trap '' TERM; sleep 300 & echo $$ $!; wait", TimeSpan.FromMilliseconds(200));
        var pids = (await FirstLineAsync(shell.Transport)).Split(' ').Select(p => int.Parse(p, System.Globalization.CultureInfo.InvariantCulture)).ToArray();
        foreach (var pid in pids)
            shell.Track(pid);

        var bigLine = new string('a', 512 * 1024);
        var blockedWrite = Task.Run(async () => await shell.Transport.SendLineAsync(bigLine, NoCancel));
        await Task.Delay(150);

        await shell.Transport.CloseAsync().WaitAsync(ScenarioBound);

        foreach (var pid in pids)
            Assert.True(await WaitUntilDeadAsync(pid), $"process {pid} survived CloseAsync while stdin write was blocked");

        // The blocked write must unwind rather than hanging.
        await Assert.ThrowsAnyAsync<Exception>(() => blockedWrite.WaitAsync(ScenarioBound));
    }

    [Fact]
    public async Task Connection_WhenTransportCloseThrowsUnexpectedException_StillFailsPendingRequests()
    {
        var transport = new FaultingCloseTransport();
        var handler = new RecordingClosedHandler();
        await using var connection = new AntigravityAcpConnection(transport, TimeSpan.FromSeconds(10), TimeProvider.System, handler);
        connection.Start();

        var pending = connection.RequestAsync("session/prompt", new JsonObject(), NoCancel, bounded: false);
        await WaitForAsync(() => transport.SentCount == 1);

        // Trigger a protocol fault on the read loop: CloseTransportAsync throws AggregateException, yet Complete(fault) must still fire.
        transport.Inject("{not valid json");

        var response = await pending.WaitAsync(ScenarioBound);
        Assert.IsType<AntigravityProtocolException>(response.ConnectionFault);
        Assert.True(connection.IsClosed);
        Assert.IsType<AntigravityProtocolException>(await handler.ClosedFault.WaitAsync(ScenarioBound));
    }

    [Fact]
    public Task Resume_ThrowingElicitationCancellationCallback_DoesNotLeakTokenOrSkipCancel() => Bounded(async () =>
    {
        const string token = "agy-ses-l4";
        int prompts = 0;
        long firstPromptId = 0;
        var transport1 = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29")],
            "session/load" => [Ok(Id(frame))],
            "session/prompt" => Interlocked.Increment(ref prompts) == 1
                ? RecordPrompt(Id(frame), ref firstPromptId)
                : [Ok(Id(frame), """{"stopReason":"end_turn"}""")],
            "session/cancel" => [Ok(Volatile.Read(ref firstPromptId), """{"stopReason":"cancelled"}""")],
            _ => [],
        });
        var transport2 = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29")],
            "session/load" => [Ok(Id(frame))],
            _ => [],
        });
        var elicitation = new ThrowingCancelCallbackElicitationHandler();
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport1, transport2), elicitationHandler: elicitation);
        await adapter.ProbeAsync(NoCancel);
        var thread = new ThreadId("thread-l4");
        var old = await adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(1), token), NoCancel);

        var oldTurn = CollectAsync(adapter.RunTurnAsync(old, Turn(new RunId("run-l4"), "work"), NoCancel));
        await WaitForAsync(() => Count(transport1, "session/prompt") == 1);

        // Register a throwing callback on the session's ElicitationToken.
        transport1.Inject(ElicitationFrame("el-1", token));
        await elicitation.Started.WaitAsync(ScenarioBound);

        // Takeover cancels elicitations, survives the throwing callback, and still sends session/cancel.
        var taken = await adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(2), token), NoCancel);
        await oldTurn;
        Assert.Equal(new OwnerEpoch(2), taken.OwnerEpoch);
        Assert.Equal(1, Count(transport1, "session/cancel"));

        // Now trigger another elicitation with a throwing callback, drop transport1, and re-open on transport2: token must not leak.
        elicitation.Reset();
        transport1.Inject(ElicitationFrame("el-2", token));
        await elicitation.Started.WaitAsync(ScenarioBound);
        await transport1.CloseAsync();
        await elicitation.Cancelled.WaitAsync(ScenarioBound);

        var reloaded = await adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(3), token), NoCancel);
        Assert.Equal(new OwnerEpoch(3), reloaded.OwnerEpoch);
        Assert.Equal(1, Count(transport2, "session/load"));

        static string ElicitationFrame(string id, string sessionId) =>
            new JsonObject
            {
                ["jsonrpc"] = "2.0",
                ["id"] = id,
                ["method"] = "elicitation/create",
                ["params"] = new JsonObject
                {
                    ["sessionId"] = sessionId,
                    ["mode"] = "form",
                    ["message"] = "hi",
                    ["requestedSchema"] = new JsonObject
                    {
                        ["type"] = "object",
                        ["properties"] = new JsonObject { ["q"] = new JsonObject { ["type"] = "string" } },
                    },
                },
            }.ToJsonString();

        static IEnumerable<string> RecordPrompt(long id, ref long target)
        {
            Volatile.Write(ref target, id);
            return [];
        }
    });

    [Fact]
    public Task OpenSession_WhenReadinessFailsAfterEpochTakeover_DoesNotRemoveNewOwnersSession() => Bounded(async () =>
    {
        const string sid = "agy-ses-l5";
        var transport = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29")],
            "session/new" => [Ok(Id(frame), $$"""{"sessionId":"{{sid}}"}""")],
            "session/prompt" => [Ok(Id(frame), """{"stopReason":"end_turn"}""")],
            _ => [],
        })
        {
            StderrDiagnostics = "I1218 16:00:00.000000 12345 server.go:412] Language server listening on random port at 43210 for HTTP",
        };
        var options = new AntigravityProviderOptions
        {
            InstanceId = InstanceId,
            StateRoot = StateRoot,
            RpcResponseTimeout = TimeSpan.FromSeconds(10),
            AwaitMcpReadinessOnOpen = true,
            ProfileMcpServerNames = ["noe"],
        };
        var readiness = new GatedReadinessClient();
        await using var adapter = new AntigravityProviderAdapter(options, new QueueTransportFactory(transport), readiness, null, TimeProvider.System, null, AmbientHost);
        await adapter.ProbeAsync(NoCancel);
        var thread = new ThreadId("thread-l5");

        var firstOpen = adapter.OpenSessionAsync(OpenRequest(thread, new OwnerEpoch(1)), NoCancel);
        await readiness.Entered.WaitAsync(ScenarioBound);

        // Epoch 2 takes ownership while epoch 1 is still awaiting MCP readiness.
        var epoch2 = await adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(2), sid), NoCancel);
        Assert.Equal(new OwnerEpoch(2), epoch2.OwnerEpoch);

        // Epoch 1's readiness fails: its cleanup must NOT remove epoch 2's session.
        readiness.Fail(new InvalidOperationException("readiness failed for epoch 1"));
        await Assert.ThrowsAsync<InvalidOperationException>(() => firstOpen);

        var events = await CollectAsync(adapter.RunTurnAsync(epoch2, Turn(new RunId("run-l5"), "still alive"), NoCancel));
        Assert.Equal(TurnStopReason.EndTurn, Assert.IsType<ProviderEvent.TurnCompleted>(Assert.Single(events)).StopReason);
    });

    [Fact]
    public Task FenceOwnerEpoch_ClosesActiveTurnFence_RefusingFurtherSteers() => Bounded(async () =>
    {
        const string sid = "agy-ses-l9";
        var transport = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29")],
            "session/new" => [Ok(Id(frame), $$"""{"sessionId":"{{sid}}"}""")],
            _ => [],
        });
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport));
        await adapter.ProbeAsync(NoCancel);
        var thread = new ThreadId("thread-l9");
        var old = await adapter.OpenSessionAsync(OpenRequest(thread, new OwnerEpoch(1)), NoCancel);

        var oldTurn = CollectAsync(adapter.RunTurnAsync(old, Turn(new RunId("run-l9"), "work"), NoCancel));
        await WaitForAsync(() => Count(transport, "session/prompt") == 1);

        var advanced = adapter.FenceOwnerEpoch(old, new OwnerEpoch(2));

        var staleSteer = await Assert.ThrowsAsync<AntigravityAdapterException>(() => adapter.SteerAsync(
            old, new SteerRequest(new CommandId("cmd-old"), "stale steer", DeliveryMode.Steer, []), NoCancel));
        Assert.Equal(NoeErrorCode.StaleEpoch, staleSteer.Error.Code);

        var mismatchSteer = await Assert.ThrowsAsync<AntigravityAdapterException>(() => adapter.SteerAsync(
            advanced, new SteerRequest(new CommandId("cmd-new"), "cross-epoch steer", DeliveryMode.Steer, []), NoCancel));
        Assert.Equal(NoeErrorCode.StaleEpoch, mismatchSteer.Error.Code);

        Assert.Equal(1, Count(transport, "session/prompt")); // Neither steer reached the wire.

        await transport.CloseAsync();
        await oldTurn;
    });

    [Fact]
    public Task TurnTranslator_NonObjectContentInToolCallUpdateOrChunk_DoesNotThrow() => Bounded(async () =>
    {
        const string sid = "agy-ses-l10";
        var transport = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29")],
            "session/new" => [Ok(Id(frame), $$"""{"sessionId":"{{sid}}"}""")],
            "session/prompt" =>
            [
                Update(sid, """{"sessionUpdate":"agent_message_chunk","content":"plain-string-not-object"}"""),
                Update(sid, """{"sessionUpdate":"tool_call","toolCallId":"tc-1","title":"Run grep"}"""),
                Update(sid, """{"sessionUpdate":"tool_call_update","toolCallId":"tc-1","status":"completed","content":[{"content":"string-inner"},{"content":null},{"content":[1,2]},{"content":{"type":"text","text":"summary-ok"}}]}"""),
                Ok(Id(frame), """{"stopReason":"end_turn"}"""),
            ],
            _ => [],
        });
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport));
        await adapter.ProbeAsync(NoCancel);
        var session = await adapter.OpenSessionAsync(OpenRequest(new ThreadId("thread-l10"), new OwnerEpoch(1)), NoCancel);

        var events = await CollectAsync(adapter.RunTurnAsync(session, Turn(new RunId("run-l10"), "check"), NoCancel));

        var completed = Assert.Single(events.OfType<ProviderEvent.ToolCallCompleted>());
        Assert.Equal("summary-ok", completed.ResultSummary);
        Assert.Equal(TurnStopReason.EndTurn, Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]).StopReason);
    });

    [Fact]
    public Task Resume_ReservesTheTokenWhileLoading_AndReleasesItWhenTheLoadFails() => Bounded(async () =>
    {
        const string token = "agy-ses-reserved";
        var holdLoads = true;
        var transport = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29")],
            "session/load" when !Volatile.Read(ref holdLoads) => [Ok(Id(frame))],
            _ => [],
        });
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport));
        await adapter.ProbeAsync(NoCancel);
        var thread = new ThreadId("thread-reserved");

        var loading = adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(1), token), NoCancel);
        await WaitForAsync(() => Count(transport, "session/load") == 1);
        var concurrent = await Assert.ThrowsAsync<AntigravityAdapterException>(() => adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(2), token), NoCancel));
        Assert.Equal(NoeErrorCode.Conflict, concurrent.Error.Code);
        Assert.Equal(1, Count(transport, "session/load"));

        var loadId = transport.Sent.Select(l => JsonNode.Parse(l)!.AsObject()).Single(f => Method(f) == "session/load")["id"]!.GetValue<long>();
        transport.Inject($$$"""{"jsonrpc":"2.0","id":{{{loadId}}},"error":{"code":-32002,"message":"Session not found"}}""");
        await Assert.ThrowsAsync<AntigravityRpcException>(() => loading);

        Volatile.Write(ref holdLoads, false);
        var reopened = await adapter.OpenSessionAsync(Resume(thread, new OwnerEpoch(2), token), NoCancel);
        Assert.Equal(new OwnerEpoch(2), reopened.OwnerEpoch);
    });

    // ---------------------------------------------------------------------------------------------------------------
    // M1, M5, M8: tolerant-but-closed JSON handling
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public Task Responses_WithNullErrorOrNonNumericCode_DoNotTearDownTheConnection() => Bounded(async () =>
    {
        int creates = 0;
        var transport = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29").Replace("\"result\":", "\"error\":null,\"result\":", StringComparison.Ordinal)],
            "session/new" when Interlocked.Increment(ref creates) == 1 =>
                [$$$"""{"jsonrpc":"2.0","id":{{{Id(frame)}}},"error":{"code":"E_BUSY","message":"busy"}}"""],
            "session/new" => [$$"""{"jsonrpc":"2.0","id":{{Id(frame)}},"result":{"sessionId":"agy-ses-m1"},"error":null}"""],
            _ => [],
        });
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport));

        Assert.Equal(ProbeStatus.Ready, (await adapter.ProbeAsync(NoCancel)).Status);
        var rpc = await Assert.ThrowsAsync<AntigravityRpcException>(() => adapter.OpenSessionAsync(OpenRequest(new ThreadId("thread-m1"), new OwnerEpoch(1)), NoCancel));
        Assert.Equal(AcpErrorCodes.InternalError, rpc.Code);
        Assert.False(transport.IsClosed);

        var session = await adapter.OpenSessionAsync(OpenRequest(new ThreadId("thread-m1"), new OwnerEpoch(1)), NoCancel);
        Assert.Equal("agy-ses-m1", session.NativeSessionId.Value);
    });

    [Fact]
    public Task UsageCost_AsStringOrOtherNonNumber_NeverFailsTheTurn() => Bounded(async () =>
    {
        const string sid = "agy-ses-m5";
        var transport = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29")],
            "session/new" => [Ok(Id(frame), $$"""{"sessionId":"{{sid}}"}""")],
            "session/prompt" =>
            [
                Update(sid, """{"sessionUpdate":"usage_update","used":100,"size":1000,"cost":{"amount":"0.01","currency":"USD"}}"""),
                Update(sid, """{"sessionUpdate":"usage_update","used":120,"size":1000,"cost":{"amount":true,"currency":"USD"}}"""),
                Update(sid, """{"sessionUpdate":"usage_update","used":140,"size":1000,"cost":{"amount":{"value":1},"currency":"USD"}}"""),
                Ok(Id(frame), """{"stopReason":"end_turn"}"""),
            ],
            _ => [],
        });
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport));
        await adapter.ProbeAsync(NoCancel);
        var session = await adapter.OpenSessionAsync(OpenRequest(new ThreadId("thread-m5"), new OwnerEpoch(1)), NoCancel);

        var events = await CollectAsync(adapter.RunTurnAsync(session, Turn(new RunId("run-m5"), "cost"), NoCancel));

        var usage = events.OfType<ProviderEvent.UsageUpdated>().ToList();
        Assert.Equal(3, usage.Count);
        Assert.Equal(0.01m, usage[0].Usage.CostUsd);
        Assert.Equal(0.01m, usage[2].Usage.CostUsd); // unusable amounts are ignored, not thrown on.
        Assert.Equal(TurnStopReason.EndTurn, Assert.IsType<ProviderEvent.TurnCompleted>(events[^1]).StopReason);
    });

    [Fact]
    public async Task Handshake_CancelledMidInitialize_DisposesTheConnection()
    {
        var transport = new ManualAcpTransport(_ => []);
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport));
        using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(200));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => adapter.ProbeAsync(cts.Token)).WaitAsync(ScenarioBound);

        Assert.True(transport.IsClosed, "the agy transport leaked after a cancelled handshake");
    }

    [Fact]
    public async Task Handshake_NonNumericProtocolVersion_IsUnsupportedNotACrash()
    {
        var transport = new ManualAcpTransport(frame => Method(frame) == "initialize"
            ? [InitializeResult(Id(frame), "1.5.29").Replace("\"protocolVersion\":2", "\"protocolVersion\":\"2\"", StringComparison.Ordinal)]
            : []);
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport));

        var probe = await adapter.ProbeAsync(NoCancel).WaitAsync(ScenarioBound);

        Assert.Equal(ProbeStatus.UnsupportedVersion, probe.Status);
        Assert.True(transport.IsClosed);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // M4: a steer can never join a turn whose terminal event was decided
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public Task Steer_AtTheTerminalEvent_IsRefused_AndTheNextTurnCanStartImmediately() => Bounded(async () =>
    {
        const string sid = "agy-ses-m4";
        var transport = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29")],
            "session/new" => [Ok(Id(frame), $$"""{"sessionId":"{{sid}}"}""")],
            "session/prompt" =>
            [
                Update(sid, """{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"ok"}}"""),
                Ok(Id(frame), """{"stopReason":"end_turn"}"""),
            ],
            _ => [],
        });
        await using var adapter = CreateAdapter(new QueueTransportFactory(transport));
        await adapter.ProbeAsync(NoCancel);
        var session = await adapter.OpenSessionAsync(OpenRequest(new ThreadId("thread-m4"), new OwnerEpoch(1)), NoCancel);

        AntigravityAdapterException? refused = null;
        List<ProviderEvent>? next = null;
        await foreach (var ev in adapter.RunTurnAsync(session, Turn(new RunId("run-m4"), "first"), NoCancel))
        {
            if (ev is not ProviderEvent.TurnCompleted)
                continue;
            refused = await Assert.ThrowsAsync<AntigravityAdapterException>(() => adapter.SteerAsync(
                session, new SteerRequest(new CommandId("cmd-late-steer"), "too late", DeliveryMode.Steer, []), NoCancel));
            next = await CollectAsync(adapter.RunTurnAsync(session, Turn(new RunId("run-m4-next"), "second"), NoCancel));
        }

        Assert.Equal(NoeErrorCode.Conflict, refused!.Error.Code);
        Assert.Equal(2, Count(transport, "session/prompt")); // the two turns only: the late steer never reached the agent.
        Assert.IsType<ProviderEvent.TurnCompleted>(next![^1]);
    });

    // ---------------------------------------------------------------------------------------------------------------
    // M2: fs/read_text_file opens one handle, no links, regular files only, bounded
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public async Task ClientFileReads_RefuseFifosDirectoriesOversizeAndLinkedDirectories()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS())
            return;

        var root = Directory.CreateTempSubdirectory("noe-e07-fs2-");
        try
        {
            var workspace = Directory.CreateDirectory(Path.Combine(root.FullName, "ws")).FullName;
            var outsideDir = Directory.CreateDirectory(Path.Combine(root.FullName, "outside")).FullName;
            await File.WriteAllTextAsync(Path.Combine(outsideDir, "secret.txt"), "sk-replay-redacted-outside");
            Directory.CreateDirectory(Path.Combine(workspace, "sub"));
            await File.WriteAllTextAsync(Path.Combine(workspace, "sub", "exact.txt"), new string('x', 16));
            await File.WriteAllTextAsync(Path.Combine(workspace, "big.txt"), new string('x', 17));
            Directory.CreateSymbolicLink(Path.Combine(workspace, "linked"), outsideDir);
            var fifo = Path.Combine(workspace, "pipe");
            var mkfifoStart = new ProcessStartInfo("mkfifo") { UseShellExecute = false };
            mkfifoStart.ArgumentList.Add(fifo);
            using (var mkfifo = Process.Start(mkfifoStart)!)
                await mkfifo.WaitForExitAsync().WaitAsync(ScenarioBound);
            Assert.True(File.Exists(fifo));

            var (adapter, transport) = await OpenFileReadSessionAsync(workspace, maxBytes: 16);
            await using (adapter)
            {
                var exact = await ReadFileAsync(transport, "e1", Path.Combine(workspace, "sub", "exact.txt"));
                Assert.Equal(new string('x', 16), exact["result"]!["content"]!.GetValue<string>());

                foreach (var (id, path) in new[]
                {
                    ("e2", fifo),
                    ("e3", Path.Combine(workspace, "sub")),
                    ("e4", Path.Combine(workspace, "big.txt")),
                    ("e5", Path.Combine(workspace, "linked", "secret.txt")),
                })
                {
                    var refused = await ReadFileAsync(transport, id, path);
                    Assert.Equal(AcpErrorCodes.InvalidParams, refused["error"]!["code"]!.GetValue<int>());
                    Assert.DoesNotContain("sk-replay-redacted-outside", refused.ToJsonString(), StringComparison.Ordinal);
                }

                var missing = await ReadFileAsync(transport, "e6", Path.Combine(workspace, "sub", "missing.txt"));
                Assert.Equal(AcpErrorCodes.ResourceNotFound, missing["error"]!["code"]!.GetValue<int>());
            }
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task ClientFileReads_NeverLeakThroughADirectorySwappedForALinkMidRequest()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS())
            return;

        var root = Directory.CreateTempSubdirectory("noe-e07-race-");
        try
        {
            var workspace = Directory.CreateDirectory(Path.Combine(root.FullName, "ws")).FullName;
            var outsideDir = Directory.CreateDirectory(Path.Combine(root.FullName, "outside")).FullName;
            await File.WriteAllTextAsync(Path.Combine(outsideDir, "secret.txt"), "sk-replay-redacted-outside");
            var race = Path.Combine(workspace, "race");

            var (adapter, transport) = await OpenFileReadSessionAsync(workspace, maxBytes: 1024);
            await using (adapter)
            {
                using var stop = new CancellationTokenSource();
                var swapper = Task.Run(() =>
                {
                    while (!stop.IsCancellationRequested)
                    {
                        Directory.CreateDirectory(race);
                        File.WriteAllText(Path.Combine(race, "secret.txt"), "inside");
                        Directory.Delete(race, recursive: true);
                        Directory.CreateSymbolicLink(race, outsideDir);
                        File.Delete(race);
                    }
                });

                var responses = new List<JsonObject>();
                for (int i = 0; i < 300; i++)
                    responses.Add(await ReadFileAsync(transport, $"race-{i}", Path.Combine(race, "secret.txt")));
                await stop.CancelAsync();
                await swapper.WaitAsync(ScenarioBound);

                Assert.All(responses, r => Assert.DoesNotContain("sk-replay-redacted-outside", r.ToJsonString(), StringComparison.Ordinal));
            }
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    // ---------------------------------------------------------------------------------------------------------------
    // M7: MCP readiness failures never escape as exceptions or leave a session behind
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public async Task McpReadiness_BodyReadFailureOrStall_IsRetryableFailure()
    {
        var names = new[] { "noe" };
        using (var broken = new AntigravityMcpReadinessClient(null, new StreamHandler(() => new FaultingStream(stall: false))))
        {
            var snapshot = await broken.ProbeOnceAsync(new Uri("http://127.0.0.1:43210/"), names, NoCancel).WaitAsync(ScenarioBound);
            Assert.Equal(AntigravityMcpReadinessOutcome.Failed, snapshot.Outcome);
            Assert.True(snapshot.Retryable);
            Assert.Equal(200, snapshot.HttpStatus);
        }

        var options = new AntigravityMcpReadinessOptions { RequestTimeout = TimeSpan.FromMilliseconds(200) };
        using (var stalled = new AntigravityMcpReadinessClient(options, new StreamHandler(() => new FaultingStream(stall: true))))
        {
            var snapshot = await stalled.ProbeOnceAsync(new Uri("http://127.0.0.1:43210/"), names, NoCancel).WaitAsync(ScenarioBound);
            Assert.Equal(AntigravityMcpReadinessOutcome.Failed, snapshot.Outcome);
            Assert.True(snapshot.Retryable);
            Assert.Contains("timed out", snapshot.Error, StringComparison.Ordinal);
        }
    }

    [Fact]
    public Task OpenSession_WhenReadinessThrows_DoesNotLeaveTheSessionRegistered() => Bounded(async () =>
    {
        const string sid = "agy-ses-m7";
        var transport = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29")],
            "session/new" => [Ok(Id(frame), $$"""{"sessionId":"{{sid}}"}""")],
            _ => [],
        })
        {
            StderrDiagnostics = "I1218 16:00:00.000000 12345 server.go:412] Language server listening on random port at 43210 for HTTP",
        };
        var options = new AntigravityProviderOptions
        {
            InstanceId = InstanceId,
            StateRoot = StateRoot,
            RpcResponseTimeout = TimeSpan.FromSeconds(10),
            AwaitMcpReadinessOnOpen = true,
            ProfileMcpServerNames = ["noe"],
        };
        var readiness = new ThrowingReadinessClient(new InvalidOperationException("readiness exploded"));
        await using var adapter = new AntigravityProviderAdapter(options, new QueueTransportFactory(transport), readiness, null, TimeProvider.System, null, AmbientHost);
        await adapter.ProbeAsync(NoCancel);
        var thread = new ThreadId("thread-m7");

        await Assert.ThrowsAsync<InvalidOperationException>(() => adapter.OpenSessionAsync(OpenRequest(thread, new OwnerEpoch(1)), NoCancel));

        Assert.Equal(1, readiness.Calls);
        var ghost = new ProviderSession(InstanceId, adapter.Generation, thread, new OwnerEpoch(1), new ProviderThreadId(sid), sid, DateTimeOffset.UnixEpoch);
        var notOpen = Assert.Throws<AntigravityAdapterException>(() => adapter.GetMcpReadiness(ghost));
        Assert.Equal(NoeErrorCode.NotFound, notOpen.Error.Code);
    });

    // ---------------------------------------------------------------------------------------------------------------
    // Helpers
    // ---------------------------------------------------------------------------------------------------------------

    private static string Method(JsonObject frame) => frame["method"]?.GetValue<string>() ?? string.Empty;

    private static long Id(JsonObject frame) => frame["id"]!.GetValue<long>();

    private static string Ok(long id, string result = "{}") => $$"""{"jsonrpc":"2.0","id":{{id}},"result":{{result}}}""";

    private static string Update(string sessionId, string update) =>
        $$$"""{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"{{{sessionId}}}","update":{{{update}}}}}""";

    private static int Count(ManualAcpTransport transport, string method) =>
        transport.Sent.Count(l => l.Contains($"\"method\":\"{method}\"", StringComparison.Ordinal));

    private static OpenSessionRequest Resume(ThreadId thread, OwnerEpoch epoch, string token) =>
        OpenRequest(thread, epoch) with { ResumeToken = token };

    private static async Task WaitForAsync(Func<bool> condition)
    {
        var deadline = DateTime.UtcNow + ScenarioBound;
        while (!condition())
        {
            if (DateTime.UtcNow > deadline)
                throw new TimeoutException("Condition not reached.");
            await Task.Delay(10);
        }
    }

    private static async Task<(AntigravityProviderAdapter Adapter, ManualAcpTransport Transport)> OpenFileReadSessionAsync(string workspace, int maxBytes)
    {
        var transport = new ManualAcpTransport(frame => Method(frame) switch
        {
            "initialize" => [InitializeResult(Id(frame), "1.5.29")],
            "session/new" => [Ok(Id(frame), """{"sessionId":"agy-ses-fs2"}""")],
            _ => [],
        });
        var adapter = CreateAdapter(new QueueTransportFactory(transport), o => o.MaxClientFileReadBytes = maxBytes);
        await adapter.ProbeAsync(NoCancel);
        await adapter.OpenSessionAsync(OpenRequest(new ThreadId("thread-fs2"), new OwnerEpoch(1), workspace), NoCancel);
        return (adapter, transport);
    }

    private static async Task<JsonObject> ReadFileAsync(ManualAcpTransport transport, string id, string path)
    {
        transport.Inject($$$"""{"jsonrpc":"2.0","id":"{{{id}}}","method":"fs/read_text_file","params":{"sessionId":"agy-ses-fs2","path":{{{JsonSerializer.Serialize(path)}}}}}""");
        return await transport.WaitForResponseAsync(id).WaitAsync(ScenarioBound);
    }

    private static ShellProcess StartShell(string script, TimeSpan grace)
    {
        var directory = Directory.CreateTempSubdirectory("noe-e07-proc-").FullName;
        var environment = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["PATH"] = Environment.GetEnvironmentVariable("PATH") ?? "/usr/bin:/bin",
        };
        var transport = ProcessAntigravityAcpTransport.Start(new AntigravityAcpLaunchSpec("/bin/sh", ["-c", script], directory, environment, [], grace));
        return new ShellProcess(transport, directory);
    }

    private static async Task<string> FirstLineAsync(IAntigravityAcpTransport transport)
    {
        using var cts = new CancellationTokenSource(ScenarioBound);
        await foreach (var line in transport.ReadLinesAsync(cts.Token))
            return line;
        throw new InvalidOperationException("The process closed stdout without writing a line.");
    }

    private static bool IsAlive(int pid)
    {
        try
        {
            var stat = File.ReadAllText($"/proc/{pid}/stat");
            return stat[stat.LastIndexOf(')') + 2] is not ('Z' or 'X');
        }
        catch (IOException)
        {
            return false;
        }
    }

    private static async Task<bool> WaitUntilDeadAsync(int pid)
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(10);
        while (IsAlive(pid))
        {
            if (DateTime.UtcNow > deadline)
                return false;
            await Task.Delay(25);
        }

        return true;
    }

    /// <summary>A real shell child; disposal closes the transport and SIGKILLs anything the test left alive.</summary>
    private sealed class ShellProcess(ProcessAntigravityAcpTransport transport, string directory) : IAsyncDisposable
    {
        private readonly List<int> _tracked = [];

        public ProcessAntigravityAcpTransport Transport { get; } = transport;

        public void Track(int pid) => _tracked.Add(pid);

        public async ValueTask DisposeAsync()
        {
            await Transport.DisposeAsync();
            foreach (var pid in _tracked)
            {
                try
                {
                    if (IsAlive(pid))
                        Process.GetProcessById(pid).Kill();
                }
                catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception)
                {
                }
            }

            try
            {
                Directory.Delete(directory, recursive: true);
            }
            catch (IOException)
            {
            }
        }
    }

    /// <summary>A transport whose CloseAsync completes only when released; counts DisposeAsync calls.</summary>
    private sealed class GatedCloseTransport : IAntigravityAcpTransport
    {
        private readonly TaskCompletionSource _gate = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource _eof = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _disposals;

        public bool IsClosed { get; private set; }

        public string StderrDiagnostics => string.Empty;

        public int Disposals => Volatile.Read(ref _disposals);

        public void ReleaseClose() => _gate.TrySetResult();

        public ValueTask SendLineAsync(string jsonLine, CancellationToken ct) => ValueTask.CompletedTask;

        public async IAsyncEnumerable<string> ReadLinesAsync([System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
        {
            await _eof.Task.WaitAsync(ct);
            yield break;
        }

        public async Task CloseAsync(CancellationToken ct = default)
        {
            IsClosed = true;
            await _gate.Task;
            _eof.TrySetResult();
        }

        public async ValueTask DisposeAsync()
        {
            await CloseAsync();
            Interlocked.Increment(ref _disposals);
        }
    }

    private sealed class NullClientHandler : IAcpClientHandler
    {
        public void OnNotification(string method, JsonElement parameters)
        {
        }

        public Task<JsonNode?> OnRequestAsync(string method, JsonElement parameters, CancellationToken ct) => Task.FromResult<JsonNode?>(null);

        public void OnClosed(Exception? fault)
        {
        }
    }

    private sealed class ThrowingReadinessClient(Exception error) : IMcpReadinessClient
    {
        private int _calls;

        public int Calls => Volatile.Read(ref _calls);

        public Task<AntigravityMcpReadinessSnapshot> ProbeOnceAsync(Uri baseUri, IReadOnlyList<string> serverNames, CancellationToken ct) =>
            Task.FromException<AntigravityMcpReadinessSnapshot>(error);

        public Task<AntigravityMcpReadinessResult> WaitUntilSettledAsync(Uri baseUri, IReadOnlyList<string> serverNames, CancellationToken ct)
        {
            Interlocked.Increment(ref _calls);
            return Task.FromException<AntigravityMcpReadinessResult>(error);
        }
    }

    /// <summary>Answers 200 application/json whose body stream faults (or never yields) mid-read.</summary>
    private sealed class StreamHandler(Func<Stream> body) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var content = new StreamContent(body());
            content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = content, RequestMessage = request });
        }
    }

    private sealed class FaultingStream(bool stall) : Stream
    {
        public override bool CanRead => true;

        public override bool CanSeek => false;

        public override bool CanWrite => false;

        public override long Length => throw new NotSupportedException();

        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }

        public override void Flush()
        {
        }

        public override int Read(byte[] buffer, int offset, int count) => throw new IOException("connection reset");

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (!stall)
                throw new IOException("connection reset");
            await Task.Delay(Timeout.Infinite, cancellationToken);
            return 0;
        }

        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();

        public override void SetLength(long value) => throw new NotSupportedException();

        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    private sealed class FaultingCloseTransport : IAntigravityAcpTransport
    {
        private readonly System.Threading.Channels.Channel<string> _inbound = System.Threading.Channels.Channel.CreateUnbounded<string>();
        private int _sent;

        public bool IsClosed { get; private set; }

        public string StderrDiagnostics => string.Empty;

        public int SentCount => Volatile.Read(ref _sent);

        public void Inject(string line) => _inbound.Writer.TryWrite(line);

        public ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
        {
            Interlocked.Increment(ref _sent);
            return ValueTask.CompletedTask;
        }

        public async IAsyncEnumerable<string> ReadLinesAsync([System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
        {
            await foreach (var line in _inbound.Reader.ReadAllAsync(ct))
                yield return line;
        }

        public Task CloseAsync(CancellationToken ct = default)
        {
            IsClosed = true;
            _inbound.Writer.TryComplete();
            throw new AggregateException(new InvalidOperationException("Process.Kill(entireProcessTree: true) failed"));
        }

        public ValueTask DisposeAsync()
        {
            IsClosed = true;
            _inbound.Writer.TryComplete();
            return ValueTask.CompletedTask;
        }
    }

    private sealed class RecordingClosedHandler : IAcpClientHandler
    {
        private readonly TaskCompletionSource<Exception?> _closed = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task<Exception?> ClosedFault => _closed.Task;

        public void OnNotification(string method, JsonElement parameters)
        {
        }

        public Task<JsonNode?> OnRequestAsync(string method, JsonElement parameters, CancellationToken ct) => Task.FromResult<JsonNode?>(null);

        public void OnClosed(Exception? fault) => _closed.TrySetResult(fault);
    }

    private sealed class ThrowingCancelCallbackElicitationHandler : Noe.Provider.Antigravity.Elicitation.IAntigravityElicitationHandler
    {
        private TaskCompletionSource _started = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private TaskCompletionSource _cancelled = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task Started => _started.Task;

        public Task Cancelled => _cancelled.Task;

        public void Reset()
        {
            _started = new(TaskCreationOptions.RunContinuationsAsynchronously);
            _cancelled = new(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        public async Task<Noe.Provider.Antigravity.Elicitation.AntigravityElicitationResponse> HandleAsync(
            Noe.Provider.Antigravity.Elicitation.AntigravityElicitationRequest request, CancellationToken ct)
        {
            var cancelled = _cancelled;
            using var reg = ct.Register(() =>
            {
                cancelled.TrySetResult();
                throw new InvalidOperationException("elicitation cancel callback boom");
            });
            _started.TrySetResult();
            await Task.Delay(Timeout.Infinite, ct);
            return Noe.Provider.Antigravity.Elicitation.AntigravityElicitationResponse.Cancel();
        }
    }

    private sealed class GatedReadinessClient : IMcpReadinessClient
    {
        private readonly TaskCompletionSource _entered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private readonly TaskCompletionSource<AntigravityMcpReadinessResult> _gate = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public Task Entered => _entered.Task;

        public void Fail(Exception error) => _gate.TrySetException(error);

        public Task<AntigravityMcpReadinessSnapshot> ProbeOnceAsync(Uri baseUri, IReadOnlyList<string> serverNames, CancellationToken ct) =>
            throw new NotSupportedException();

        public Task<AntigravityMcpReadinessResult> WaitUntilSettledAsync(Uri baseUri, IReadOnlyList<string> serverNames, CancellationToken ct)
        {
            _entered.TrySetResult();
            return _gate.Task;
        }
    }
}
