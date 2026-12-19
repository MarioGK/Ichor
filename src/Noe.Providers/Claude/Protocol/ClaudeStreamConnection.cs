using System.Collections.Concurrent;
using System.Globalization;
using System.Text.Json;
using System.Threading.Channels;
using Noe.Providers.Claude.Transport;

namespace Noe.Providers.Claude.Protocol;

/// <summary>A tool permission prompt received as an inbound <c>can_use_tool</c> control request.</summary>
public sealed record ClaudeToolPermissionRequest(string RequestId, string ToolName, string? InputJson, string? ToolUseId);

/// <summary>Answer to a <see cref="ClaudeToolPermissionRequest"/>.</summary>
public sealed record ClaudeToolPermissionDecision(bool Allow, string? Message)
{
    public static ClaudeToolPermissionDecision Granted { get; } = new(true, null);
    public static ClaudeToolPermissionDecision Deny(string message) => new(false, message);
}

/// <summary>
/// Decides CLI tool permission prompts (only sent with <c>--permission-prompt-tool stdio</c>). When none is registered
/// every prompt is denied (fail closed).
/// </summary>
public interface IClaudeToolPermissionHandler
{
    ValueTask<ClaudeToolPermissionDecision> DecideAsync(ClaudeToolPermissionRequest request, CancellationToken ct);
}

/// <summary>Outcome of an outbound control request.</summary>
public sealed record ClaudeControlResult(bool Succeeded, string? Error);

/// <summary>
/// Owns one transport: a single stdout pump parses frames into a bounded channel, routes <c>control_response</c>
/// frames to their pending requests and answers inbound <c>control_request</c> frames so the CLI never blocks. The pump
/// is the only reader; it ends at EOF and never polls. When the consumer stalls, the pump waits once
/// <see cref="FrameBufferCapacity"/> parsed frames are buffered, so memory stays bounded; once the connection is
/// closing it keeps draining stdout and drops frames, so a graceful exit is never blocked by a full pipe.
/// </summary>
internal sealed class ClaudeStreamConnection : IAsyncDisposable
{
    /// <summary>Parsed frames buffered ahead of a stalled consumer before the stdout pump waits.</summary>
    public const int FrameBufferCapacity = 2048;

    private readonly IClaudeStreamTransport _transport;
    private readonly int _maxLineBytes;
    private readonly IClaudeToolPermissionHandler? _permissionHandler;
    private readonly string _requestIdPrefix;
    private readonly TimeProvider _timeProvider;
    private readonly Channel<ClaudeStreamFrame> _frames = Channel.CreateBounded<ClaudeStreamFrame>(
        new BoundedChannelOptions(FrameBufferCapacity)
        {
            SingleWriter = true,
            SingleReader = false,
            FullMode = BoundedChannelFullMode.Wait,
        });
    private readonly ConcurrentDictionary<string, TaskCompletionSource<ClaudeControlResult>> _pending = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, byte> _deniedToolUseIds = new(StringComparer.Ordinal);
    private readonly CancellationTokenSource _shutdown = new();
    private readonly CancellationTokenSource _discard = new();
    private readonly Task _pump;
    private long _nextRequestId;
    private int _disposed;

    public ClaudeStreamConnection(
        IClaudeStreamTransport transport,
        int maxLineBytes,
        IClaudeToolPermissionHandler? permissionHandler,
        TimeProvider? timeProvider = null,
        string requestIdPrefix = "noe-ctl-")
    {
        _timeProvider = timeProvider ?? TimeProvider.System;
        _transport = transport ?? throw new ArgumentNullException(nameof(transport));
        _maxLineBytes = maxLineBytes;
        _permissionHandler = permissionHandler;
        _requestIdPrefix = requestIdPrefix;
        _pump = Task.Run(PumpAsync);
    }

    public IClaudeStreamTransport Transport => _transport;

    public ChannelReader<ClaudeStreamFrame> Frames => _frames.Reader;

    /// <summary>True once stdout reached EOF (the pump finished).</summary>
    public bool IsCompleted => _pump.IsCompleted;

    public bool IsClosed => _transport.IsClosed || _pump.IsCompleted;

    public bool WasDenied(string toolUseId) => _deniedToolUseIds.ContainsKey(toolUseId);

    /// <summary>
    /// Writes one frame. Per the <see cref="IClaudeStreamTransport.SendLineAsync"/> contract, <paramref name="ct"/> is
    /// honored only until the write begins; once it began, the line is written whole.
    /// </summary>
    public ValueTask SendAsync(string jsonLine, CancellationToken ct) => _transport.SendLineAsync(jsonLine, ct);

    /// <summary>
    /// Sends a control request and waits for its <c>control_response</c>. <paramref name="timeout"/> bounds both the
    /// wait for the write slot and the wait for the answer. With <paramref name="awaitResponse"/> false the request is
    /// only written: its answer, once it arrives, is an unmatched frame that the next turn drains.
    /// </summary>
    public async Task<ClaudeControlResult> SendControlRequestAsync(string subtype, TimeSpan timeout, CancellationToken ct,
        bool awaitResponse = true)
    {
        string requestId = _requestIdPrefix + Interlocked.Increment(ref _nextRequestId).ToString(CultureInfo.InvariantCulture);
        var pending = new TaskCompletionSource<ClaudeControlResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        _pending[requestId] = pending;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(timeout);
        try
        {
            if (_pump.IsCompleted)
                return new ClaudeControlResult(false, "The Claude CLI stream is closed.");
            await _transport.SendLineAsync(ClaudeStreamMessages.ControlRequest(requestId, subtype), deadline.Token).ConfigureAwait(false);
            if (!awaitResponse)
                return new ClaudeControlResult(true, null);
            return await pending.Task.WaitAsync(deadline.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (deadline.IsCancellationRequested && !ct.IsCancellationRequested)
        {
            return new ClaudeControlResult(false, $"No control_response to '{subtype}' within {timeout.TotalSeconds:0.#} s.");
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or InvalidOperationException)
        {
            return new ClaudeControlResult(false, $"Could not send control request '{subtype}': {ex.GetType().Name}.");
        }
        finally
        {
            _pending.TryRemove(requestId, out _);
        }
    }

    private async Task PumpAsync()
    {
        try
        {
            await foreach (var line in _transport.ReadLinesAsync(_shutdown.Token).ConfigureAwait(false))
            {
                // Stamped on arrival: consumers may lag, and prompt-cache anchors must not move later with them.
                var frame = ClaudeStreamFrame.Parse(line, _maxLineBytes, _timeProvider.GetUtcNow());
                if (frame.Kind == ClaudeFrameKind.Json && frame.Type == "control_response" && TryCompletePending(frame))
                    continue;
                if (frame.Kind == ClaudeFrameKind.Json && frame.Type == "control_request")
                {
                    // Answered off the pump: an approver may take a while, and control responses must keep flowing.
                    _ = AnswerControlRequestAsync(frame);
                    continue;
                }
                if (!_discard.IsCancellationRequested && !_frames.Writer.TryWrite(frame))
                    await BufferAsync(frame).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (_shutdown.IsCancellationRequested)
        {
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or InvalidOperationException)
        {
        }
        finally
        {
            _frames.Writer.TryComplete();
            foreach (var pending in _pending.Values)
                pending.TrySetResult(new ClaudeControlResult(false, "The Claude CLI stream closed."));
        }
    }

    /// <summary>Waits for room in the bounded channel; once the connection is closing, frames are dropped instead.</summary>
    private async ValueTask BufferAsync(ClaudeStreamFrame frame)
    {
        if (_discard.IsCancellationRequested)
            return;
        try
        {
            await _frames.Writer.WriteAsync(frame, _discard.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (_discard.IsCancellationRequested)
        {
        }
        catch (ChannelClosedException)
        {
        }
    }

    private bool TryCompletePending(ClaudeStreamFrame frame)
    {
        if (!ClaudeJson.TryGetObject(frame.Root, "response", out var response) ||
            ClaudeJson.GetString(response, "request_id") is not { } requestId ||
            !_pending.TryGetValue(requestId, out var pending))
            return false;
        bool ok = ClaudeJson.GetString(response, "subtype") == "success";
        pending.TrySetResult(new ClaudeControlResult(ok, ok ? null : ClaudeSecretRedactor.Scrub(ClaudeJson.GetString(response, "error") ?? "error")));
        return true;
    }

    private async Task AnswerControlRequestAsync(ClaudeStreamFrame frame)
    {
        if (ClaudeJson.GetString(frame.Root, "request_id") is not { Length: > 0 } requestId)
            return;
        ClaudeJson.TryGetObject(frame.Root, "request", out var request);
        string? subtype = ClaudeJson.GetString(request, "subtype");
        string reply;
        if (subtype == "can_use_tool")
        {
            string? toolUseId = ClaudeJson.GetString(request, "tool_use_id");
            string? inputJson = request.ValueKind == JsonValueKind.Object && request.TryGetProperty("input", out var input) &&
                input.ValueKind == JsonValueKind.Object ? input.GetRawText() : null;
            var permission = new ClaudeToolPermissionRequest(requestId, ClaudeJson.GetString(request, "tool_name") ?? string.Empty,
                inputJson, toolUseId);
            ClaudeToolPermissionDecision decision;
            try
            {
                decision = _permissionHandler is null
                    ? ClaudeToolPermissionDecision.Deny("No Noe tool approver is configured for this Claude session.")
                    : await _permissionHandler.DecideAsync(permission, _shutdown.Token).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                decision = ClaudeToolPermissionDecision.Deny("The Noe tool approver failed.");
            }
            if (!decision.Allow && toolUseId is not null)
                _deniedToolUseIds[toolUseId] = 0;
            reply = ClaudeStreamMessages.PermissionResponse(requestId, decision, inputJson);
        }
        else
        {
            reply = ClaudeStreamMessages.ControlError(requestId, $"Unsupported control request '{subtype ?? "(none)"}'.");
        }

        try
        {
            await _transport.SendLineAsync(reply, _shutdown.Token).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or InvalidOperationException or OperationCanceledException)
        {
            // The process is gone; the turn will observe EOF.
        }
    }

    /// <summary>
    /// Closes the transport and waits for the pump to finish. <paramref name="ct"/> cuts the transport's graceful
    /// shutdown short (it then kills the process tree); the read loop is always cancelled, even when closing fails.
    /// </summary>
    public async Task CloseAsync(CancellationToken ct = default)
    {
        // Stop buffering first: a pump waiting on a full channel must keep draining stdout so the CLI can exit.
        await CancelQuietlyAsync(_discard).ConfigureAwait(false);
        try
        {
            await _transport.CloseAsync(ct).ConfigureAwait(false);
        }
        finally
        {
            await CancelQuietlyAsync(_shutdown).ConfigureAwait(false);
            await _pump.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;
        try
        {
            await CloseAsync().ConfigureAwait(false);
        }
        finally
        {
            await _transport.DisposeAsync().ConfigureAwait(false);
            _shutdown.Dispose();
            _discard.Dispose();
        }
    }

    private static async Task CancelQuietlyAsync(CancellationTokenSource source)
    {
        try
        {
            await source.CancelAsync().ConfigureAwait(false);
        }
        catch (ObjectDisposedException)
        {
        }
    }
}
