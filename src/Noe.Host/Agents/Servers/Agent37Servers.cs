using System.Formats.Tar;
using System.IO.Compression;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Host.Agents.Providers;
using Noe.Host.Cli.Core;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.Budget;

namespace Noe.Host.Agents.Servers;

internal sealed record Agent37ServersOptions
{
    /// <summary>How long work must wait for room before another server is started.</summary>
    public TimeSpan StartAfter { get; init; } = TimeSpan.FromSeconds(15);

    /// <summary>An idle server sleeps after this time. Sleeping servers only cost their disk.</summary>
    public TimeSpan SleepAfter { get; init; } = TimeSpan.FromMinutes(10);

    public TimeSpan DeleteAfter { get; init; } = TimeSpan.FromHours(24);

    /// <summary>A running server that never becomes reachable is deleted after this time.</summary>
    public TimeSpan UnreachableLimit { get; init; } = TimeSpan.FromMinutes(10);

    public TimeSpan Tick { get; init; } = TimeSpan.FromSeconds(5);
    public TimeSpan Refresh { get; init; } = TimeSpan.FromMinutes(1);
    public TimeSpan RetryAfterFailure { get; init; } = TimeSpan.FromMinutes(1);
    public TimeSpan BuildPoll { get; init; } = TimeSpan.FromSeconds(10);
    public TimeSpan BuildLimit { get; init; } = TimeSpan.FromMinutes(50);

    /// <summary>Four cores are what Agent 37 offers with enough memory for them at its lowest rate.</summary>
    public SandboxPoolConfig Pool { get; init; } =
        new("noe-worker", SandboxPoolType.Default, "us", new SandboxShape(4, 16), DiskGb: 12);

    /// <summary>CLI calls one such server takes, used to start several at once for a large mission.</summary>
    public int CallsPerServer { get; init; } = 12;
}

/// <summary>Opens the connection to a started server. Tests replace it.</summary>
internal delegate Task<WebSocket> ConnectServer(Uri address, string apiKey, string token, CancellationToken ct);

/// <summary>
/// Starts servers on Agent 37 while work waits for room on the connected ones, and stops them again when they are idle.
/// The number of servers has no fixed limit. The monthly sandbox budget and the Agent 37 account decide how many can run.
/// Which servers exist is always read back from Agent 37, so a coordinator restart loses none of them.
/// </summary>
internal sealed class Agent37Servers(ServerPool pool, Agent37ManagementClient api, Agent37ClientOptions client,
    ISandboxBudgetService budget, string node, string contextFolder, string stateFile, string version,
    ConnectServer? connect = null, Agent37ServersOptions? options = null, TimeProvider? time = null,
    ILogger<Agent37Servers>? logger = null) : BackgroundService
{
    internal const string TemplateName = "noe-worker";
    private const string RoleKey = "noe_role", RoleValue = "worker", NodeKey = "noe_node", WorkspaceKey = "noe_workspace",
        ProtocolKey = "noe_protocol";

    /// <summary>What docker/noe-worker.Containerfile installs. Other CLIs only run on servers that have them.</summary>
    private static readonly NativeCliKind[] Clis = [NativeCliKind.Codex, NativeCliKind.ClaudeCode];

    private readonly Agent37ServersOptions _options = options ?? new();
    private readonly TimeProvider _time = time ?? TimeProvider.System;
    private readonly ConnectServer _connect = connect ?? ConnectAsync;
    private readonly Lock _gate = new();
    private readonly Dictionary<string, Machine> _machines = new(StringComparer.Ordinal);
    private readonly Dictionary<WorkspaceId, int> _creating = [];
    private DateTimeOffset _refreshAt, _retryAt, _accruedAt;
    private Task? _build;
    private HashSet<WorkspaceId> _announced = [];

    /// <summary>One server as last seen, and the connection to it.</summary>
    private sealed class Machine(Agent37Instance instance, WorkspaceId workspace)
    {
        public Agent37Instance Instance = instance;
        public WorkspaceId Workspace { get; } = workspace;
        public Task? Connection;
        public bool Connected => Connection is { IsCompleted: false };
        public bool Busy;
        public DateTimeOffset? UnreachableSince;
        public ServerIdentity Identity => new(Workspace, "agent37-" + Instance.Id, Instance.Name ?? "agent37-" + Instance.Id, Managed: true);
    }

    /// <summary>The template that exists, and the coordinator version it was built from.</summary>
    internal sealed record Template(string Version, int Protocol);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        _accruedAt = _time.GetUtcNow();
        while (!stoppingToken.IsCancellationRequested)
        {
            try { await TickAsync(stoppingToken); }
            catch (Exception ex) when (!stoppingToken.IsCancellationRequested && ex is not OutOfMemoryException)
            {
                _retryAt = _time.GetUtcNow() + _options.RetryAfterFailure;
                Report(Explain(ex), ex);
            }
            await Task.Delay(_options.Tick, _time, stoppingToken).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }
    }

    internal async Task TickAsync(CancellationToken ct)
    {
        var now = _time.GetUtcNow();
        var demand = pool.Demand(Clis).Where(d => d.LongestWait >= _options.StartAfter).ToArray();
        if (now < _retryAt) return;
        if (now >= _refreshAt || demand.Length > 0)
        {
            if (ApiKey() is null)
            {
                pool.Notice = "Add an Agent 37 API key in Settings to start more servers when the connected ones are full.";
                _refreshAt = now + (demand.Length > 0 ? _options.Tick : _options.Refresh);
                return;
            }
            await RefreshAsync(ct);
            _refreshAt = now + _options.Refresh;
            await AccrueAsync(now, ct);
            // The first burst of work should not have to wait for the image.
            if (File.Exists(Path.Combine(contextFolder, "Dockerfile")) && ReadTemplate()?.Protocol != ServerProtocol.Version) StartBuild(ct);
            else if (_build is null or { IsCompletedSuccessfully: true }) pool.Notice = null;
        }

        foreach (var machine in Machines()) await KeepAsync(machine, demand.Any(d => d.Workspace == machine.Workspace), now, ct);
        foreach (var wanted in demand) await GrowAsync(wanted, ct);
        var starting = Machines().Select(m => m.Workspace).Concat(Creating()).Where(w => Starting(w) > 0)
            .Concat(_build is { IsCompleted: false } ? demand.Select(d => d.Workspace) : []).ToHashSet();
        foreach (var workspace in _announced.Except(starting)) pool.SetStarting(workspace, false);
        foreach (var workspace in starting) pool.SetStarting(workspace, true);
        _announced = starting;
    }

    private string? ApiKey()
    {
        try { return client.ApiKeyProvider?.Invoke() is { Length: > 0 } key ? key : null; }
        catch (Exception ex) when (ex is OperationCanceledException or TimeoutException) { return null; }
    }

    private Machine[] Machines() { lock (_gate) return [.. _machines.Values]; }
    private WorkspaceId[] Creating() { lock (_gate) return [.. _creating.Keys]; }

    private async Task RefreshAsync(CancellationToken ct)
    {
        var found = (await api.ListInstancesAsync(ct)).Where(i => i.Metadata is { } m && m.GetValueOrDefault(RoleKey) == RoleValue &&
            m.GetValueOrDefault(NodeKey) == node && m.ContainsKey(WorkspaceKey)).ToArray();
        lock (_gate)
        {
            foreach (var instance in found) Track(instance);
            foreach (var (id, machine) in _machines.ToArray())
                if (!machine.Busy && !machine.Connected && found.All(i => i.Id != id)) _machines.Remove(id);
        }
    }

    private Machine Track(Agent37Instance instance)
    {
        lock (_gate)
        {
            if (_machines.TryGetValue(instance.Id, out var known))
            {
                if (!known.Busy) known.Instance = instance;
                return known;
            }
            return _machines[instance.Id] = new(instance, new WorkspaceId(instance.Metadata![WorkspaceKey]));
        }
    }

    /// <summary>Connects a running server, puts an idle one to sleep and deletes one that is no longer useful.</summary>
    private async Task KeepAsync(Machine machine, bool needed, DateTimeOffset now, CancellationToken ct)
    {
        if (machine.Busy) return;
        var instance = machine.Instance;
        var outdated = instance.Metadata?.GetValueOrDefault(ProtocolKey) != ServerProtocol.Version.ToString(System.Globalization.CultureInfo.InvariantCulture);
        if (instance.Status is "sleeping" or "stopped" or "error" or "failed")
        {
            if (outdated || instance.Status != "sleeping" || now - (instance.SleptAtUtc ?? instance.CreatedAtUtc) >= _options.DeleteAfter)
                await DeleteAsync(machine, ct);
            return;
        }
        if (instance.Status != "running") return;

        if (!machine.Connected)
        {
            if (outdated || now - (machine.UnreachableSince ??= now) >= _options.UnreachableLimit)
            {
                logger?.LogWarning("Deleting {Server} because it could not be used", machine.Identity.Name);
                await DeleteAsync(machine, ct);
                return;
            }
            machine.Connection = ServeAsync(machine, ct);
            return;
        }

        var status = pool.Servers().FirstOrDefault(s => s.Identity == machine.Identity);
        if (status is null)
        {
            // Still connecting. ServeAsync ends when that fails.
            return;
        }
        machine.UnreachableSince = null;
        if (needed || status.Calls > 0 || now - status.LastBusy < _options.SleepAfter || !pool.TryDrainIdle(machine.Identity)) return;
        machine.Busy = true;
        try
        {
            logger?.LogInformation("Putting idle server {Server} to sleep", machine.Identity.Name);
            var ack = await api.SleepInstanceAsync(new(instance.Id), ct);
            machine.Instance = instance with { Status = ack.Status, SleptAt = now.ToUnixTimeSeconds() };
        }
        finally { machine.Busy = false; }
    }

    private async Task DeleteAsync(Machine machine, CancellationToken ct)
    {
        await api.DeleteInstanceAsync(new(machine.Instance.Id), ct);
        lock (_gate) _machines.Remove(machine.Instance.Id);
        logger?.LogInformation("Deleted server {Server}", machine.Identity.Name);
    }

    private async Task ServeAsync(Machine machine, CancellationToken ct)
    {
        await Task.Yield();
        try
        {
            if (ApiKey() is not { } key) return;
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(TimeSpan.FromSeconds(30));
            var address = new Uri($"wss://{machine.Instance.Id}-{client.Provider.GuestPort}.{client.GuestHostSuffix}{WorkerCommandBuilder.ListenPath}");
            using var socket = await _connect(address, key, Token(key, machine.Instance.Name), timeout.Token);
            await pool.RunAsync(machine.Identity, socket, ct);
        }
        catch (Exception ex) when (ex is WebSocketException or IOException or HttpRequestException or OperationCanceledException)
        {
            logger?.LogDebug(ex, "Could not reach {Server} yet", machine.Identity.Name);
        }
    }

    private static async Task<WebSocket> ConnectAsync(Uri address, string apiKey, string token, CancellationToken ct)
    {
        var socket = new ClientWebSocket();
        try
        {
            socket.Options.SetRequestHeader("X-Agent37-Key", apiKey);
            socket.Options.SetRequestHeader(WorkerCommandBuilder.TokenHeader, token);
            socket.Options.KeepAliveInterval = ServerLink.KeepAliveInterval;
            socket.Options.KeepAliveTimeout = ServerLink.KeepAliveTimeout;
            await socket.ConnectAsync(address, ct);
            return socket;
        }
        catch { socket.Dispose(); throw; }
    }

    /// <summary>
    /// The key a server expects from this coordinator. It is derived, so nothing secret has to be stored or listed. After
    /// the API key changes, the old servers cannot be reached any more and are deleted.
    /// </summary>
    internal static string Token(string apiKey, string? name) =>
        Convert.ToHexStringLower(HMACSHA256.HashData(Encoding.UTF8.GetBytes(apiKey), Encoding.UTF8.GetBytes("noe-worker:" + name)));

    /// <summary>Servers of this workspace that will take work soon.</summary>
    private int Starting(WorkspaceId workspace)
    {
        var connected = pool.Servers().Select(s => s.Identity.Id).ToHashSet(StringComparer.Ordinal);
        lock (_gate)
            return _creating.GetValueOrDefault(workspace) + _machines.Values.Count(m => m.Workspace == workspace &&
                (m.Busy || m.Instance.Status is not ("sleeping" or "stopped" or "error" or "failed")) && !connected.Contains(m.Identity.Id));
    }

    private async Task GrowAsync(ServerDemand demand, CancellationToken ct)
    {
        var missing = (demand.Waiting + _options.CallsPerServer - 1) / _options.CallsPerServer - Starting(demand.Workspace);
        if (missing <= 0) return;
        if (ReadTemplate() is not { } template || template.Protocol != ServerProtocol.Version)
        {
            StartBuild(ct);
            return;
        }
        // Newer code goes into the image for later servers. This work does not wait for it.
        if (template.Version != version) StartBuild(ct);

        var snapshot = await budget.GetSnapshotAsync(ct);
        var hour = Cost(_options.Pool.DiskGb, TimeSpan.FromHours(1), awake: true);
        for (; missing > 0; missing--)
        {
            // Every running server must be able to finish an hour of work inside the budget.
            var running = Machines().Count(m => m.Instance.Status == "running") + Creating().Length;
            if (snapshot.ProjectedUsd + (running + 1) * (hour.ComputeUsd + hour.DiskUsd) > snapshot.Policy.DispatchCapUsd)
            {
                Report($"The monthly sandbox budget of ${snapshot.Policy.DispatchCapUsd:0.##} is used up, so no more servers are started.");
                return;
            }
            Machine? asleep;
            lock (_gate)
            {
                asleep = _machines.Values.FirstOrDefault(m => m.Workspace == demand.Workspace && !m.Busy && !m.Connected && m.Instance.Status == "sleeping");
                if (asleep is not null) asleep.Busy = true;
                else _creating[demand.Workspace] = _creating.GetValueOrDefault(demand.Workspace) + 1;
            }
            _ = asleep is not null ? WakeAsync(asleep, ct) : CreateAsync(demand.Workspace, ct);
        }
    }

    private async Task WakeAsync(Machine machine, CancellationToken ct)
    {
        await Task.Yield();
        try
        {
            logger?.LogInformation("Waking server {Server}", machine.Identity.Name);
            await api.StartInstanceAsync(new(machine.Instance.Id), ct);
            machine.UnreachableSince = null;
            machine.Instance = await api.GetInstanceAsync(new(machine.Instance.Id), ct) ?? machine.Instance with { Status = "provisioning" };
        }
        catch (Exception ex) when (ex is not OutOfMemoryException) { Fail(ex, ct); }
        finally { machine.Busy = false; }
    }

    private async Task CreateAsync(WorkspaceId workspace, CancellationToken ct)
    {
        await Task.Yield();
        try
        {
            if (ApiKey() is not { } key) return;
            var name = $"noe-{Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(4))}";
            logger?.LogInformation("Starting server {Server} on Agent 37", name);
            var shape = _options.Pool.Shape;
            var created = await api.CreateInstanceAsync(new(TemplateName, "default", _options.Pool.Region,
                new(shape.VCpus, shape.MemoryGb, _options.Pool.DiskGb), name,
                new Dictionary<string, string>
                {
                    [RoleKey] = RoleValue, [NodeKey] = node, [WorkspaceKey] = workspace.Value,
                    [ProtocolKey] = ServerProtocol.Version.ToString(System.Globalization.CultureInfo.InvariantCulture),
                },
                new Dictionary<string, string?> { [WorkerCommandBuilder.TokenVariable] = Token(key, name) },
                AutoSleep: true, SandboxDefaults.NativeIdleTimeoutSeconds, AutoWake: false, AutoDeleteSeconds: null), name, ct);
            Track(created.Instance);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException) { Fail(ex, ct); }
        finally
        {
            lock (_gate)
                if (--_creating[workspace] <= 0) _creating.Remove(workspace);
        }
    }

    private void Fail(Exception ex, CancellationToken ct)
    {
        if (ct.IsCancellationRequested) return;
        _retryAt = _time.GetUtcNow() + _options.RetryAfterFailure;
        Report(Explain(ex), ex);
    }

    // ---- Image ----

    private Template? ReadTemplate()
    {
        try { return File.Exists(stateFile) ? JsonSerializer.Deserialize<Template>(File.ReadAllBytes(stateFile), ServerProtocol.Json) : null; }
        catch (Exception ex) when (ex is IOException or JsonException) { return null; }
    }

    private void StartBuild(CancellationToken ct)
    {
        if (_build is { IsCompleted: false }) return;
        _build = BuildAsync(ct);
    }

    private async Task BuildAsync(CancellationToken ct)
    {
        await Task.Yield();
        try
        {
            if (!File.Exists(Path.Combine(contextFolder, "Dockerfile")))
            {
                Report("This Noe build has no worker package, so it cannot start servers on Agent 37.");
                return;
            }
            logger?.LogInformation("Building the Agent 37 server image for {Version}", version);
            using var context = new MemoryStream();
            await using (var gzip = new GZipStream(context, CompressionLevel.Fastest, leaveOpen: true))
                await TarFile.CreateFromDirectoryAsync(contextFolder, gzip, includeBaseDirectory: false, ct);
            context.Position = 0;
            var created = await api.CreateTemplateBuildAsync(new(TemplateName, context.Length, client.Provider.GuestPort, "Runs Noe work"), ct);
            await api.UploadTemplateBuildContextAsync(new(created.UploadUrl), context, context.Length, ct);
            await api.StartTemplateBuildAsync(created.Id, ct: ct);
            var limit = _time.GetUtcNow() + _options.BuildLimit;
            while (true)
            {
                var status = await api.GetTemplateBuildAsync(created.Id, ct);
                if (status.Status == "succeeded") break;
                if (status.Status == "failed" || _time.GetUtcNow() >= limit)
                    throw new InvalidOperationException($"Agent 37 could not build the server image: {status.Error?.Message ?? "it took too long"}");
                await Task.Delay(_options.BuildPoll, _time, ct);
            }
            var temporary = stateFile + ".tmp";
            await File.WriteAllBytesAsync(temporary, JsonSerializer.SerializeToUtf8Bytes(new Template(version, ServerProtocol.Version), ServerProtocol.Json), ct);
            File.Move(temporary, stateFile, overwrite: true);
            pool.Notice = null;
            logger?.LogInformation("The Agent 37 server image is ready");
        }
        catch (Exception ex) when (ex is not OutOfMemoryException) { Fail(ex, ct); }
    }

    // ---- Budget ----

    private SandboxCostEstimate Cost(int diskGb, TimeSpan duration, bool awake)
    {
        var period = BillingPeriod.FromTimestamp(_time.GetUtcNow());
        return new(awake ? SandboxCostCalculator.ComputeProratedComputeUsd(SandboxCostCalculator.ResolveMonthlyComputeRateUsd(_options.Pool), duration, period) : 0m,
            SandboxCostCalculator.ComputeProratedDiskUsd(diskGb, duration, period), 0m);
    }

    private async Task AccrueAsync(DateTimeOffset now, CancellationToken ct)
    {
        var elapsed = now - _accruedAt;
        if (elapsed < TimeSpan.FromMinutes(1)) return;
        _accruedAt = now;
        foreach (var machine in Machines())
        {
            var since = now - machine.Instance.CreatedAtUtc;
            await budget.RecordAccrualAsync(Cost(machine.Instance.Resources.Disk, since < elapsed && since > TimeSpan.Zero ? since : elapsed,
                machine.Instance.Status == "running"), null, ct);
        }
    }

    // ---- Messages ----

    private static string Explain(Exception ex) => ex is Agent37ApiException api ? api.Code switch
    {
        Agent37ErrorCode.InvalidApiKey => "Agent 37 rejected the API key. Replace it in Settings.",
        Agent37ErrorCode.InsufficientBalance or Agent37ErrorCode.InstanceSuspended => "The Agent 37 account needs a top-up before more servers can start.",
        Agent37ErrorCode.InstanceLimitReached => "The Agent 37 account is at its memory limit, so no more servers can start.",
        Agent37ErrorCode.NoCapacity or Agent37ErrorCode.CapacityUnavailable => "Agent 37 has no free capacity right now. Noe keeps trying.",
        _ => $"Agent 37 could not start a server: {api.Error.Message}",
    } : ex is InvalidOperationException ? ex.Message : "Agent 37 is not reachable right now. Noe keeps trying.";

    private void Report(string problem, Exception? ex = null)
    {
        if (pool.Notice == problem) return;
        pool.Notice = problem;
        logger?.LogWarning(ex, "{Problem}", problem);
    }
}
