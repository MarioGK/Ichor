using System.Buffers;
using System.Collections.Concurrent;
using System.IO.Pipelines;
using System.Runtime.CompilerServices;
using System.Text;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Rendering;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.ResponseCompression;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Endpoints;
using Noe.Web.Sse;

namespace Noe.Web.Tests.Transport;

// -------------------------------------------------------------------------------------------------------------------
// Fakes
// -------------------------------------------------------------------------------------------------------------------

/// <summary>
/// In-memory <see cref="IEventStream"/>: yields matching backlog synchronously in batches, then waits for appends
/// (the contract <see cref="NoeSseAppHandler"/> relies on).
/// </summary>
internal sealed class FakeEventStream : IEventStream
{
    private readonly Lock _gate = new();
    private readonly List<StreamEntry> _entries = [];
    private TaskCompletionSource _appended = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private long _lastSeq;
    private int _waiting;

    public long RetentionFloor { get; set; }

    public ConcurrentQueue<(TopicSet Topics, long AfterSeq)> Subscriptions { get; } = new();

    /// <summary>Subscribers currently parked at the head waiting for new commits.</summary>
    public int WaitingSubscribers => Volatile.Read(ref _waiting);

    public void Append(IStreamWriteUnit unit, StreamAppend append) => AppendCore(append, seq: null);

    public ValueTask<long> AppendAsync(StreamAppend append, CancellationToken ct) => ValueTask.FromResult(AppendCore(append, seq: null));

    public long Append(string topic, string kind = "status", string payloadJson = "{}") =>
        AppendCore(new StreamAppend(new TopicKey(topic), new WorkspaceId("local"), kind, payloadJson, DateTimeOffset.UnixEpoch), seq: null);

    /// <summary>Adds an entry with an explicit sequence number (for retention-floor scenarios).</summary>
    public void Seed(long seq, string topic, string kind = "status", string payloadJson = "{}") =>
        AppendCore(new StreamAppend(new TopicKey(topic), new WorkspaceId("local"), kind, payloadJson, DateTimeOffset.UnixEpoch), seq);

    public async IAsyncEnumerable<StreamBatch> SubscribeAsync(
        StreamSubscription subscription,
        long afterSeq,
        [EnumeratorCancellation] CancellationToken ct)
    {
        Subscriptions.Enqueue((subscription.Topics, afterSeq));
        long cursor = afterSeq;
        while (true)
        {
            Task signal;
            List<StreamEntry> batch = [];
            lock (_gate)
            {
                signal = _appended.Task;
                foreach (StreamEntry entry in _entries)
                {
                    if (entry.Seq > cursor && subscription.Topics.Matches(entry.Topic))
                    {
                        batch.Add(entry);
                        if (batch.Count == subscription.MaxBatchSize)
                            break;
                    }
                }
            }

            if (batch.Count > 0)
            {
                cursor = batch[^1].Seq;
                yield return new StreamBatch(batch, cursor + 1, BehindRetentionFloor: false, RetentionFloor);
                continue;
            }

            Interlocked.Increment(ref _waiting);
            try
            {
                await signal.WaitAsync(ct).ConfigureAwait(false);
            }
            finally
            {
                Interlocked.Decrement(ref _waiting);
            }
        }
    }

    private long AppendCore(StreamAppend append, long? seq)
    {
        TaskCompletionSource signal;
        long assigned;
        lock (_gate)
        {
            assigned = seq ?? _lastSeq + 1;
            _lastSeq = Math.Max(_lastSeq, assigned);
            _entries.Add(new StreamEntry(assigned, append.Topic, append.WorkspaceId, append.Kind, append.PayloadJson,
                append.CreatedAt, append.ProjectId, append.ThreadId, append.Revision));
            signal = _appended;
            _appended = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        signal.TrySetResult();
        return assigned;
    }
}

internal sealed class FakeTopicConnectionManager : ITopicConnectionManager
{
    private readonly ConcurrentDictionary<string, TopicConnectionState> _states = new(StringComparer.Ordinal);
    private int _registrations;
    private int _unregistrations;

    public int Registrations => Volatile.Read(ref _registrations);
    public int Unregistrations => Volatile.Read(ref _unregistrations);

    public TopicConnectionState Register(string connectionId, WorkspaceId workspaceId, UserId userId, TopicSet initialTopics, long initialCursorSeq)
    {
        Interlocked.Increment(ref _registrations);
        var state = new TopicConnectionState(connectionId, workspaceId, userId, initialTopics, initialCursorSeq,
            ConnectedAt: DateTimeOffset.UtcNow, LastSeenAt: DateTimeOffset.UtcNow);
        _states[connectionId] = state;
        return state;
    }

    public bool Unregister(string connectionId)
    {
        Interlocked.Increment(ref _unregistrations);
        return _states.TryRemove(connectionId, out _);
    }

    public bool UpdateFocus(string connectionId, ProjectId? projectId, ThreadId? threadId, TopicSet topics)
    {
        while (_states.TryGetValue(connectionId, out var current))
        {
            var next = current with { FocusedProjectId = projectId, FocusedThreadId = threadId, Topics = topics };
            if (_states.TryUpdate(connectionId, next, current))
                return true;
        }

        return false;
    }

    public bool AdvanceCursor(string connectionId, long cursorSeq)
    {
        while (_states.TryGetValue(connectionId, out var current))
        {
            var next = current with { CursorSeq = Math.Max(current.CursorSeq, cursorSeq), LastSeenAt = DateTimeOffset.UtcNow };
            if (_states.TryUpdate(connectionId, next, current))
                return true;
        }

        return false;
    }

    public TopicConnectionState? Get(string connectionId) => _states.GetValueOrDefault(connectionId);

    public IReadOnlyList<TopicConnectionState> GetByWorkspace(WorkspaceId workspaceId) =>
        [.. _states.Values.Where(s => s.WorkspaceId == workspaceId)];

    public bool HasThreadFocus(ThreadId threadId) => _states.Values.Any(s => s.FocusedThreadId == threadId);

    public IReadOnlyList<PresenceMember> GetPresence(WorkspaceId workspaceId, ProjectId? projectId = null) => [];
}

/// <summary>Records <see cref="IHttpResponseBodyFeature.DisableBuffering"/> calls.</summary>
internal sealed class SpyResponseBodyFeature(IHttpResponseBodyFeature inner, Action onDisableBuffering) : IHttpResponseBodyFeature
{
    public Stream Stream => inner.Stream;
    public PipeWriter Writer => inner.Writer;

    public void DisableBuffering()
    {
        onDisableBuffering();
        inner.DisableBuffering();
    }

    public Task StartAsync(CancellationToken cancellationToken = default) => inner.StartAsync(cancellationToken);

    public Task SendFileAsync(string path, long offset, long? count, CancellationToken cancellationToken = default) =>
        inner.SendFileAsync(path, offset, count, cancellationToken);

    public Task CompleteAsync() => inner.CompleteAsync();
}

/// <summary>Records the last <see cref="IHttpsCompressionFeature.Mode"/> set while forwarding to the live feature.</summary>
internal sealed class SpyHttpsCompressionFeature(IHttpsCompressionFeature? inner, Action<HttpsCompressionMode> onSet) : IHttpsCompressionFeature
{
    private HttpsCompressionMode _mode;

    public HttpsCompressionMode Mode
    {
        get => inner?.Mode ?? _mode;
        set
        {
            onSet(value);
            _mode = value;
            if (inner is not null)
                inner.Mode = value;
        }
    }
}

/// <summary>A <see cref="PipeWriter"/> over a reusable <see cref="ArrayBufferWriter{T}"/> whose flush always completes synchronously.</summary>
internal sealed class BufferPipeWriter(ArrayBufferWriter<byte> buffer) : PipeWriter
{
    public override void Advance(int bytes) => buffer.Advance(bytes);
    public override Memory<byte> GetMemory(int sizeHint = 0) => buffer.GetMemory(sizeHint);
    public override Span<byte> GetSpan(int sizeHint = 0) => buffer.GetSpan(sizeHint);
    public override void CancelPendingFlush() { }
    public override void Complete(Exception? exception = null) { }

    public override ValueTask<FlushResult> FlushAsync(CancellationToken cancellationToken = default) =>
        ValueTask.FromResult(new FlushResult(isCanceled: false, isCompleted: false));
}

// -------------------------------------------------------------------------------------------------------------------
// In-process web host for /sse/app and /cmd/ui/*
// -------------------------------------------------------------------------------------------------------------------

internal sealed class SseTestHost : IAsyncDisposable
{
    private int _disableBufferingCalls;
    private int _doNotCompressSets;

    private SseTestHost(WebApplication app, FakeEventStream events, FakeTopicConnectionManager connections)
    {
        App = app;
        Events = events;
        Connections = connections;
    }

    public WebApplication App { get; }
    public HttpClient Client { get; private set; } = null!;
    public FakeEventStream Events { get; }
    public FakeTopicConnectionManager Connections { get; }
    public NoeSseConnectionRegistry Registry => App.Services.GetRequiredService<NoeSseConnectionRegistry>();
    public int DisableBufferingCalls => Volatile.Read(ref _disableBufferingCalls);
    public int DoNotCompressSets => Volatile.Read(ref _doNotCompressSets);

    public static async Task<SseTestHost> StartAsync(
        Action<NoeWebOptions>? configure = null,
        Action<IServiceCollection>? services = null,
        Action<WebApplication>? endpoints = null)
    {
        var events = new FakeEventStream();
        var connections = new FakeTopicConnectionManager();

        WebApplicationBuilder builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        builder.Services.AddRazorComponents();
        builder.Services.AddSingleton<IEventStream>(events);
        builder.Services.AddSingleton<ITopicConnectionManager>(connections);
        builder.Services.AddResponseCompression(o =>
        {
            o.EnableForHttps = true;
            // Deliberately ask for SSE compression: AddNoeWebCore's PostConfigure and DoNotCompress must both win.
            o.MimeTypes = [.. ResponseCompressionDefaults.MimeTypes, "text/event-stream"];
        });
        builder.Services.AddNoeWebCore(o =>
        {
            o.AllowAnonymousLocalViewer = true;
            o.KeepaliveInterval = TimeSpan.FromSeconds(30);
            o.RendererPoolSize = 2;
            configure?.Invoke(o);
        });
        services?.Invoke(builder.Services);

        WebApplication app = builder.Build();
        var host = new SseTestHost(app, events, connections);

        app.Use(async (ctx, next) =>
        {
            IHttpResponseBodyFeature body = ctx.Features.Get<IHttpResponseBodyFeature>()!;
            ctx.Features.Set<IHttpResponseBodyFeature>(
                new SpyResponseBodyFeature(body, () => Interlocked.Increment(ref host._disableBufferingCalls)));
            await next(ctx);
        });
        app.UseResponseCompression();
        app.Use(async (ctx, next) =>
        {
            IHttpsCompressionFeature? live = ctx.Features.Get<IHttpsCompressionFeature>();
            ctx.Features.Set<IHttpsCompressionFeature>(new SpyHttpsCompressionFeature(live, mode =>
            {
                if (mode == HttpsCompressionMode.DoNotCompress)
                    Interlocked.Increment(ref host._doNotCompressSets);
            }));
            await next(ctx);
        });
        app.MapNoeWebCore();
        endpoints?.Invoke(app);

        await app.StartAsync();
        host.Client = app.GetTestClient();
        host.Client.BaseAddress = new Uri("https://localhost");
        host.Client.Timeout = TimeSpan.FromSeconds(30);
        return host;
    }

    public async Task<SseClient> OpenAsync(string url, string? lastEventId = null)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, url);
        request.Headers.TryAddWithoutValidation("Accept", "text/event-stream");
        request.Headers.TryAddWithoutValidation("Accept-Encoding", "gzip, br");
        request.Headers.TryAddWithoutValidation("Datastar-Request", "true");
        if (lastEventId is not null)
            request.Headers.TryAddWithoutValidation("Last-Event-ID", lastEventId);

        HttpResponseMessage response = await Client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead);
        Stream body = await response.Content.ReadAsStreamAsync();
        return new SseClient(request, response, body);
    }

    public Task<HttpResponseMessage> PostJsonAsync(string url, string json, params (string Name, string Value)[] headers)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, url)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
        };
        foreach (var (name, value) in headers)
            request.Headers.TryAddWithoutValidation(name, value);
        return Client.SendAsync(request);
    }

    /// <summary>Waits until <paramref name="condition"/> holds (polling), failing the test after <paramref name="timeout"/>.</summary>
    public static async Task WaitUntilAsync(Func<bool> condition, string because, TimeSpan? timeout = null)
    {
        DateTime deadline = DateTime.UtcNow + (timeout ?? TimeSpan.FromSeconds(10));
        while (!condition())
        {
            if (DateTime.UtcNow > deadline)
                Assert.Fail($"Timed out waiting until {because}.");
            await Task.Delay(10);
        }
    }

    public async ValueTask DisposeAsync()
    {
        Client.Dispose();
        await App.StopAsync();
        await App.DisposeAsync();
    }
}

/// <summary>Incremental SSE reader over a streaming test response.</summary>
internal sealed class SseClient(HttpRequestMessage request, HttpResponseMessage response, Stream body) : IDisposable
{
    private readonly StringBuilder _text = new();
    private readonly byte[] _buffer = new byte[8192];
    private readonly Decoder _decoder = Encoding.UTF8.GetDecoder();
    private readonly char[] _chars = new char[8192];

    public HttpResponseMessage Response => response;
    public string Text => _text.ToString();
    public bool Ended { get; private set; }

    public async Task<string> ReadUntilAsync(Func<string, bool> predicate, string because, TimeSpan? timeout = null)
    {
        using var cts = new CancellationTokenSource(timeout ?? TimeSpan.FromSeconds(10));
        while (!predicate(_text.ToString()))
        {
            if (Ended)
                Assert.Fail($"Stream ended before {because}. Received:\n{_text}");

            int read;
            try
            {
                read = await body.ReadAsync(_buffer, cts.Token);
            }
            catch (OperationCanceledException)
            {
                Assert.Fail($"Timed out waiting for {because}. Received:\n{_text}");
                throw;
            }

            if (read == 0)
            {
                Ended = true;
                continue;
            }

            int chars = _decoder.GetChars(_buffer, 0, read, _chars, 0);
            _text.Append(_chars, 0, chars);
        }

        return _text.ToString();
    }

    public Task<string> ReadUntilContainsAsync(string fragment, TimeSpan? timeout = null) =>
        ReadUntilAsync(t => t.Contains(fragment, StringComparison.Ordinal), $"'{fragment.Replace("\n", "\\n", StringComparison.Ordinal)}'", timeout);

    /// <summary>Reads until the server completes the response.</summary>
    public async Task ReadToEndAsync(TimeSpan? timeout = null)
    {
        using var cts = new CancellationTokenSource(timeout ?? TimeSpan.FromSeconds(10));
        while (!Ended)
        {
            int read;
            try
            {
                read = await body.ReadAsync(_buffer, cts.Token);
            }
            catch (OperationCanceledException)
            {
                Assert.Fail($"Timed out waiting for the stream to end. Received:\n{_text}");
                throw;
            }

            if (read == 0)
            {
                Ended = true;
                break;
            }

            _text.Append(Encoding.UTF8.GetString(_buffer, 0, read));
        }
    }

    public static int Count(string text, string fragment)
    {
        int count = 0;
        int index = 0;
        while ((index = text.IndexOf(fragment, index, StringComparison.Ordinal)) >= 0)
        {
            count++;
            index += fragment.Length;
        }

        return count;
    }

    public void Dispose()
    {
        body.Dispose();
        response.Dispose();
        request.Dispose();
    }
}

// -------------------------------------------------------------------------------------------------------------------
// Test components (statically rendered fragments)
// -------------------------------------------------------------------------------------------------------------------

internal sealed class GreetingFragment : ComponentBase
{
    [Parameter] public string Id { get; set; } = "greeting";
    [Parameter] public string Text { get; set; } = string.Empty;

    protected override void BuildRenderTree(RenderTreeBuilder builder)
    {
        builder.OpenElement(0, "div");
        builder.AddAttribute(1, "id", Id);
        builder.AddAttribute(2, "class", "greeting");
        builder.AddContent(3, Text);
        builder.CloseElement();
    }
}

internal sealed class ThrowingFragment : ComponentBase
{
    protected override void OnInitialized() => throw new InvalidOperationException("fragment exploded");

    protected override void BuildRenderTree(RenderTreeBuilder builder) => builder.AddContent(0, "never");
}

/// <summary>Holds 4 KiB and reports its creation, to prove pooled renderers release root components on recycle.</summary>
internal sealed class RetentionProbeFragment : ComponentBase
{
    private byte[]? _payload;

    [Parameter] public Action<RetentionProbeFragment>? OnCreated { get; set; }

    protected override void OnInitialized()
    {
        _payload = new byte[4096];
        OnCreated?.Invoke(this);
    }

    protected override void BuildRenderTree(RenderTreeBuilder builder)
    {
        builder.OpenElement(0, "span");
        builder.AddContent(1, _payload?.Length ?? 0);
        builder.CloseElement();
    }
}

/// <summary>Blocks its render until <see cref="Gate"/> completes (keeps a pooled renderer busy).</summary>
internal sealed class GateFragment : ComponentBase
{
    [Parameter] public Task Gate { get; set; } = Task.CompletedTask;
    [Parameter] public Action? OnStarted { get; set; }

    protected override async Task OnInitializedAsync()
    {
        OnStarted?.Invoke();
        await Gate;
    }

    protected override void BuildRenderTree(RenderTreeBuilder builder) => builder.AddContent(0, "gate-open");
}

/// <summary>Counts renders (fragment cache render-once checks).</summary>
internal sealed class CountingFragment : ComponentBase
{
    [Parameter] public StrongBox<int> Counter { get; set; } = new();
    [Parameter] public long Revision { get; set; }

    protected override void BuildRenderTree(RenderTreeBuilder builder)
    {
        int n = Interlocked.Increment(ref Counter.Value);
        builder.OpenElement(0, "p");
        builder.AddContent(1, $"rev={Revision} render={n}");
        builder.CloseElement();
    }
}
