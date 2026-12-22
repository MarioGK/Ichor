using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text.Json;
using Noe.Host.Agents.Providers;

namespace Noe.Host.Agents.Servers;

/// <summary>
/// Runs work on this machine for a coordinator: model calls and project file tools. It keeps no account, no history and
/// no queue. A credential exists only inside the private folder of the call that uses it.
/// </summary>
internal sealed class WorkerRuntime
{
    private readonly string _state;
    private readonly NativeCliOptions _options;
    private readonly string _version;
    private readonly ILogger? _logger;
    private readonly TimeSpan _statsInterval;
    private readonly WorkerFiles _files;
    private readonly WorkerMachine _machine = new();
    private readonly NativeHttpModelProvider _http = new();
    private readonly GeminiModelClient _gemini = new();
    private readonly CancellationTokenSource _drain = new();
    private int _calls;

    public WorkerRuntime(string state, NativeCliOptions? options = null, string version = "dev", ILogger? logger = null, TimeSpan? statsInterval = null)
    {
        _state = Path.GetFullPath(state);
        _options = options ?? NativeCliOptions.FromEnvironment();
        _version = version;
        _logger = logger;
        _statsInterval = statsInterval ?? TimeSpan.FromSeconds(4);
        WorkerFiles.CreatePrivate(_state);
        // A killed process can leave a call's private folder behind.
        try { if (Directory.Exists(CallsRoot)) Directory.Delete(CallsRoot, recursive: true); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        WorkerFiles.CreatePrivate(CallsRoot);
        _files = new(_state);
    }

    private string CallsRoot => Path.Combine(_state, "calls");

    public int RunningCalls => Volatile.Read(ref _calls);

    /// <summary>Takes no new work. Running calls finish.</summary>
    public void Drain() => _drain.Cancel();

    public bool Draining => _drain.IsCancellationRequested;

    public WorkerHello Hello() => new(ServerProtocol.Version, _version,
        OperatingSystem.IsMacOS() ? "macos" : OperatingSystem.IsWindows() ? "windows" : "linux",
        System.Runtime.InteropServices.RuntimeInformation.OSArchitecture.ToString().ToLowerInvariant(),
        Environment.ProcessorCount, InstalledClis());

    private NativeCliKind[] InstalledClis()
    {
        var homes = new NativeCliAccountHomes(_ => _state);
        NativeCliModelClient[] clients = [new CodexCliModelClient(homes, _options), new ClaudeCodeCliModelClient(homes, _options), new OpenCodeCliModelClient(homes, _options)];
        return clients.Where(c => c.ResolveExecutable() is not null).Select(c => c.Cli).ToArray();
    }

    /// <summary>Serves one connection until it ends, or until a drain has finished the last call.</summary>
    public async Task ServeAsync(WebSocket socket, CancellationToken ct)
    {
        using var link = new ServerLink(socket);
        using var life = CancellationTokenSource.CreateLinkedTokenSource(ct, link.Closed);
        var calls = new ConcurrentDictionary<long, CancellationTokenSource>();
        var running = new ConcurrentDictionary<long, Task>();
        await link.SendAsync(ServerProtocol.Hello, 0, Hello(), ct: ct);
        var report = ReportAsync(link, running, life.Token);
        try
        {
            await foreach (var frame in link.ReadAsync(ct))
            {
                switch (frame.Type)
                {
                    case ServerProtocol.Blob:
                        _files.Receive(frame.Read<BlobHeader>(), frame.Payload);
                        break;
                    case ServerProtocol.Cancel:
                        if (calls.TryGetValue(frame.Call, out var stop)) Cancel(stop);
                        break;
                    case ServerProtocol.Model or ServerProtocol.File:
                        var cancel = CancellationTokenSource.CreateLinkedTokenSource(life.Token);
                        calls[frame.Call] = cancel;
                        running[frame.Call] = Task.Run(async () =>
                        {
                            Interlocked.Increment(ref _calls);
                            try { await RunAsync(link, frame, cancel.Token); }
                            finally
                            {
                                Interlocked.Decrement(ref _calls);
                                calls.TryRemove(frame.Call, out _);
                                running.TryRemove(frame.Call, out _);
                                cancel.Dispose();
                            }
                        }, CancellationToken.None);
                        break;
                }
            }
        }
        finally
        {
            link.Close();
            foreach (var cancel in calls.Values) Cancel(cancel);
            await Task.WhenAll(running.Values.Append(report)).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }

        static void Cancel(CancellationTokenSource source)
        {
            try { source.Cancel(); }
            catch (ObjectDisposedException) { }
        }
    }

    private async Task ReportAsync(ServerLink link, ConcurrentDictionary<long, Task> running, CancellationToken ct)
    {
        var announced = false;
        try
        {
            while (!ct.IsCancellationRequested)
            {
                if (Draining && !announced)
                {
                    announced = true;
                    await link.SendAsync(ServerProtocol.Draining, ct: ct);
                    // Work that was already on its way still arrives. Give it a moment before looking for an idle point.
                    await Task.Delay(TimeSpan.FromSeconds(1), ct);
                }
                if (announced && running.IsEmpty)
                {
                    await link.CloseGracefullyAsync("done");
                    return;
                }
                await link.SendAsync(ServerProtocol.Stats, 0, await _machine.ReadAsync(_state, ct), ct: ct);
                if (announced) await Task.Delay(TimeSpan.FromSeconds(1), ct);
                else
                {
                    using var wake = CancellationTokenSource.CreateLinkedTokenSource(ct, _drain.Token);
                    await Task.Delay(_statsInterval, wake.Token).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
                }
            }
        }
        catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or IOException) { }
    }

    private async Task RunAsync(ServerLink link, ServerFrame frame, CancellationToken ct)
    {
        CallFailure failure;
        try
        {
            if (frame.Type == ServerProtocol.File) await FileAsync(link, frame, ct);
            else await ModelAsync(link, frame, ct);
            return;
        }
        catch (NoeModelException ex) { failure = new(ex.Kind, ex.Message, ex.RetryAfter?.TotalSeconds); }
        catch (Exception ex) when (ct.IsCancellationRequested || ex is WebSocketException) { return; }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger?.LogError(ex, "A {Type} call failed", frame.Type);
            failure = new(NoeModelErrorKind.Transient, "The server could not run this step.");
        }
        try { await link.SendAsync(ServerProtocol.Fail, frame.Call, failure, ct: ct); }
        catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or IOException) { }
    }

    private RequestBlobs Requests(ServerLink link, long call) =>
        (ids, ct) => link.SendAsync(ServerProtocol.Need, call, new NeedBlobs(ids), ct: ct);

    private async Task FileAsync(ServerLink link, ServerFrame frame, CancellationToken ct)
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(TimeSpan.FromMinutes(10));
        var (result, written) = await _files.RunAsync(frame.Read<FileCall>(), Requests(link, frame.Call), deadline.Token);
        await link.SendAsync(ServerProtocol.Done, frame.Call, result, written, ct);
    }

    private async Task ModelAsync(ServerLink link, ServerFrame frame, CancellationToken ct)
    {
        var call = frame.Read<ModelCall>();
        if ((await _files.FetchAsync(call.Attachments, Requests(link, frame.Call), ct)).Count > 0)
            throw new NoeModelException(NoeModelErrorKind.InvalidRequest, "An attachment is no longer available.");
        var request = new NoeModelRequest(call.Endpoint, new(call.Secret), call.SystemPrompt, call.Messages.Select(Localize).ToArray(),
            call.Tools, call.MaxOutputTokens, call.CacheKey, call.ReasoningEffort, call.FailFastOnRateLimit);

        var home = Path.Combine(CallsRoot, Guid.NewGuid().ToString("N"));
        WorkerFiles.CreatePrivate(home);
        try
        {
            var client = Client(call, home, limits => _ = SendLimitsAsync(link, frame.Call, limits, ct));
            await foreach (var item in client.StreamAsync(request, ct))
                await link.SendAsync(ServerProtocol.Event, frame.Call, new EventBox(item), ct: ct);
        }
        finally
        {
            try { Directory.Delete(home, recursive: true); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { _logger?.LogWarning(ex, "Could not delete a call folder"); }
        }
        // Finished only once its sign-in is gone from this machine.
        await link.SendAsync(ServerProtocol.Done, frame.Call, ct: ct);
    }

    private NoeChatMessage Localize(NoeChatMessage message) => message.Parts.Any(p => p is NoeContentPart.File)
        ? message with { Parts = message.Parts.Select(p => p is NoeContentPart.File f ? f with { Path = _files.Attachment(f.Path) } : p).ToArray() }
        : message;

    private INoeModelClient Client(ModelCall call, string home, Action<JsonElement> onLimits)
    {
        if (ServerCredentials.CliOf(call.Endpoint) is not { } cli)
            return _http.Supports(call.Endpoint) ? _http : _gemini;

        var homes = new NativeCliAccountHomes(_ => home);
        if (call.Login is { } login && call.Endpoint.WorkspaceId is { } workspace)
        {
            if (login.Cli != cli || Path.IsPathRooted(login.Path) || login.Path.Split('/').Contains(".."))
                throw new NoeModelException(NoeModelErrorKind.InvalidRequest, "The sign-in does not match this call.");
            var file = Path.Combine(homes.EnsureHome(workspace, cli), login.Path);
            WorkerFiles.CreatePrivate(Path.GetDirectoryName(file)!);
            var create = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write };
            if (!OperatingSystem.IsWindows()) create.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            using var stream = new FileStream(file, create);
            stream.Write(System.Text.Encoding.UTF8.GetBytes(login.Content));
        }
        var options = call.ReportLimits ? _options with { FrameObserver = Limits } : _options;
        return cli switch
        {
            NativeCliKind.Codex => new CodexCliModelClient(homes, options),
            NativeCliKind.ClaudeCode => new ClaudeCodeCliModelClient(homes, options),
            NativeCliKind.OpenCode => new OpenCodeCliModelClient(homes, options),
            _ => throw new NoeModelException(NoeModelErrorKind.ModelUnavailable, "This subscription cannot run on a server."),
        };

        void Limits(JsonElement frame)
        {
            if (frame.TryGetProperty("type", out var type) && type.ValueKind == JsonValueKind.String && type.GetString() == "rate_limit_event")
                onLimits(frame.Clone());
        }
    }

    private static async Task SendLimitsAsync(ServerLink link, long call, JsonElement limits, CancellationToken ct)
    {
        try { await link.SendAsync(ServerProtocol.Frame, call, limits, ct: ct); }
        catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or IOException) { }
    }

    /// <summary>Deletes unused project copies and content every half hour.</summary>
    public async Task CleanLoopAsync(CancellationToken ct)
    {
        try
        {
            while (true)
            {
                await Task.Delay(TimeSpan.FromMinutes(30), ct);
                await _files.CleanAsync(ct);
            }
        }
        catch (OperationCanceledException) { }
    }
}
